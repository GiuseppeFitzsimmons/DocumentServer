import { config } from '../config.js';

/**
 * Base URLs of every app box's DocumentServer.
 *
 * A document's live session and any leftover "forgotten" copy exist on ONE box only,
 * and the portal does not know which, so document-bound commands are sent to every
 * box and the one that holds the document answers (see command-service.ts).
 *
 * DS_PEER_URLS is a comma separated list written into each box's deploy `.env`.
 * Empty means just this box's DocumentServer.
 */
export function dsPeerUrls(): string[] {
  const listed = config.DS_PEER_URLS.split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (listed.length) return listed;
  return [(config.DS_INTERNAL_URL || 'http://documentserver:8000').replace(/\/+$/, '')];
}
