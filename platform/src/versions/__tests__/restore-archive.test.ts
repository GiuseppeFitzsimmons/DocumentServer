import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';
import http from 'http';

// Restore must keep a copy of the current content before overwriting it, and must not
// overwrite anything if that copy could not be made.

vi.mock('../../config.js', () => ({ config: { DS_JWT_SECRET: 's', PLATFORM_BASE_URL: 'http://x' } }));
vi.mock('../../auth/middleware.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.session = { userId: 'owner' }; next(); },
}));

const FILE = { id: 'f1', userId: 'owner', name: 'a.docx', s3Key: 'owner/f1', mimeType: 'x', sizeBytes: 3, updatedAt: new Date() };
const calls: string[] = [];

vi.mock('../../storage/metadata.js', () => ({
  getFile: vi.fn(async () => FILE),
  updateFile: vi.fn(async () => { calls.push('updateFile'); }),
}));
vi.mock('../../storage/s3.js', () => ({
  download: vi.fn(async () => (async function* () { yield Buffer.from('old-version'); })()),
  upload: vi.fn(async (key: string) => { calls.push(`upload:${key}`); }),
}));
vi.mock('../repository.js', () => ({ getVersion: vi.fn(async () => ({ s3Key: 'owner/f1/versions/1.docx' })) }));
vi.mock('../../sharing/service.js', () => ({ getShare: vi.fn() }));
vi.mock('../../db/pool.js', () => ({ pool: { query: vi.fn() } }));
vi.mock('../../ds/save-events.js', () => ({ waitForSave: vi.fn(async () => true) }));
vi.mock('../../ds/command-service.js', () => ({
  dsCommandForDocument: vi.fn(async () => ({ error: 1 })),
  dsCommandAll: vi.fn(async () => []),
}));
vi.mock('../../ds/active-documents.js', () => ({
  getActiveDocumentKey: vi.fn(async () => null),
  markDocumentClosed: vi.fn(async () => {}),
  retireDocumentKey: vi.fn(async () => {}),
}));
const mockArchive = vi.fn();
vi.mock('../../ds/callback.js', () => ({
  archiveCurrentVersion: (...a: unknown[]) => mockArchive(...a),
}));

import { versionRouter } from '../routes.js';

function post(path: string): Promise<{ status: number; body: any }> {
  const app = express();
  app.use('/api/files', versionRouter);
  return new Promise((resolve, reject) => {
    const server = http.createServer(app).listen(0, () => {
      const port = (server.address() as any).port;
      const req = http.request({ port, path, method: 'POST' }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode!, body: JSON.parse(data) }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      req.end();
    });
  });
}

beforeEach(() => { calls.length = 0; mockArchive.mockReset(); });

describe('version restore keeps the current content', () => {
  it('archives the current content BEFORE overwriting it', async () => {
    mockArchive.mockImplementation(async () => { calls.push('archive'); });
    const r = await post('/api/files/f1/versions/1/restore');
    expect(r.status).toBe(200);
    expect(calls).toEqual(['archive', 'upload:owner/f1', 'updateFile']);
    expect(mockArchive.mock.calls[0][1].actions[0].userid).toBe('owner');
  });

  it('overwrites nothing when the archive fails', async () => {
    mockArchive.mockRejectedValue(new Error('s3 down'));
    const r = await post('/api/files/f1/versions/1/restore');
    expect(r.status).toBe(500);
    expect(calls).toEqual([]);
  });
});
