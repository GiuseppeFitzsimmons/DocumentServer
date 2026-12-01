import { Router } from 'express';
import jwt from 'jsonwebtoken';
import { Readable } from 'stream';
import { config } from '../config.js';
import * as storage from '../storage/s3.js';
import * as metadata from '../storage/metadata.js';
import * as versionRepo from '../versions/repository.js';
import { checkQuota, getMaxFileBytes } from '../storage/quota.js';
import { markDocumentClosed, isDocumentKeyRetired, wasSessionMoved } from './active-documents.js';
import { notifySaveComplete } from './save-events.js';
import { setSaveStatus, clearSaveStatus, getSaveStatus } from './save-status.js';
import path from 'path';

export const callbackRouter = Router();

// Warn when a save reaches this fraction of the plan's per-file cap
const WARN_FRACTION = 0.8;

export interface CallbackPayload {
  status: number;
  url?: string;
  key?: string;
  changesurl?: string;
  history?: { changes: object[]; serverVersion: string };
  users?: string[];
  actions?: Array<{ type: number; userid: string }>;
}

/**
 * Copy the file's current content into a new version (blob + file_versions row), then
 * prune to the version cap. Used before every overwrite: a save, a recovered forgotten
 * copy, and a version restore.
 */
export async function archiveCurrentVersion(
  file: metadata.FileRecord,
  payload: CallbackPayload
): Promise<void> {
  // Determine which user triggered the save
  const userId = payload.actions?.[0]?.userid ?? file.userId;

  // Download current file content from storage
  const currentStream = await storage.download(file.s3Key);
  const chunks: Buffer[] = [];
  for await (const chunk of currentStream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const currentContent = Buffer.concat(chunks);

  // Compute next version number
  const latestVersion = await versionRepo.getLatestVersionNumber(file.id);
  const nextVersion = latestVersion + 1;

  // Build versioned storage key
  const ext = path.extname(file.name);
  const versionS3Key = `${file.userId}/${file.id}/versions/${nextVersion}${ext}`;

  // Upload current content to versioned key
  await storage.upload(versionS3Key, currentContent, file.mimeType);

  // Document key for this version
  const documentKey = `${file.id}_${file.updatedAt.getTime()}`;

  // Handle diff/changes
  let changesS3Key: string | null = null;
  let changesJson: object | null = null;

  if (payload.changesurl) {
    try {
      const diffResponse = await fetch(payload.changesurl);
      if (diffResponse.ok && diffResponse.body) {
        const diffStream = Readable.fromWeb(diffResponse.body as any);
        const diffChunks: Buffer[] = [];
        for await (const chunk of diffStream) {
          diffChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        const diffBuffer = Buffer.concat(diffChunks);
        const diffKey = `${file.userId}/${file.id}/versions/${nextVersion}.diff.zip`;
        await storage.upload(diffKey, diffBuffer, 'application/zip');
        changesS3Key = diffKey;
      }
    } catch (err) {
      console.error('Failed to download diff zip from changesurl', { fileId: file.id, err });
      changesS3Key = null;
    }
  }

  if (payload.history) {
    changesJson = payload.history;
  }

  // Insert version record
  await versionRepo.insertVersion({
    fileId: file.id,
    versionNumber: nextVersion,
    s3Key: versionS3Key,
    sizeBytes: currentContent.length,
    changesS3Key,
    changesJson,
    documentKey,
    createdBy: userId,
  });

  // Prune old versions beyond the cap
  try {
    const pruned = await versionRepo.pruneOldVersions(file.id);
    for (const entry of pruned) {
      await storage.remove(entry.s3Key);
      if (entry.changesS3Key) {
        await storage.remove(entry.changesS3Key);
      }
    }
  } catch (err) {
    console.error('Failed to prune old versions', { fileId: file.id, err });
  }
}

export type SaveOutcome = { ok: true } | { ok: false; reason: 'size_limit_exceeded' | 'quota_exceeded' };

/**
 * Persist new document content for a file: size and quota checks, archive the prior
 * version, upload, update metadata. Shared by the DS save callback and by recovery of a
 * "forgotten" copy (platform/src/ds/forgotten.ts), so both apply exactly the same rules.
 * A rejected save writes nothing (no version blob, no row).
 */
export async function applyDocumentSave(
  file: metadata.FileRecord,
  buffer: Buffer,
  payload: Pick<CallbackPayload, 'actions' | 'changesurl' | 'history'>
): Promise<SaveOutcome> {
  const MAX_SAVE_SIZE_BYTES = await getMaxFileBytes(file.userId);
  const WARN_SIZE_BYTES = MAX_SAVE_SIZE_BYTES * WARN_FRACTION;

  // Reject save if file exceeds the owner's plan size limit
  if (buffer.length > MAX_SAVE_SIZE_BYTES) {
    console.warn('Save rejected: file exceeds size limit', {
      fileId: file.id,
      size: buffer.length,
      limit: MAX_SAVE_SIZE_BYTES,
    });
    // Store rejection reason so client can query it
    void setSaveStatus(file.id, {
      reason: 'size_limit_exceeded',
      size: buffer.length,
      limit: MAX_SAVE_SIZE_BYTES,
    });
    return { ok: false, reason: 'size_limit_exceeded' };
  }

  // Reject save if account quota is exceeded. Version blobs are free and not
  // counted in usage, so a save simply replaces the file's current size with
  // the new buffer.
  const quotaCheck = await checkQuota(file.userId, buffer.length, file.sizeBytes);
  if (!quotaCheck.ok) {
    console.warn('Save rejected: account quota exceeded', {
      fileId: file.id,
      userId: file.userId,
      currentUsage: quotaCheck.quota.usedBytes,
      newFileSize: buffer.length,
      projected: quotaCheck.projectedBytes,
      limit: quotaCheck.quota.limitBytes,
    });
    void setSaveStatus(file.id, {
      reason: 'quota_exceeded',
      size: quotaCheck.projectedBytes,
      limit: quotaCheck.quota.limitBytes,
    });
    return { ok: false, reason: 'quota_exceeded' };
  }

  // Track warning state if approaching limit
  if (buffer.length > WARN_SIZE_BYTES) {
    void setSaveStatus(file.id, {
      reason: 'size_warning',
      size: buffer.length,
      limit: MAX_SAVE_SIZE_BYTES,
    });
  } else {
    // Clear any previous warning
    void clearSaveStatus(file.id);
  }

  // Checks passed. NOW archive the prior version (uploads a blob + inserts a
  // file_versions row). Done only for accepted saves so rejected attempts
  // never grow storage.
  try {
    await archiveCurrentVersion(file, payload as CallbackPayload);
  } catch (err) {
    console.error('Failed to archive version, continuing with save', { fileId: file.id, err });
  }

  // Upload to storage, replacing previous version
  await storage.upload(file.s3Key, buffer, file.mimeType);

  // Update metadata
  await metadata.updateFile(file.id, { sizeBytes: buffer.length });
  return { ok: true };
}

// POST /api/ds/callback?fileId=
// Authenticated via DS JWT in Authorization header
callbackRouter.post('/', async (req, res) => {
  try {
    // Verify JWT from DocumentServer
    const authHeader = req.headers.authorization;
    if (!authHeader) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7)
      : authHeader;

    try {
      jwt.verify(token, config.DS_JWT_SECRET);
    } catch {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const { fileId } = req.query as { fileId: string };
    if (!fileId) {
      console.warn('Callback missing fileId query param');
      res.json({ error: 1 });
      return;
    }

    const payload = req.body as CallbackPayload;

    // Only process status 2 (document ready for saving) and status 6 (force save)
    if (payload.status !== 2 && payload.status !== 6) {
      // Status 4 = document closed with no changes — clear active tracking
      if (payload.status === 4) {
        markDocumentClosed(fileId).catch((err) =>
          console.error('[callback] Failed to mark document closed:', err)
        );
      }
      res.json({ error: 0 });
      return;
    }

    if (!payload.url) {
      console.warn('Callback status 2/6 but no URL provided', { fileId });
      res.json({ error: 1 });
      return;
    }

    const file = await metadata.getFile(fileId);
    if (!file) {
      console.error('Callback for non-existent file', { fileId });
      res.json({ error: 1 });
      return;
    }

    // The session this save belongs to was retired because the file's content
    // was replaced outside the editor (version restore). Writing it would undo
    // that. Acknowledge with error 0 so DS stops retrying, and write nothing.
    if (payload.key && (await isDocumentKeyRetired(payload.key))) {
      console.warn('Ignoring save for retired session key', {
        fileId,
        key: payload.key,
        status: payload.status,
      });
      res.json({ error: 0 });
      return;
    }

    // Download the updated document from DS-provided URL FIRST, so we can run
    // all size/quota checks BEFORE writing anything. Archiving the prior
    // version (which uploads a blob + inserts a file_versions row) must not
    // happen for a save we are going to reject — otherwise every rejected
    // attempt would still write a version blob to storage.
    const response = await fetch(payload.url);
    if (!response.ok || !response.body) {
      console.error('Failed to download from DS URL', {
        fileId,
        url: payload.url,
        status: response.status,
      });
      // Transient: DS only retries the callback on HTTP 429/5xx, so answer 503
      // instead of 200 + error 1 (which makes DS store a "forgotten" copy).
      res.status(503).json({ error: 1 });
      return;
    }

    // Convert web ReadableStream to Node Readable
    const nodeStream = Readable.fromWeb(response.body as any);

    // Buffer the content to get size
    const chunks: Buffer[] = [];
    for await (const chunk of nodeStream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const buffer = Buffer.concat(chunks);

    const outcome = await applyDocumentSave(file, buffer, payload);
    if (!outcome.ok) {
      res.json({ error: 1 });
      return;
    }

    // Notify any waiting export routes that this file is persisted
    notifySaveComplete(fileId);

    // Status 2 = closed after saving — clear active tracking
    if (payload.status === 2) {
      markDocumentClosed(fileId).catch((err) =>
        console.error('[callback] Failed to mark document closed:', err)
      );
    }

    res.json({ error: 0 });
  } catch (err) {
    // Unexpected failure (DS download threw, S3 or DB error). Treat as
    // transient: 503 makes DS retry rather than store a forgotten copy.
    console.error('Callback handler error:', err);
    res.status(503).json({ error: 1 });
  }
});

// GET /api/ds/callback/session-moved?fileId=
// The editor page asks this when it sees a disconnect. true means a deploy
// dropped the editors on purpose so the document can move to another box, and
// the page should reload. Any other disconnect (network loss) must not reload.
callbackRouter.get('/session-moved', async (req, res) => {
  const { fileId } = req.query as { fileId?: string };
  if (!fileId || !/^[0-9a-f-]{36}$/i.test(fileId)) {
    res.json({ moved: false });
    return;
  }
  try {
    res.json({ moved: await wasSessionMoved(fileId) });
  } catch {
    res.json({ moved: false });
  }
});

// GET /api/ds/callback/save-status?fileId=
// Client polls this after onError to check if the save was rejected due to size or quota.
// Statuses live in Redis for 60 s (ds/save-status.ts), so any portal can answer.
callbackRouter.get('/save-status', async (req, res) => {
  const { fileId } = req.query as { fileId: string };
  if (!fileId) {
    res.json({ status: 'ok' });
    return;
  }

  const entry = await getSaveStatus(fileId);
  if (!entry) {
    res.json({ status: 'ok' });
    return;
  }

  res.json({
    status: entry.reason,
    size: entry.size,
    limit: entry.limit,
  });
});
