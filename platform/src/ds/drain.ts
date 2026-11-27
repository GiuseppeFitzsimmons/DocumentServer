/**
 * Drain this box's DocumentServer: save and close every document open on it, so
 * the deploy helper can swap the box out of its slot without losing edits.
 *
 * Order for each document open here (see .kiro/steering/n-slot-routing.md):
 *   1. force-save and wait until the callback has persisted it
 *   2. mark the session "moved" (so the editor page reloads instead of just
 *      sitting read-only), then drop all editors
 *   3. wait until DS's closing save (callback status 2/4) has cleared the tracked
 *      session key
 * This runs while the slot still points at THIS box, so DS's own callbacks and the
 * portal's fetches of its output all still reach it. Only after every document is
 * closed may the helper swap the slot.
 *
 * Documents that belong to other slots are not open on this box's DS: forcesave
 * answers "document key unknown" (1) and they are skipped.
 */
import { pool } from '../db/pool.js';
import { dsCommand } from './command-service.js';
import { getActiveDocuments, getActiveDocumentKey, markSessionMoved } from './active-documents.js';
import { waitForSaveConfirmation } from './forcesave.js';

// CommandService error codes, as seen from forcesave on DS 9.4.0 (probed locally):
//   0 accepted, 1 unknown key (not open on this box), 4 open but nothing to save.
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
  /** How long to wait for DS's closing save after a drop, per document. */
  closeTimeoutMs?: number;
  /** How long to wait for a force-save callback, per document. */
  saveTimeoutMs?: number;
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

async function drainDocument(
  fileId: string,
  documentKey: string,
  opts: Required<Omit<DrainOptions, 'log'>>,
  log: (msg: string) => void
): Promise<DrainDocResult> {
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

  await markSessionMoved(fileId);
  const drop = await dsCommand({ c: 'drop', key: documentKey }, 'drain');
  if (drop?.error !== ERR_NONE) {
    return { fileId, outcome: 'failed', detail: `drop error ${drop?.error}` };
  }

  // DS saves and closes the document after the last editor leaves; the callback
  // (status 2 or 4) clears the tracked key.
  const deadline = Date.now() + opts.closeTimeoutMs;
  while (Date.now() < deadline) {
    const key = await getActiveDocumentKey(fileId);
    if (key !== documentKey) return { fileId, outcome: 'closed' };
    await sleep(1000);
  }
  return { fileId, outcome: 'failed', detail: 'closing save callback did not arrive in time' };
}

export async function drainBox(options: DrainOptions = {}): Promise<DrainResult> {
  const log = options.log ?? (() => {});
  const opts = {
    closeTimeoutMs: options.closeTimeoutMs ?? 120_000,
    saveTimeoutMs: options.saveTimeoutMs ?? 20_000,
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
