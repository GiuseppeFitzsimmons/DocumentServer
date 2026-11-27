import { Router } from 'express';
import { requireAuth } from '../auth/middleware.js';
import { getFile } from '../storage/metadata.js';
import { buildEditorConfig } from '../ds/editorConfig.js';
import type { SharingSettingsEntry } from '../ds/editorConfig.js';
import { getShare, listSharesForFile, type SharePermissions } from '../sharing/service.js';
import { pool } from '../db/pool.js';
import { getLatestVersionNumber } from '../versions/repository.js';
import { config } from '../config.js';
import { getOrCreateDocumentKey } from '../ds/active-documents.js';
import { recoverForgottenCopy } from '../ds/forgotten.js';

/**
 * Key for this file's co-editing session. Everyone who opens the file while a
 * session is open gets that session's key; DocumentServer treats a different key
 * as a separate copy, and our key formula changes on every save (including
 * force-saves). Falls back to the formula if Redis is unavailable.
 */
async function sessionKeyFor(file: { id: string; updatedAt: Date }): Promise<string> {
  const candidate = `${file.id}_${file.updatedAt.getTime()}`;
  try {
    return await getOrCreateDocumentKey(file.id, candidate);
  } catch (err) {
    console.error('[editor] Failed to resolve session key, using DB-derived key:', err);
    return candidate;
  }
}

/**
 * If DocumentServer is holding an unsaved "forgotten" copy for this file, save it
 * before opening, and return the file as it is afterwards (the save changes updated_at,
 * which the session key is derived from).
 */
async function withRecoveredCopy<T extends { id: string; updatedAt: Date }>(file: T): Promise<T> {
  const result = await recoverForgottenCopy(file.id);
  if (!result.recovered) return file;
  const fresh = await getFile(file.id);
  return (fresh as unknown as T) ?? file;
}

export function summarizePermissions(p: SharePermissions): string {
  if (p.edit && p.download && p.print && p.copy && p.comment && p.review && p.chat && p.fillForms) {
    return 'Full Access';
  }
  if (p.edit) return 'Edit';
  if (p.comment) return 'Comment Only';
  return 'View Only';
}

export const editorRouter = Router();

editorRouter.get('/editor/:fileId', requireAuth, async (req, res) => {
  const fileId = req.params.fileId as string;
  const userId = req.session.userId!;

  try {
    const file = await getFile(fileId);
    if (!file) {
      res.status(404).json({ error: 'Not found' });
      return;
    }

    const isOwner = file.userId === userId;

    // Get current user's display name
    const userResult = await pool.query(
      'SELECT display_name FROM users WHERE id = $1',
      [userId]
    );
    const displayName = userResult.rows[0]?.display_name ?? 'User';

    // Get owner display name
    let ownerDisplayName: string;
    if (isOwner) {
      ownerDisplayName = displayName;
    } else {
      const ownerResult = await pool.query(
        'SELECT display_name FROM users WHERE id = $1',
        [file.userId]
      );
      ownerDisplayName = ownerResult.rows[0]?.display_name ?? 'Owner';
    }

    // Query shares for the file and build sharingSettings array
    const shares = await listSharesForFile(fileId, file.userId);
    const sharingSettings: SharingSettingsEntry[] = [
      { user: ownerDisplayName, permissions: 'Full Access', isLink: false },
      ...shares.map((share) => ({
        user: share.inviteeDisplayName,
        permissions: summarizePermissions(share.permissions),
        isLink: false,
      })),
    ];

    // If the user is not the owner, check for a share record
    if (!isOwner) {
      const share = await getShare(fileId, userId);
      if (!share) {
        res.status(403).json({ error: 'Forbidden' });
        return;
      }

      const hasVersions = (await getLatestVersionNumber(fileId)) > 0;

      const openFile = await withRecoveredCopy(file);
      const documentKey = await sessionKeyFor(openFile);
      const editorConfig = buildEditorConfig({
        file: openFile,
        user: { id: userId, name: displayName },
        sharePermissions: share.permissions,
        sharingSettings,
        isOwner,
        hasVersions,
        documentKey,
      });

      res.render('editor', {
        title: file.name,
        editorConfig,
        dsUrl: config.NODE_ENV === 'development' ? config.DS_URL : '',
        fileId: fileId,
        isOwner,
        ownerName: ownerDisplayName,
        layout: false,
      });
      return;
    }

    // Owner path: full permissions
    const hasVersions = (await getLatestVersionNumber(fileId)) > 0;

    const openFile = await withRecoveredCopy(file);
    const documentKey = await sessionKeyFor(openFile);
    const editorConfig = buildEditorConfig({
      file: openFile,
      user: { id: userId, name: displayName },
      sharingSettings,
      isOwner,
      hasVersions,
      documentKey,
    });

    res.render('editor', {
      title: file.name,
      editorConfig,
      dsUrl: config.NODE_ENV === 'development' ? config.DS_URL : '',
      fileId: fileId,
      isOwner,
      ownerName: ownerDisplayName,
      layout: false,
    });
  } catch (err) {
    console.error('Editor page error:', err);
    res.status(500).json({ error: 'Internal server error' });
  }
});
