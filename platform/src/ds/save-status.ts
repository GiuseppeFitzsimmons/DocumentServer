/**
 * Recent save rejections/warnings per file, which the editor page reads to tell the
 * user "over quota" or "document too large" (GET /api/ds/callback/save-status).
 *
 * Kept in Redis, not in process memory: DocumentServer's save callback and the
 * browser's poll are separate requests that the proxy can send to different portals.
 * Messaging is best effort. A Redis failure is logged and never fails a save.
 */
import Redis from 'ioredis';
import { config } from '../config.js';

export interface SaveStatus {
  reason: 'size_limit_exceeded' | 'quota_exceeded' | 'size_warning';
  size: number;
  limit: number;
}

const PREFIX = 'save_status:';
/** The editor polls right after a failed save; older entries are stale. */
export const SAVE_STATUS_TTL_SECONDS = 60;

let redis: Redis | null = null;
function getRedis(): Redis {
  if (!redis) {
    redis = new Redis(config.REDIS_URL);
    redis.on('error', () => {});
  }
  return redis;
}

export async function setSaveStatus(fileId: string, status: SaveStatus): Promise<void> {
  try {
    await getRedis().set(`${PREFIX}${fileId}`, JSON.stringify(status), 'EX', SAVE_STATUS_TTL_SECONDS);
  } catch (err) {
    console.error('[save-status] could not record status:', String(err));
  }
}

export async function clearSaveStatus(fileId: string): Promise<void> {
  try {
    await getRedis().del(`${PREFIX}${fileId}`);
  } catch (err) {
    console.error('[save-status] could not clear status:', String(err));
  }
}

export async function getSaveStatus(fileId: string): Promise<SaveStatus | null> {
  try {
    const raw = await getRedis().get(`${PREFIX}${fileId}`);
    return raw ? (JSON.parse(raw) as SaveStatus) : null;
  } catch (err) {
    console.error('[save-status] could not read status:', String(err));
    return null;
  }
}
