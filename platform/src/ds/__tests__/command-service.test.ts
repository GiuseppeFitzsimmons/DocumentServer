import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../config.js', () => ({
  config: {
    DS_JWT_SECRET: 'test-secret',
    DS_INTERNAL_URL: 'http://self:8000',
    DS_PEER_URLS: 'http://a,http://b,http://c',
  },
}));
vi.mock('jsonwebtoken', () => ({ default: { sign: vi.fn(() => 'tok') } }));

import { dsCommand, dsCommandAll, dsCommandForDocument, holderOf } from '../command-service.js';

/** answers: peer base URL -> JSON body, or an Error to simulate an unreachable box. */
function peers(answers: Record<string, unknown>) {
  const fetchMock = vi.fn(async (url: string) => {
    const base = String(url).replace('/coauthoring/CommandService.ashx', '');
    const a = answers[base];
    if (a instanceof Error) throw a;
    return new Response(typeof a === 'string' ? a : JSON.stringify(a ?? { error: 1 }), { status: 200 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

beforeEach(() => vi.restoreAllMocks());

describe('dsCommand', () => {
  it('targets the given base URL, and this box by default', async () => {
    const f = peers({ 'http://x': { error: 0 }, 'http://self:8000': { error: 0 } });
    await dsCommand({ c: 'info', key: 'k' }, 't', 'http://x/');
    await dsCommand({ c: 'info', key: 'k' });
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      'http://x/coauthoring/CommandService.ashx',
      'http://self:8000/coauthoring/CommandService.ashx',
    ]);
  });
});

describe('holderOf', () => {
  it('skips "unknown key" and unreachable boxes', () => {
    expect(holderOf([{ peer: 'a', result: { error: 1 } }, { peer: 'b', error: 'x' }, { peer: 'c', result: { error: 0 } }])?.peer).toBe('c');
  });
  it('counts "open, nothing to save" (4) as holding the document', () => {
    expect(holderOf([{ peer: 'a', result: { error: 1 } }, { peer: 'b', result: { error: 4 } }])?.peer).toBe('b');
  });
  it('does not count an unparseable answer (-1)', () => {
    expect(holderOf([{ peer: 'a', result: { error: -1, raw: '<html>' } }])).toBeUndefined();
  });
});

describe('dsCommandAll', () => {
  it('asks every box and reports unreachable ones without throwing', async () => {
    peers({ 'http://a': { error: 1 }, 'http://b': new Error('ECONNREFUSED'), 'http://c': { error: 0 } });
    const r = await dsCommandAll({ c: 'drop', key: 'k' });
    expect(r.map((x) => x.peer)).toEqual(['http://a', 'http://b', 'http://c']);
    expect(r[1].error).toContain('ECONNREFUSED');
    expect(r[2].result.error).toBe(0);
  });
});

describe('dsCommandForDocument', () => {
  it("returns the holding box's answer and names the box", async () => {
    peers({ 'http://a': { error: 1 }, 'http://b': { error: 0 }, 'http://c': { error: 1 } });
    expect(await dsCommandForDocument({ c: 'forcesave', key: 'k' })).toEqual({ error: 0, peer: 'http://b' });
  });

  it('works when the document is on the first box, with the others unreachable', async () => {
    peers({ 'http://a': { error: 0 }, 'http://b': new Error('down'), 'http://c': new Error('down') });
    expect((await dsCommandForDocument({ c: 'forcesave', key: 'k' })).peer).toBe('http://a');
  });

  it('answers 1 (unknown key) when no box has it', async () => {
    peers({ 'http://a': { error: 1 }, 'http://b': { error: 1 }, 'http://c': { error: 1 } });
    expect(await dsCommandForDocument({ c: 'forcesave', key: 'k' })).toEqual({ error: 1 });
  });

  it('still answers 1 when the only box that might hold it is unreachable (and says so)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    peers({ 'http://a': { error: 1 }, 'http://b': new Error('down'), 'http://c': { error: 1 } });
    expect(await dsCommandForDocument({ c: 'forcesave', key: 'k' })).toEqual({ error: 1 });
    expect(warn).toHaveBeenCalled();
  });

  it('throws only when no box could be reached at all', async () => {
    peers({ 'http://a': new Error('x'), 'http://b': new Error('y'), 'http://c': new Error('z') });
    await expect(dsCommandForDocument({ c: 'forcesave', key: 'k' })).rejects.toThrow(/no DocumentServer reachable/);
  });
});
