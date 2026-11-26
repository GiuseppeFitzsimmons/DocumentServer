/**
 * Signed client for DocumentServer's CommandService (forcesave, drop, info, ...).
 * https://api.onlyoffice.com/docs/docs-api/additional-api/command-service/
 *
 * Targets this box's DocumentServer. With several active app boxes, calls about a
 * document must reach the box that holds it (see .kiro/steering/n-slot-routing.md).
 */
import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export const DS_COMMAND_URL = config.DS_INTERNAL_URL
  ? `${config.DS_INTERNAL_URL}/coauthoring/CommandService.ashx`
  : 'http://documentserver:8000/coauthoring/CommandService.ashx';

/** Sends a CommandService request. Returns the parsed JSON, or { error: -1, raw } if unparseable. */
export async function dsCommand(payload: Record<string, unknown>, logTag = 'ds-command'): Promise<any> {
  const token = jwt.sign(payload, config.DS_JWT_SECRET, { expiresIn: '1m' });
  console.log(`[${logTag}] DS command:`, JSON.stringify(payload));
  const response = await fetch(DS_COMMAND_URL, {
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
