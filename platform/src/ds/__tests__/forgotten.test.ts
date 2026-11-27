import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../config.js', () => ({
  config: { DS_PEER_URLS: 'http://a,http://b/', DS_INTERNAL_URL: 'http://self:8000' },
}));

const mockDsCommand = vi.fn();
vi.mock('../command-service.js', () => ({
  dsCommand: (...a: unknown[]) => mockDsCommand(...a),
}));

const mockGetFile = vi.fn();
vi.mock('../../storage/metadata.js', () => ({
  getFile: (...a: unknown[]) => mockGetFile(...a),
}));

const mockApplySave = vi.fn();
vi.mock('../callback.js', () => ({
  applyDocumentSave: (...a: unknown[]) => mockApplySave(...a),
}));

const mockGetKey = vi.fn();
const mockRetired = vi.fn();
const mockClosed = vi.fn();
vi.mock('../active-documents.js', () => ({
  getActiveDocumentKey: (...a: unknown[]) => mockGetKey(...a),
  isDocumentKeyRetired: (...a: unknown[]) => mockRetired(...a),
  markDocumentClosed: (...a: unknown[]) => mockClosed(...a),
  withRecoveryLock: async (_id: string, fn: () => Promise<unknown>) => fn(),
}));

vi.mock('../save-events.js', () => ({ notifySaveComplete: vi.fn() }));

import { recoverForgottenCopy } from '../forgotten.js';
import { dsPeerUrls } from '../peers.js';

const FILE = '828c2dee-aaf0-44a5-94b5-989447d80a89';
const KEY = `${FILE}_111`;

/** DS answers per peer and command: { 'http://a': { info: {...}, getForgotten: {...} } } */
function ds(answers: Record<string, Record<string, unknown>>) {
  mockDsCommand.mockImplementation(async (payload: any, _tag: string, peer: string) => {
    const a = answers[peer]?.[payload.c];
    if (a instanceof Error) throw a;
    return a ?? { error: 1 };
  });
}
const calls = (c: string) => mockDsCommand.mock.calls.filter(([p]) => p.c === c);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetKey.mockResolvedValue(KEY);
  mockRetired.mockResolvedValue(false);
  mockGetFile.mockResolvedValue({ id: FILE, userId: 'u', sizeBytes: 10 });
  mockApplySave.mockResolvedValue({ ok: true });
  vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.from('docx-bytes'), { status: 200 })));
});

describe('dsPeerUrls', () => {
  it('splits, trims and drops trailing slashes', () => {
    expect(dsPeerUrls()).toEqual(['http://a', 'http://b']);
  });
});

describe('recoverForgottenCopy', () => {
  it('does nothing when no session is tracked', async () => {
    mockGetKey.mockResolvedValue(null);
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'no-session' });
    expect(mockDsCommand).not.toHaveBeenCalled();
  });

  it('does nothing when no box holds a copy', async () => {
    ds({});
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'none-found' });
    expect(mockApplySave).not.toHaveBeenCalled();
    expect(mockClosed).not.toHaveBeenCalled();
  });

  it('finds a copy on the second box, saves it, deletes it there, clears the key', async () => {
    ds({ 'http://b': { getForgotten: { error: 0, url: 'http://b/cache/x.docx' }, deleteForgotten: { error: 0 } } });
    const r = await recoverForgottenCopy(FILE);
    expect(r).toEqual({ recovered: true, peer: 'http://b' });
    expect(mockApplySave).toHaveBeenCalledTimes(1);
    expect(calls('deleteForgotten').map((c) => c[2])).toEqual(['http://b']);
    expect(mockClosed).toHaveBeenCalledWith(FILE);
  });

  it('saves BEFORE deleting the copy', async () => {
    const order: string[] = [];
    mockApplySave.mockImplementation(async () => { order.push('save'); return { ok: true }; });
    mockDsCommand.mockImplementation(async (p: any, _t: string, peer: string) => {
      if (p.c === 'deleteForgotten') { order.push('delete'); return { error: 0 }; }
      if (p.c === 'getForgotten' && peer === 'http://a') return { error: 0, url: 'http://a/x' };
      return { error: 1 };
    });
    await recoverForgottenCopy(FILE);
    expect(order).toEqual(['save', 'delete']);
  });

  it('keeps the copy and the key when the save throws', async () => {
    ds({ 'http://a': { getForgotten: { error: 0, url: 'http://a/x' } } });
    mockApplySave.mockRejectedValue(new Error('s3 down'));
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'error' });
    expect(calls('deleteForgotten')).toHaveLength(0);
    expect(mockClosed).not.toHaveBeenCalled();
  });

  it('keeps the copy when the download fails', async () => {
    ds({ 'http://a': { getForgotten: { error: 0, url: 'http://a/x' } } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('no', { status: 404 })));
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'error' });
    expect(mockApplySave).not.toHaveBeenCalled();
    expect(calls('deleteForgotten')).toHaveLength(0);
  });

  it('quota rejection: keeps the copy in DS, clears the key, does not delete', async () => {
    ds({ 'http://a': { getForgotten: { error: 0, url: 'http://a/x' } } });
    mockApplySave.mockResolvedValue({ ok: false, reason: 'quota_exceeded' });
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'rejected', why: 'quota_exceeded' });
    expect(calls('deleteForgotten')).toHaveLength(0);
    expect(mockClosed).toHaveBeenCalledWith(FILE);
  });

  it('leaves a live session alone, even if a copy exists', async () => {
    ds({
      'http://a': { info: { error: 0 }, getForgotten: { error: 0, url: 'http://a/x' } },
    });
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'live-session' });
    expect(mockApplySave).not.toHaveBeenCalled();
    expect(mockClosed).not.toHaveBeenCalled();
  });

  it('a live session on the second box also blocks recovery from the first', async () => {
    ds({
      'http://a': { getForgotten: { error: 0, url: 'http://a/x' } },
      'http://b': { info: { error: 0 } },
    });
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'live-session' });
    expect(mockApplySave).not.toHaveBeenCalled();
  });

  it('never restores a retired (version-restored) session', async () => {
    mockRetired.mockResolvedValue(true);
    ds({ 'http://a': { getForgotten: { error: 0, url: 'http://a/x' } } });
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'retired' });
    expect(mockApplySave).not.toHaveBeenCalled();
    expect(mockClosed).toHaveBeenCalledWith(FILE);
  });

  it('skips an unreachable box and still uses the other', async () => {
    ds({
      'http://a': { info: new Error('ECONNREFUSED') },
      'http://b': { getForgotten: { error: 0, url: 'http://b/x' }, deleteForgotten: { error: 0 } },
    });
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: true, peer: 'http://b' });
  });

  it('a failed deleteForgotten does not undo a successful recovery', async () => {
    ds({ 'http://a': { getForgotten: { error: 0, url: 'http://a/x' }, deleteForgotten: new Error('boom') } });
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: true, peer: 'http://a' });
    expect(mockClosed).toHaveBeenCalledWith(FILE);
  });

  it('never throws: an unexpected error means "open normally"', async () => {
    mockGetKey.mockRejectedValue(new Error('redis down'));
    expect(await recoverForgottenCopy(FILE)).toEqual({ recovered: false, reason: 'error' });
  });
});
