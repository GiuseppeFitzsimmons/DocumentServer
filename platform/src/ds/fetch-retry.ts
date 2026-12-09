// Download a file DocumentServer offers to the portal during a save (the saved document and
// its change history), with a timeout per attempt and a retry on transient failures.
//
// Why: the plain fetch() had no timeout. On prod a connection to the proxy sometimes got
// lost in the provider network (pcap 2026-12-02), so a save download could hang until DS
// gave up on the whole callback after 10 minutes. Each attempt is now bounded, and a lost
// connection, a reset or a 5xx gets a fresh connection.
//
// The whole body is read inside the attempt, so a stall in the middle of the body is
// caught too, not only a stall before the headers.

export interface FetchRetryOptions {
  /** Per-attempt limit, covering connect, headers and the full body. */
  timeoutMs?: number;
  /** Total attempts, including the first. */
  attempts?: number;
  /** Delay before attempt n (1-based, from the second attempt) is backoffMs * (n - 1). */
  backoffMs?: number;
  /** Injected for tests. */
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class DownloadError extends Error {
  constructor(
    message: string,
    /** HTTP status of the last attempt, if it got that far. */
    readonly status?: number,
    /** True when retrying later may succeed (network failure, timeout, 5xx, 429). */
    readonly transient = true
  ) {
    super(message);
    this.name = 'DownloadError';
  }
}

const DEFAULTS = { timeoutMs: 30_000, attempts: 3, backoffMs: 2_000 };

function isTransientStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** Returns the full body. Throws DownloadError after the last failed attempt. */
export async function fetchBufferWithRetry(url: string, opts: FetchRetryOptions = {}): Promise<Buffer> {
  const timeoutMs = opts.timeoutMs ?? DEFAULTS.timeoutMs;
  const attempts = Math.max(1, opts.attempts ?? DEFAULTS.attempts);
  const backoffMs = opts.backoffMs ?? DEFAULTS.backoffMs;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let last: DownloadError | undefined;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (attempt > 1) await sleep(backoffMs * (attempt - 1));
    try {
      const res = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) {
        // Drain so the connection is released.
        await res.arrayBuffer().catch(() => undefined);
        last = new DownloadError(`HTTP ${res.status}`, res.status, isTransientStatus(res.status));
        if (!last.transient) throw last;
        console.warn('[fetch-retry] attempt failed', { attempt, attempts, status: res.status });
        continue;
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      if (err instanceof DownloadError && !err.transient) throw err;
      const e = err as Error & { cause?: { code?: string } };
      const reason = e.name === 'TimeoutError' ? `timeout after ${timeoutMs} ms` : e.cause?.code || e.message;
      last = new DownloadError(reason);
      console.warn('[fetch-retry] attempt failed', { attempt, attempts, reason });
    }
  }
  throw last ?? new DownloadError('download failed');
}
