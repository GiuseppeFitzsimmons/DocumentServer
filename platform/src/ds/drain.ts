/**
 * Drain this box's DocumentServer: save and close every document open on it, so
 * the deploy helper can swap the box out of its slot without losing edits.
 *
 * Order for each document tracked as open (see .kiro/steering/n-slot-routing.md):
 *   1. ask this DS whether it holds a session for the key (`info`); skip if not
 *   2. force-save and wait until the save has landed (`updated_at` moved), unless
 *      DS says there is nothing to save
 *   3. mark the session "moved" (the editor page reloads instead of sitting
 *      read-only), then drop all editors
 *   4. wait until this DS no longer holds the session (`info` answers 1, or 0 with
 *      no users). Re-asking `info` also makes DS resend a pending closing callback
 *      on a fresh connection.
 * Step 4 deliberately does NOT wait for DS's closing callback to arrive. On prod
 * (2026-12-01) that callback went out on a reused keep-alive connection that was
 * already dead, never reached the proxy, and was only cancelled by DS after its 10
 * minute callback timeout. A fresh request (the next `info`) went through in 30 ms.
 * What protects the user's edits is step 2: once the force-save has landed or DS
 * reports nothing to save, the closing callback carries no new content, so the
 * session can be ended without it. The tracked key is then cleared here.
 *
 * This runs while the slot still points at THIS box. Only after every document is
 * closed may the helper swap the slot.
 */
import { pool } from '../db/pool.js';
import { dsCommand } from './command-service.js';
import { getActiveDocuments, getActiveDocumentKey, markDocumentClosed, markSessionMoved } from './active-documents.js';
import { waitForSaveConfirmation } from './forcesave.js';

// CommandService error codes, as seen on DS 9.4.0:
//   forcesave: 0 accepted, 1 unknown key (not open on this box), 4 open but nothing to save.
//   info:      0 session exists (with `users`), 1 no session for the key.
// Code 3 is DS's generic failure; it is NOT "no changes".
const ERR_NONE = 0;
const ERR_NOT_HERE = 1;
const ERR_NOT_MODIFIED = 4;

export interface DrainDocResult {
  fileId: string;
  outcome: 'closed' | 'not-here' | 'failed';
  detail?: string;
}

export interface DrainResult {
  ok: boolean;
  passes: number;
  closed: number;
  failed: DrainDocResult[];
}

