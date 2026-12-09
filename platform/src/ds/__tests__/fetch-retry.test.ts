import { describe, it, expect, vi } from 'vitest';
import { fetchBufferWithRetry, DownloadError } from '../fetch-retry.js';

const noSleep = () => Promise.resolve();

function okResponse(body: string): Response {
  return new Response(body, { status: 200 });
}

describe('fetchBufferWithRetry', () => {
  it('returns the body on the first try', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okResponse('doc'));
    const buf = await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep: noSleep });
    expect(buf.toString()).toBe('doc');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries a network error and succeeds', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const fetchImpl = vi.fn().mockRejectedValueOnce(reset).mockResolvedValue(okResponse('doc'));
    const buf = await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep: noSleep });
    expect(buf.toString()).toBe('doc');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries a timeout and succeeds', async () => {
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    const fetchImpl = vi.fn().mockRejectedValueOnce(timeout).mockResolvedValue(okResponse('doc'));
    const buf = await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep: noSleep });
    expect(buf.toString()).toBe('doc');
  });

  it('retries a 5xx and succeeds', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response('busy', { status: 503 }))
      .mockResolvedValue(okResponse('doc'));
    const buf = await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep: noSleep });
    expect(buf.toString()).toBe('doc');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry a 4xx and reports it as not transient', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response('gone', { status: 404 }));
    const err = await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep: noSleep }).catch((e) => e);
    expect(err).toBeInstanceOf(DownloadError);
    expect(err.status).toBe(404);
    expect(err.transient).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives up after the configured attempts with a transient error', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const fetchImpl = vi.fn().mockRejectedValue(reset);
    const err = await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep: noSleep, attempts: 3 }).catch((e) => e);
    expect(err).toBeInstanceOf(DownloadError);
    expect(err.transient).toBe(true);
    expect(err.message).toBe('ECONNRESET');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('waits between attempts with a growing delay', async () => {
    const reset = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    const fetchImpl = vi.fn().mockRejectedValue(reset);
    const sleep = vi.fn().mockResolvedValue(undefined);
    await fetchBufferWithRetry('http://x/doc', { fetchImpl, sleep, attempts: 3, backoffMs: 100 }).catch(() => undefined);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]);
  });

  it('passes an abort signal so a stalled attempt is cut off', async () => {
    const fetchImpl = vi.fn((_url: string, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
      })
    );
    const err = await fetchBufferWithRetry('http://x/doc', {
      fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep, attempts: 2, timeoutMs: 20,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(DownloadError);
    expect(err.message).toBe('timeout after 20 ms');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
