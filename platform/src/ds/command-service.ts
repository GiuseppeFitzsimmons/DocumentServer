/**
 * Signed client for DocumentServer's CommandService (forcesave, drop, info, ...).
 * https://api.onlyoffice.com/docs/docs-api/additional-api/command-service/
 *
 * With several active app boxes a document lives on exactly one DocumentServer, so
 * there are three ways to call it:
 *   dsCommand            one specific DocumentServer (default: this box's)
 *   dsCommandAll         every box, one result per box
 *   dsCommandForDocument every box, and the answer of the box that holds the document
 * Design: .kiro/steering/n-slot-routing.md
 */
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { dsPeerUrls } from './peers.js';

export const DS_COMMAND_URL = config.DS_INTERNAL_URL
  ? `${config.DS_INTERNAL_URL}/coauthoring/CommandService.ashx`
  : 'http://documentserver:8000/coauthoring/CommandService.ashx';

/** Sends a CommandService request. Returns the parsed JSON, or { error: -1, raw } if unparseable. */
export async function dsCommand(
  payload: Record<string, unknown>,
  logTag = 'ds-command',
  /** Base URL of a specific DocumentServer. Defaults to this box's. */
  baseUrl?: string
): Promise<any> {
  const token = jwt.sign(payload, config.DS_JWT_SECRET, { expiresIn: '1m' });
  console.log(`[${logTag}] DS command:`, JSON.stringify(payload));
  const url = baseUrl ? `${baseUrl.replace(/\/+$/, '')}/coauthoring/CommandService.ashx` : DS_COMMAND_URL;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ ...payload, token }),
  });
  const text = await response.text();
  console.log(`[${logTag}] DS raw response (${response.status}):`, text);
  try {
    return JSON.parse(text);
  } catch {
    return { error: -1, raw: text };
  }
}

export interface PeerResult {
  peer: string;
  /** DS's parsed answer. Absent when the box could not be reached. */
  result?: any;
  /** Why the box could not be reached. */
  error?: string;
}

/** Sends the command to every box at once. Never throws; unreachable boxes carry `error`. */
export async function dsCommandAll(
  payload: Record<string, unknown>,
  logTag = 'ds-command'
): Promise<PeerResult[]> {
  return Promise.all(
    dsPeerUrls().map(async (peer): Promise<PeerResult> => {
      try {
        return { peer, result: await dsCommand(payload, logTag, peer) };
      } catch (err) {
        console.warn(`[${logTag}] DocumentServer unreachable`, { peer, err: String(err) });
        return { peer, error: String(err) };
      }
    })
  );
}

/**
 * The box that holds the document: the first one whose answer is not "unknown key" (1).
 * An unparseable answer (-1) does not count as holding it.
 */
export function holderOf(results: PeerResult[]): PeerResult | undefined {
  return results.find((r) => r.result && typeof r.result.error === 'number' && r.result.error >= 0 && r.result.error !== 1);
}

/**
 * Sends a document-bound command (forcesave, info, ...) to every box and returns the
 * answer of the box that holds the document, with `peer` added. If no box holds it the
 * answer is `{ error: 1 }`, the same as a single box that does not know the key.
 * Throws only when no box could be reached at all.
 */
export async function dsCommandForDocument(
  payload: Record<string, unknown>,
  logTag = 'ds-command'
): Promise<any> {
  const results = await dsCommandAll(payload, logTag);
  const holder = holderOf(results);
  if (holder) return { ...holder.result, peer: holder.peer };

  if (!results.some((r) => r.result)) {
    throw new Error(`no DocumentServer reachable (${results.map((r) => `${r.peer}: ${r.error}`).join('; ')})`);
  }
  const unreachable = results.filter((r) => !r.result);
  if (unreachable.length) {
    // The document may be on a box we could not ask.
    console.warn(`[${logTag}] document not found, but some boxes were unreachable`, {
      unreachable: unreachable.map((r) => r.peer),
    });
  }
  return { error: 1 };
}
