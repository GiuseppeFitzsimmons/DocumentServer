import { describe, it, expect, vi, beforeEach } from 'vitest';

// Simulated DocumentServer + Redis + DB for the drain.
const ds = {
  sessions: new Map<string, { users: string[] }>(), // key -> open session on THIS box
  forcesaveCode: new Map<string, number>(),
  closingCallbackArrives: true, // false = the prod failure: callback stuck on a dead connection
};
const tracked = new Map<string, string>(); // fileId -> key
const updatedAt = new Map<string, number>();
const calls: string[] = [];

vi.mock('../../db/pool.js', () => ({
  pool: { query: vi.fn(async (_sql: string, [id]: [string]) => ({ rows: [{ updated_at: new Date(updatedAt.get(id) ?? 0) }] })) },
}));
vi.mock('../forcesave.js', () => ({
  waitForSaveConfirmation: vi.fn(async (id: string, before: Date) => (updatedAt.get(id) ?? 0) > before.getTime()),
}));
vi.mock('../active-documents.js', () => ({
  getActiveDocuments: vi.fn(async () => [...tracked].map(([fileId, documentKey]) => ({ fileId, documentKey }))),
  getActiveDocumentKey: vi.fn(async (id: string) => tracked.get(id) ?? null),
  markDocumentClosed: vi.fn(async (id: string) => { calls.push(`closed-by-drain:${id.slice(0, 4)}`); tracked.delete(id); }),
  markSessionMoved: vi.fn(async () => {}),
}));
vi.mock('../command-service.js', () => ({
  dsCommand: vi.fn(async (p: any) => {
    calls.push(`${p.c}:${String(p.key).slice(0, 4)}`);
    const s = ds.sessions.get(p.key);
    if (p.c === 'info') return s ? { error: 0, users: s.users } : { error: 1 };
    if (p.c === 'forcesave') {
      if (!s) return { error: 1 };
      const code = ds.forcesaveCode.get(p.key) ?? 4;
      if (code === 0) updatedAt.set(p.key.split('_')[0], Date.now() + 1000);
      return { error: code };
    }
    if (p.c === 'drop') {
      if (s) {
        ds.sessions.delete(p.key);
        if (ds.closingCallbackArrives) tracked.delete(p.key.split('_')[0]);
      }
      return { error: 0 };
    }
    return { error: 5 };
  }),
}));

import { drainBox } from '../drain.js';

const A = '5bd4ba62-26f5-4b66-b8d7-877993d1e147';
const B = '089a34b0-e433-4955-8ea0-dfdef355df41';
const fast = { pollMs: 5, closeTimeoutMs: 500, saveTimeoutMs: 200 };

beforeEach(() => {
  ds.sessions.clear(); ds.forcesaveCode.clear(); ds.closingCallbackArrives = true;
  tracked.clear(); updatedAt.clear(); calls.length = 0;
});

describe('drainBox', () => {
  it('prod 2026-12-01: closing callback never arrives, drain still closes the document', async () => {
    tracked.set(A, `${A}_1`);
    ds.sessions.set(`${A}_1`, { users: ['u1'] });
    ds.closingCallbackArrives = false;
    const r = await drainBox(fast);
    expect(r.ok).toBe(true);
    expect(r.closed).toBe(1);
    expect(tracked.has(A)).toBe(false);
    expect(calls).toContain('closed-by-drain:5bd4');
  });

  it('prod 2026-12-01: tracked document whose editor is on ANOTHER box is skipped, not waited on', async () => {
    tracked.set(B, `${B}_1`); // tracked, but no session on this box
    const r = await drainBox(fast);
    expect(r).toMatchObject({ ok: true, closed: 0, failed: [] });
    expect(calls.filter((c) => c.startsWith('drop'))).toEqual([]);
    expect(tracked.has(B)).toBe(true); // left for the box that holds it
  });

  it('unsaved edits are force-saved and confirmed BEFORE the drop', async () => {
    tracked.set(A, `${A}_1`);
    ds.sessions.set(`${A}_1`, { users: ['u1'] });
    ds.forcesaveCode.set(`${A}_1`, 0);
    updatedAt.set(A, 1);
    const r = await drainBox(fast);
    expect(r.ok).toBe(true);
    expect(calls.indexOf('forcesave:5bd4')).toBeLessThan(calls.indexOf('drop:5bd4'));
  });

  it('a force-save that never lands fails the drain and does NOT drop the editors', async () => {
    tracked.set(A, `${A}_1`);
    ds.sessions.set(`${A}_1`, { users: ['u1'] });
    ds.forcesaveCode.set(`${A}_1`, 0);
    const { waitForSaveConfirmation } = await import('../forcesave.js');
    (waitForSaveConfirmation as any).mockResolvedValueOnce(false);
    const r = await drainBox(fast);
    expect(r.ok).toBe(false);
    expect(r.failed[0].detail).toMatch(/not confirmed/);
    expect(calls.filter((c) => c.startsWith('drop'))).toEqual([]);
    expect(ds.sessions.has(`${A}_1`)).toBe(true);
  });

  it('a force-save error (e.g. 3) fails the drain and does not drop', async () => {
    tracked.set(A, `${A}_1`);
    ds.sessions.set(`${A}_1`, { users: ['u1'] });
    ds.forcesaveCode.set(`${A}_1`, 3);
    const r = await drainBox(fast);
    expect(r.ok).toBe(false);
    expect(calls.filter((c) => c.startsWith('drop'))).toEqual([]);
  });

  it('a session that will not close after the drop still fails the drain (no swap)', async () => {
    tracked.set(A, `${A}_1`);
    ds.sessions.set(`${A}_1`, { users: ['u1'] });
    const { dsCommand } = await import('../command-service.js');
    const real = (dsCommand as any).getMockImplementation();
    (dsCommand as any).mockImplementation(async (p: any) => (p.c === 'drop' ? { error: 0 } : real(p)));
    const r = await drainBox(fast);
    (dsCommand as any).mockImplementation(real);
    expect(r.ok).toBe(false);
    expect(r.failed[0].detail).toMatch(/still open/);
    expect(tracked.has(A)).toBe(true);
  });

  it('mixed: one here (stuck callback), one elsewhere, one already gone', async () => {
    tracked.set(A, `${A}_1`); ds.sessions.set(`${A}_1`, { users: ['u1'] });
    tracked.set(B, `${B}_1`);
    ds.closingCallbackArrives = false;
    const r = await drainBox(fast);
    expect(r).toMatchObject({ ok: true, closed: 1, failed: [] });
  });
});