export interface DrainOptions {
  /** How long to wait for DS to end the session after a drop, per document. */
  closeTimeoutMs?: number;
  /** How long to wait for a force-save to land, per document. */
  saveTimeoutMs?: number;
  /** How often to ask DS whether the session is gone. */
  pollMs?: number;
  maxPasses?: number;
  concurrency?: number;
  log?: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function currentUpdatedAt(fileId: string): Promise<Date | null> {
  const { rows } = await pool.query('SELECT updated_at FROM files WHERE id = $1', [fileId]);
  return rows.length ? new Date(rows[0].updated_at) : null;
}

/** Does this box's DS hold a session with editors for the key? */
async function sessionState(documentKey: string): Promise<'open' | 'gone' | 'unknown'> {
  const info = await dsCommand({ c: 'info', key: documentKey }, 'drain');
  if (info?.error === ERR_NOT_HERE) return 'gone';
  if (info?.error === ERR_NONE) return Array.isArray(info.users) && info.users.length === 0 ? 'gone' : 'open';
  return 'unknown';
}

async function drainDocument(
  fileId: string,
  documentKey: string,
  opts: Required<Omit<DrainOptions, 'log'>>,
  log: (msg: string) => void
): Promise<DrainDocResult> {
  // 1. Only documents this box actually holds. A tracked key can point at a session
  //    on another box, or at one that ended without its closing callback.
  const state = await sessionState(documentKey);
  if (state === 'gone') {
    // Nothing open here. If the key's session exists nowhere else either, its tracking is
    // stale; the portal recovers forgotten copies on open, so clearing nothing here is safe.
    return { fileId, outcome: 'not-here' };
  }

  // 2. Save.
  const before = await currentUpdatedAt(fileId);
  const fs = await dsCommand({ c: 'forcesave', key: documentKey, userdata: 'deploy' }, 'drain');
  if (fs?.error === ERR_NOT_HERE) return { fileId, outcome: 'not-here' };
  if (fs?.error === ERR_NONE) {
    if (!before || !(await waitForSaveConfirmation(fileId, before, opts.saveTimeoutMs))) {
      return { fileId, outcome: 'failed', detail: 'force-save was not confirmed in time' };
    }
  } else if (fs?.error !== ERR_NOT_MODIFIED) {
    return { fileId, outcome: 'failed', detail: `force-save error ${fs?.error}` };
  }
  log(`  ${fileId}: saved, dropping editors`);

  // 3. Drop.
  await markSessionMoved(fileId);
  const drop = await dsCommand({ c: 'drop', key: documentKey }, 'drain');
  if (drop?.error !== ERR_NONE) {
    return { fileId, outcome: 'failed', detail: `drop error ${drop?.error}` };
  }

  // 4. Wait until DS has ended the session (or its closing callback has cleared the key).
  const deadline = Date.now() + opts.closeTimeoutMs;
  while (Date.now() < deadline) {
    await sleep(opts.pollMs);
    if ((await getActiveDocumentKey(fileId)) !== documentKey) return { fileId, outcome: 'closed' };
    if ((await sessionState(documentKey)) === 'gone') {
      // Content is saved (step 2); the closing callback may still be stuck on a dead
      // connection. End the tracked session ourselves so the next open gets a fresh key.
      if ((await getActiveDocumentKey(fileId)) === documentKey) await markDocumentClosed(fileId);
      return { fileId, outcome: 'closed' };
    }
  }
  return { fileId, outcome: 'failed', detail: 'session still open on this box after the drop' };
}

export async function drainBox(options: DrainOptions = {}): Promise<DrainResult> {
  const log = options.log ?? (() => {});
  const opts = {
    closeTimeoutMs: options.closeTimeoutMs ?? 120_000,
    saveTimeoutMs: options.saveTimeoutMs ?? 20_000,
    pollMs: options.pollMs ?? 1000,
    maxPasses: options.maxPasses ?? 4,
    concurrency: options.concurrency ?? 5,
  };

  let closed = 0;
  let passes = 0;
  for (; passes < opts.maxPasses; ) {
    passes++;
    // Only real file ids. A malformed key (a test run writing to a shared Redis, a
    // hand-made key) must not fail the drain and block a deploy.
    const tracked = (await getActiveDocuments()).filter((d) => UUID.test(d.fileId));
    const results: DrainDocResult[] = [];
    for (let i = 0; i < tracked.length; i += opts.concurrency) {
      const batch = tracked.slice(i, i + opts.concurrency);
      results.push(
        ...(await Promise.all(
          batch.map((d) =>
            drainDocument(d.fileId, d.documentKey, opts, log).catch(
              (err): DrainDocResult => ({ fileId: d.fileId, outcome: 'failed', detail: String(err) })
            )
          )
        ))
      );
    }

    const failed = results.filter((r) => r.outcome === 'failed');
    closed += results.filter((r) => r.outcome === 'closed').length;
    const present = results.filter((r) => r.outcome !== 'not-here');
    log(`pass ${passes}: ${tracked.length} tracked, ${present.length} open here, ${failed.length} failed`);

    if (failed.length > 0) return { ok: false, passes, closed, failed };
    // A pass that found nothing open on this box means the box is empty.
    if (present.length === 0) return { ok: true, passes, closed, failed: [] };
  }
  return {
    ok: false,
    passes,
    closed,
    failed: [{ fileId: '*', outcome: 'failed', detail: 'documents kept opening during the drain' }],
  };
}
