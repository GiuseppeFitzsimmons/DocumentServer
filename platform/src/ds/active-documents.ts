/**
 * Tracks which documents currently have an open editing session, and the
 * DocumentServer key that session uses.
 *
 * DocumentServer identifies a co-editing session by `document.key`: everyone with
 * the same key edits together; a different key opens a separate copy. ONLYOFFICE's
 * contract is that the key stays the same for the whole session (including
 * force-saves, callback status 6) and changes only once the session ends (status 2
 * "saved and closed" or status 4 "closed without changes").
 *
 * The DB-derived key `${fileId}_${updated_at}` changes on every save, including
 * force-saves, so the editor page must reuse the key of a session that is already
 * open instead of rebuilding it. That key lives here.
 *
 * Storage: one Redis string per file, `active_doc:<fileId>` -> documentKey, with a
 * 24 h TTL (DocumentServer's own `files` expiry is 86400 s). The TTL cleans up
 * sessions whose closing callback never arrived (DS crash, container restart).
 * The TTL is refreshed each time someone opens the document.
 *
 * Also used by the deploy force-save flow to list open documents.
 */

import Redis from 'ioredis';
import { config } from '../config.js';
import { pool } from '../db/pool.js';

const KEY_PREFIX = 'active_doc:';
/** Legacy single hash used before per-file keys. Still read (and cleaned) so open sessions survive the upgrade. */
const LEGACY_HASH = 'active_documents';
export const ACTIVE_DOC_TTL_SECONDS = 24 * 60 * 60;

let redis: Redis | null = null;

function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.REDIS_URL);
  }
  return redis;
}

function redisKey(fileId: string): string {
  return `${KEY_PREFIX}${fileId}`;
}

/**
 * Return the key of the editing session already open for this file, or record
 * `candidateKey` as the session key if none is open. Atomic (SET NX), so two users
 * opening at the same moment always end up with the same key. Refreshes the TTL.
 */
export async function getOrCreateDocumentKey(fileId: string, candidateKey: string): Promise<string> {
  const r = getRedis();
  const k = redisKey(fileId);

  // A session tracked in the pre-upgrade hash keeps its key.
  const legacy = await r.hget(LEGACY_HASH, fileId);
  if (legacy) {
    await r.set(k, legacy, 'EX', ACTIVE_DOC_TTL_SECONDS, 'NX');
    await r.hdel(LEGACY_HASH, fileId);
  }

  const created = await r.set(k, candidateKey, 'EX', ACTIVE_DOC_TTL_SECONDS, 'NX');
  if (created === 'OK') return candidateKey;

  const existing = await r.get(k);
  if (existing) {
    await r.expire(k, ACTIVE_DOC_TTL_SECONDS);
    return existing;
  }
  // Expired between the two calls: claim it again.
  await r.set(k, candidateKey, 'EX', ACTIVE_DOC_TTL_SECONDS);
  return candidateKey;
}

/**
 * Record that a document is being actively edited with the given key.
 * Prefer getOrCreateDocumentKey on editor open; this overwrites any existing key.
 */
export async function markDocumentOpen(fileId: string, documentKey: string): Promise<void> {
  await getRedis().set(redisKey(fileId), documentKey, 'EX', ACTIVE_DOC_TTL_SECONDS);
}

/**
 * The session for this file has ended (callback status 2 or 4), or its content was
 * replaced outside the editor (version restore). The next open gets a fresh key.
 */
export async function markDocumentClosed(fileId: string): Promise<void> {
  const r = getRedis();
  await r.del(redisKey(fileId));
  await r.hdel(LEGACY_HASH, fileId);
}

// --- Retired session keys ---------------------------------------------------
// A session whose file content was replaced outside the editor (version restore)
// is "retired": DocumentServer may still deliver a late save callback for it
// (the final status-2 save once its editors are dropped), and that save must not
// overwrite the replaced content. 1 h comfortably covers DS's close-save delay.
const RETIRED_PREFIX = 'retired_doc_key:';
export const RETIRED_KEY_TTL_SECONDS = 60 * 60;

/** Mark a session key as retired: callbacks carrying it will be ignored. */
export async function retireDocumentKey(documentKey: string): Promise<void> {
  await getRedis().set(`${RETIRED_PREFIX}${documentKey}`, '1', 'EX', RETIRED_KEY_TTL_SECONDS);
}

/** Whether a callback's key belongs to a retired session. */
export async function isDocumentKeyRetired(documentKey: string): Promise<boolean> {
  return (await getRedis().exists(`${RETIRED_PREFIX}${documentKey}`)) === 1;
}

