/**
 * Recovery of "forgotten" copies.
 *
 * When DocumentServer cannot deliver a document's final save (the callback keeps
 * failing, or the box it was on went away), it stores the unsaved document as a
 * "forgotten" copy on that box's disk. Our session key for the file stays tracked
 * (the closing callback never succeeded), so every later open reuses the same key,
 * DS opens "from forgotten", and the user sees the "opened from a server backup copy"
 * dialog on every open. The edits themselves are only in that copy.
 *
 * On editor open, before the session key is resolved, this module looks for a copy
 * under the tracked key and, if found, saves it as the file's current content through
 * the same rules as a normal save (size, quota, archive the previous version), deletes
 * the copy, and clears the tracked key so the open gets a fresh session.
 *
 * Every failure here leaves things as they were (the copy stays in DS, the key stays
 * tracked) and lets the editor open normally. Nothing is deleted before the content is
 * safely stored.
 */
import * as metadata from '../storage/metadata.js';
import { applyDocumentSave } from './callback.js';
import { dsCommand } from './command-service.js';
import { dsPeerUrls } from './peers.js';
import {
  getActiveDocumentKey,
  isDocumentKeyRetired,
  markDocumentClosed,
  withRecoveryLock,
} from './active-documents.js';
import { notifySaveComplete } from './save-events.js';

export type RecoveryResult =
  | { recovered: false; reason: 'no-session' | 'retired' | 'none-found' | 'live-session' | 'busy' | 'error' }
  | { recovered: false; reason: 'rejected'; why: 'size_limit_exceeded' | 'quota_exceeded' }
  | { recovered: true; peer: string };

interface Found {
  peer: string;
  url: string;
}

async function findForgotten(key: string, peers: string[]): Promise<{ found?: Found; live: boolean }> {
  let found: Found | undefined;
  for (const peer of peers) {
    try {
      // A live session on the key means people are editing right now (a document opened
      // from the copy). Leave it alone: its closing save goes through the normal path.
      const info = await dsCommand({ c: 'info', key }, 'forgotten', peer);
      if (info?.error === 0) return { live: true };

      const res = await dsCommand({ c: 'getForgotten', key }, 'forgotten', peer);
      if (res?.error === 0 && typeof res.url === 'string' && !found) {
        found = { peer, url: res.url };
      }
    } catch (err) {
      console.warn('[forgotten] peer unreachable, skipping', { peer, err: String(err) });
    }
  }
  return { found, live: false };
}

async function recover(fileId: string): Promise<RecoveryResult> {
  const key = await getActiveDocumentKey(fileId);
  if (!key) return { recovered: false, reason: 'no-session' };

  // A retired key belongs to a session that was replaced on purpose (version restore).
  // Its copy must never overwrite the restored content.
  if (await isDocumentKeyRetired(key)) {
    await markDocumentClosed(fileId);
    return { recovered: false, reason: 'retired' };
  }

  const peers = dsPeerUrls();
  const { found, live } = await findForgotten(key, peers);
  if (live) return { recovered: false, reason: 'live-session' };
  if (!found) return { recovered: false, reason: 'none-found' };

  const file = await metadata.getFile(fileId);
  if (!file) return { recovered: false, reason: 'none-found' };

  const response = await fetch(found.url);
  if (!response.ok) {
    console.error('[forgotten] could not download the copy', { fileId, status: response.status });
    return { recovered: false, reason: 'error' };
  }
  const buffer = Buffer.from(await response.arrayBuffer());

  const outcome = await applyDocumentSave(file, buffer, {});
  if (!outcome.ok) {
    // The copy was rejected by the size or quota rule, exactly as the live save was.
    // Keep it in DS (the user can free space and ask us to recover it), clear the
    // tracked key so the file opens normally, and let the usual over-quota message show.
    console.warn('[forgotten] copy not recovered', { fileId, why: outcome.reason });
    await markDocumentClosed(fileId);
    return { recovered: false, reason: 'rejected', why: outcome.reason };
  }

  // The content is stored. Only now remove the copy and end the old session.
  try {
    const del = await dsCommand({ c: 'deleteForgotten', key }, 'forgotten', found.peer);
    if (del?.error !== 0) console.warn('[forgotten] deleteForgotten returned', { fileId, del });
  } catch (err) {
    console.warn('[forgotten] deleteForgotten failed (content is saved)', { fileId, err: String(err) });
  }
  await markDocumentClosed(fileId);
  notifySaveComplete(fileId);
  console.log('[forgotten] recovered unsaved copy', { fileId, key, peer: found.peer, bytes: buffer.length });
  return { recovered: true, peer: found.peer };
}

/**
 * Recover a leftover forgotten copy for this file, if there is one. Safe to call on
 * every editor open: it returns quickly when no session is tracked. Never throws.
 */
export async function recoverForgottenCopy(fileId: string): Promise<RecoveryResult> {
  try {
    const result = await withRecoveryLock(fileId, () => recover(fileId));
    return result ?? { recovered: false, reason: 'busy' };
  } catch (err) {
    console.error('[forgotten] recovery failed, opening normally', { fileId, err: String(err) });
    return { recovered: false, reason: 'error' };
  }
}
