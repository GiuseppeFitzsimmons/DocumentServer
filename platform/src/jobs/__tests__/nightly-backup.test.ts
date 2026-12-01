import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../config.js', () => ({ config: { REDIS_URL: 'redis://unused' } }));

const users = [
  { id: 'u1', email: 'one@example.com', display_name: 'One' },
  { id: 'u2', email: 'two@example.com', display_name: 'Two' },
];
const filesByUser: Record<string, { id: string; name: string; mime_type: string; s3_key: string }[]> = {
  u1: [{ id: 'f1', name: 'a.docx', mime_type: 'x', s3_key: 'k1' }],
  u2: [{ id: 'f2', name: 'b.docx', mime_type: 'x', s3_key: 'k2' }],
};
const lastFilesQuery: unknown[][] = [];
vi.mock('../../db/pool.js', () => ({
  pool: {
    query: vi.fn(async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM users')) return { rows: users };
      lastFilesQuery.push(params);
      return { rows: filesByUser[params[0] as string] ?? [] };
    }),
  },
}));
vi.mock('../../storage/s3.js', () => ({
  download: vi.fn(async () => (async function* () { yield Buffer.from('content'); })()),
}));
const sent: string[] = [];
const sendEmail = vi.fn(async (p: { to: string }) => { sent.push(p.to); });
vi.mock('../../email.js', () => ({ sendEmail: (p: { to: string }) => sendEmail(p) }));

import { run, backupDay } from '../nightly-backup.js';

/** Minimal Redis with SET NX semantics, shared between "boxes". */
function fakeRedis(store = new Map<string, string>()) {
  return {
    store,
    set: vi.fn(async (k: string, v: string, _ex: string, _ttl: number, nx: string) => {
      if (nx === 'NX' && store.has(k)) return null;
      store.set(k, v);
      return 'OK';
    }),
    get: vi.fn(async (k: string) => store.get(k) ?? null),
  } as any;
}

const NIGHT = new Date('2026-12-02T00:05:00Z');

beforeEach(() => {
  sent.length = 0;
  lastFilesQuery.length = 0;
  sendEmail.mockClear();
  sendEmail.mockImplementation(async (p: { to: string }) => { sent.push(p.to); });
});

describe('nightly backup', () => {
  it('covers the UTC day that just ended', () => {
    expect(backupDay(NIGHT)).toBe('2026-12-01');
    expect(backupDay(new Date('2026-01-01T00:05:00Z'))).toBe('2025-12-31');
  });

  it('queries exactly yesterday, midnight to midnight UTC', async () => {
    await run(NIGHT, fakeRedis());
    expect(lastFilesQuery[0][1]).toEqual(new Date('2026-12-01T00:00:00Z'));
    expect(lastFilesQuery[0][2]).toEqual(new Date('2026-12-02T00:00:00Z'));
  });

  it('four boxes running the same night send each user ONE email', async () => {
    const shared = new Map<string, string>();
    await Promise.all([1, 2, 3, 4].map(() => run(NIGHT, fakeRedis(shared))));
    expect(sent.sort()).toEqual(['one@example.com', 'two@example.com']);
  });

  it('a second run the same night sends nothing', async () => {
    const shared = new Map<string, string>();
    await run(NIGHT, fakeRedis(shared));
    await run(NIGHT, fakeRedis(shared));
    expect(sent).toHaveLength(2);
  });

  it('the next night sends again', async () => {
    const shared = new Map<string, string>();
    await run(NIGHT, fakeRedis(shared));
    await run(new Date('2026-12-03T00:05:00Z'), fakeRedis(shared));
    expect(sent).toHaveLength(4);
  });

  it('a user already sent tonight is not re-sent if another run gets past the night claim', async () => {
    const shared = new Map<string, string>([['nightly_backup:user:2026-12-01:u1', 'other-box']]);
    await run(NIGHT, fakeRedis(shared));
    expect(sent).toEqual(['two@example.com']);
  });

  it('one user failing does not stop the others', async () => {
    sendEmail.mockImplementationOnce(async () => { throw new Error('smtp down'); });
    await run(NIGHT, fakeRedis());
    expect(sent).toEqual(['two@example.com']);
  });
});