// --- Recovery lock ----------------------------------------------------------
// Two people opening a file at once must not both recover its forgotten copy. The
// second waits (up to waitMs) for the first to finish, then runs its own check, which
// then finds nothing to do. Returns undefined if the lock could not be had in time.
const RECOVER_LOCK_PREFIX = 'recover_lock:';

export async function withRecoveryLock<T>(
  fileId: string,
  fn: () => Promise<T>,
  waitMs = 15_000
): Promise<T | undefined> {
  const r = getRedis();
  const k = `${RECOVER_LOCK_PREFIX}${fileId}`;
  const deadline = Date.now() + waitMs;
  while ((await r.set(k, '1', 'EX', 60, 'NX')) !== 'OK') {
    if (Date.now() >= deadline) return undefined;
    await new Promise((res) => setTimeout(res, 250));
  }
  try {
    return await fn();
  } finally {
    await r.del(k).catch(() => {});
  }
}

// --- Slot rotation: "session moved" marker -----------------------------------
// Set just before a document's editors are dropped for a move. The editor page
// asks for it when it sees a disconnect, and reloads only if the drop was ours
// (a network blip must not reload a page whose unsaved text the user can still copy).
const MOVED_PREFIX = 'session_moved:';
export const SESSION_MOVED_TTL_SECONDS = 5 * 60;

export async function markSessionMoved(fileId: string): Promise<void> {
  await getRedis().set(`${MOVED_PREFIX}${fileId}`, '1', 'EX', SESSION_MOVED_TTL_SECONDS);
}

export async function wasSessionMoved(fileId: string): Promise<boolean> {
  return (await getRedis().exists(`${MOVED_PREFIX}${fileId}`)) === 1;
}

/** Key of the open session for this file, or null if none is open. */
export async function getActiveDocumentKey(fileId: string): Promise<string | null> {
  const r = getRedis();
  const key = (await r.get(redisKey(fileId))) || (await r.hget(LEGACY_HASH, fileId));
  return key || null;
}

/** All open sessions as { fileId, documentKey }. Uses SCAN, never KEYS. */
export async function getActiveDocuments(): Promise<Array<{ fileId: string; documentKey: string }>> {
  const r = getRedis();
  const found = new Map<string, string>();

  // Pre-upgrade entries first; per-file keys override them.
  const legacy = await r.hgetall(LEGACY_HASH);
  for (const [fileId, documentKey] of Object.entries(legacy)) found.set(fileId, documentKey);

  let cursor = '0';
  do {
    const [next, keys] = await r.scan(cursor, 'MATCH', `${KEY_PREFIX}*`, 'COUNT', 200);
    cursor = next;
    if (keys.length) {
      const values = await r.mget(...keys);
      keys.forEach((k, i) => {
        const v = values[i];
        if (v) found.set(k.slice(KEY_PREFIX.length), v);
      });
    }
  } while (cursor !== '0');

  return Array.from(found, ([fileId, documentKey]) => ({ fileId, documentKey }));
}

/**
 * Fallback: get all possible document keys from the database.
 * This constructs keys using the same formula as editorConfig:
 *   `${file.id}_${file.updatedAt.getTime()}`
 *
 * Used as a safety net when Redis tracking might have gaps (e.g. after a
 * platform restart where Redis wasn't persisted).
 */
export async function getAllDocumentKeysFromDB(): Promise<Array<{ fileId: string; documentKey: string }>> {
  const { rows } = await pool.query(
    `SELECT id, updated_at FROM files`
  );
  return rows.map((row: any) => ({
    fileId: row.id as string,
    documentKey: `${row.id}_${new Date(row.updated_at).getTime()}`,
  }));
}

/**
 * Get the comprehensive list of document keys to forcesave.
 * Merges Redis-tracked active docs with the DB fallback, deduplicating by fileId.
 * The Redis-tracked keys take priority (they reflect the current editing session's key).
 */
export async function getDocumentsToForceSave(
  strategy: 'tracked' | 'all' | 'both' = 'both'
): Promise<Array<{ fileId: string; documentKey: string }>> {
  if (strategy === 'tracked') {
    return getActiveDocuments();
  }

  if (strategy === 'all') {
    return getAllDocumentKeysFromDB();
  }

  // 'both' — merge with Redis taking priority
  const tracked = await getActiveDocuments();
  const fromDb = await getAllDocumentKeysFromDB();

  const merged = new Map<string, string>();

  // DB keys as baseline
  for (const { fileId, documentKey } of fromDb) {
    merged.set(fileId, documentKey);
  }

  // Redis-tracked keys override (they have the current session key)
  for (const { fileId, documentKey } of tracked) {
    merged.set(fileId, documentKey);
  }

  return Array.from(merged.entries()).map(([fileId, documentKey]) => ({
    fileId,
    documentKey,
  }));
}
