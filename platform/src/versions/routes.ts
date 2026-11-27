import { Router } from 'express';
import { markDocumentClosed, getActiveDocumentKey, retireDocumentKey } from '../ds/active-documents.js';
import { archiveCurrentVersion } from '../ds/callback.js';
import { dsCommandForDocument, dsCommandAll } from '../ds/command-service.js';
import { waitForSave } from '../ds/save-events.js';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { requireAuth } from '../auth/middleware.js';
import * as metadata from '../storage/metadata.js';
import * as storage from '../storage/s3.js';
import * as versionRepo from './repository.js';
import { getShare } from '../sharing/service.js';
import { pool } from '../db/pool.js';

export const versionRouter = Router();

// Helper: check if user has access to the file (owner or shared)
async function checkFileAccess(fileId: string, userId: string): Promise<{ file: metadata.FileRecord; canEdit: boolean } | null> {
  const file = await metadata.getFile(fileId);
  if (!file) return null;

  if (file.userId === userId) {
    return { file, canEdit: true };
  }

  const share = await getShare(fileId, userId);
  if (!share) return null;

  return { file, canEdit: share.permissions.edit };
}

// GET /api/files/:fileId/versions - List versions
versionRouter.get('/:fileId/versions', requireAuth, async (req, res) => {
  try {
    const fileId = req.params.fileId as string;
    const userId = req.session.userId!;

    const access = await checkFileAccess(fileId, userId);
    if (!access) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const versions = await versionRepo.listVersions(fileId);

    // Get display names for users
    const userIds = [...new Set(versions.map((v) => v.createdBy))];
    const userNames: Record<string, string> = {};
    if (userIds.length > 0) {
      const { rows } = await pool.query(
        `SELECT id, display_name FROM users WHERE id = ANY($1)`,
        [userIds]
      );
      for (const row of rows) {
        userNames[row.id as string] = row.display_name as string;
      }
    }

    // Build current version info from file
    const currentVersion = versions.length > 0 ? versions[0].versionNumber + 1 : 1;

    const history = versions.map((v) => {
      const entry: Record<string, unknown> = {
        version: v.versionNumber,
        key: v.documentKey,
        created: v.createdAt.toISOString(),
        user: { id: v.createdBy, name: userNames[v.createdBy] || 'Unknown' },
        changes: v.changesJson,
      };
      entry.token = jwt.sign(entry, config.DS_JWT_SECRET);
      return entry;
    });

    res.json({ currentVersion, history });
  } catch (err) {
    console.error('Version list error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/files/:fileId/versions/:ver/content - Serve archived file (JWT auth for DS)
versionRouter.get('/:fileId/versions/:ver/content', async (req, res) => {
  try {
    const fileId = req.params.fileId as string;
    const ver = req.params.ver as string;
    const token = req.query.token as string;

    if (!token) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    try {
      jwt.verify(token, config.DS_JWT_SECRET);
    } catch {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const versionNumber = parseInt(ver, 10);
    const version = await versionRepo.getVersion(fileId, versionNumber);
    if (!version) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const stream = await storage.download(version.s3Key);
    stream.pipe(res);
  } catch (err) {
    console.error('Version content serve error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/files/:fileId/versions/:ver/diff - Serve diff zip (JWT auth for DS)
versionRouter.get('/:fileId/versions/:ver/diff', async (req, res) => {
  try {
    const fileId = req.params.fileId as string;
    const ver = req.params.ver as string;
    const token = req.query.token as string;

    if (!token) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    try {
      jwt.verify(token, config.DS_JWT_SECRET);
    } catch {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    const versionNumber = parseInt(ver, 10);
    const version = await versionRepo.getVersion(fileId, versionNumber);
    if (!version || !version.changesS3Key) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const stream = await storage.download(version.changesS3Key);
    res.setHeader('Content-Type', 'application/zip');
    stream.pipe(res);
  } catch (err) {
    console.error('Version diff serve error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /api/files/:fileId/versions/:ver/data - History data for DS
versionRouter.get('/:fileId/versions/:ver/data', requireAuth, async (req, res) => {
  try {
    const fileId = req.params.fileId as string;
    const ver = req.params.ver as string;
    const userId = req.session.userId!;

    const access = await checkFileAccess(fileId, userId);
    if (!access) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const versionNumber = parseInt(ver, 10);
    const version = await versionRepo.getVersion(fileId, versionNumber);
    if (!version) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const file = access.file;
    const fileExt = file.name.includes('.') ? file.name.split('.').pop()! : '';
    const platformBaseUrl = config.PLATFORM_BASE_URL;

    // Generate signed token for DS to fetch version content
    const contentToken = jwt.sign({ fileId, ver: versionNumber }, config.DS_JWT_SECRET, { expiresIn: '1h' });

    const data: Record<string, unknown> = {
      version: versionNumber,
      key: version.documentKey,
      fileType: fileExt,
      url: `${platformBaseUrl}/api/files/${fileId}/versions/${versionNumber}/content?token=${contentToken}`,
    };

    // Add previous version reference if available
    if (versionNumber > 1) {
      const prevVersion = await versionRepo.getVersion(fileId, versionNumber - 1);
      if (prevVersion) {
        const prevToken = jwt.sign({ fileId, ver: versionNumber - 1 }, config.DS_JWT_SECRET, { expiresIn: '1h' });
        data.previous = {
          version: prevVersion.versionNumber,
          key: prevVersion.documentKey,
          fileType: fileExt,
          url: `${platformBaseUrl}/api/files/${fileId}/versions/${prevVersion.versionNumber}/content?token=${prevToken}`,
        };
      }
    }

    // Add changes URL if diff exists
    if (version.changesS3Key) {
      const diffToken = jwt.sign({ fileId, ver: versionNumber }, config.DS_JWT_SECRET, { expiresIn: '1h' });
      data.changesUrl = `${platformBaseUrl}/api/files/${fileId}/versions/${versionNumber}/diff?token=${diffToken}`;
    }

    // Sign the entire data payload as a token for DS verification
    const token = jwt.sign(data, config.DS_JWT_SECRET);

    res.json({ ...data, token });
  } catch (err) {
    console.error('Version data error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /api/files/:fileId/versions/:ver/restore - Restore a version
versionRouter.post('/:fileId/versions/:ver/restore', requireAuth, async (req, res) => {
  try {
    const fileId = req.params.fileId as string;
    const ver = req.params.ver as string;
    const userId = req.session.userId!;

    const access = await checkFileAccess(fileId, userId);
    if (!access) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    if (!access.canEdit) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }

    const versionNumber = parseInt(ver, 10);
    const version = await versionRepo.getVersion(fileId, versionNumber);
    if (!version) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const file = access.file;

    // Read the version to restore first. The force-save below archives a new
    // version, and pruning to MAX_VERSIONS_PER_FILE could otherwise delete this one.
    const versionStream = await storage.download(version.s3Key);
    const versionChunks: Buffer[] = [];
    for await (const chunk of versionStream) {
      versionChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const versionContent = Buffer.concat(versionChunks);

    // If the document is open for editing, end that session before replacing the
    // content, so neither the session's editors nor DocumentServer's closing save
    // can overwrite the restore:
    //   1. force-save, so the session's latest edits become a version (not lost)
    //   2. retire its key, so any later save callback for it is ignored
    //   3. drop it, so its editors lose editing rights (they see a disconnect and
    //      reload into the restored content)
    //   4. forget it, so the next editor load gets a fresh key
    const sessionKey = await getActiveDocumentKey(file.id).catch(() => null);
    if (sessionKey) {
      try {
        const saved = waitForSave(file.id, 10000);
        const fs = await dsCommandForDocument({ c: 'forcesave', key: sessionKey, userdata: 'restore' }, 'restore');
        if (fs?.error === 0) {
          if (!(await saved)) {
            console.warn('[versions] Pre-restore force-save not confirmed within 10s', { fileId: file.id });
          }
        }
      } catch (err) {
        console.error('[versions] Pre-restore force-save failed, continuing', { fileId: file.id, err });
      }

      await retireDocumentKey(sessionKey);

      try {
        // Drop is harmless on a box that does not hold the session (it answers 0), so
        // send it to every box rather than guess which one has it.
        const drops = await dsCommandAll({ c: 'drop', key: sessionKey }, 'restore');
        const bad = drops.filter((d) => !d.result || (d.result.error !== 0 && d.result.error !== 1));
        if (bad.length) {
          console.warn('[versions] DS drop failed on some boxes', { fileId: file.id, bad });
        }
      } catch (err) {
        console.error('[versions] DS drop failed, continuing', { fileId: file.id, err });
      }

      await markDocumentClosed(file.id).catch((err) =>
        console.error('[versions] Failed to clear active session before restore:', err)
      );
    }

    // Keep what is current before overwriting it. That is the content just written by
    // the force-save above (the session's latest edits), or the last saved state when
    // no editor was open. Re-read the file: the force-save changed its content and
    // updated_at since `access.file` was loaded. If archiving fails, stop: restoring
    // anyway would destroy the current content with no copy.
    const current = (await metadata.getFile(file.id)) ?? file;
    try {
      await archiveCurrentVersion(current, { status: 0, actions: [{ type: 0, userid: userId }] });
    } catch (err) {
      console.error('[versions] Could not archive current content; restore aborted', { fileId: file.id, err });
      res.status(500).json({ error: 'Could not keep a copy of the current version; nothing was restored' });
      return;
    }

    // Copy the restored version's content to the current file key
    await storage.upload(file.s3Key, versionContent, file.mimeType);
    await metadata.updateFile(file.id, { sizeBytes: versionContent.length });

    // Clear again in case someone opened the editor while we were working: their
    // key was derived from the old content.
    await markDocumentClosed(file.id).catch((err) =>
      console.error('[versions] Failed to clear active session after restore:', err)
    );

    res.json({ success: true, droppedSession: !!sessionKey });
  } catch (err) {
    console.error('Version restore error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
