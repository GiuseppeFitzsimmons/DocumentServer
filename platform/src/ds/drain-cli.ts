/**
 * Command line entry for the deploy helper, run inside the portal container:
 *   node dist/ds/drain-cli.js drain [closeTimeoutSeconds]
 *
 * A CLI (not an HTTP route) so nothing that can drop users is reachable from the
 * network. Prints one JSON line; exit code 0 means success.
 */
import { drainBox } from './drain.js';
import { pool } from '../db/pool.js';

async function main(): Promise<number> {
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case 'drain': {
      const result = await drainBox({
        closeTimeoutMs: arg ? Number(arg) * 1000 : undefined,
        log: (m) => console.error(m),
      });
      console.log(JSON.stringify(result));
      return result.ok ? 0 : 1;
    }
    default:
      console.error('usage: drain-cli (drain [closeTimeoutSeconds])');
      return 2;
  }
}

main()
  .then((code) => pool.end().catch(() => {}).finally(() => process.exit(code)))
  .catch((err) => {
    console.error(JSON.stringify({ ok: false, error: String(err) }));
    process.exit(1);
  });
