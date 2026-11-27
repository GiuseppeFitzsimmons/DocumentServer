/**
 * Save Events - "this file has been persisted" notifications, shared across portals.
 *
 * Export and version restore force-save a document and then wait until the save has
 * landed. DocumentServer sends its save callback to the PUBLIC URL, which the proxy
 * round-robins over every app box, so the portal that receives the callback is often
 * not the one that is waiting. Notifications therefore go through Redis pub/sub; a
 * waiter in any portal process hears a save handled by any other.
 *
 * Usage:
 *   - callback.ts calls notifySaveComplete(fileId) after the save is stored
 *   - export and restore call waitForSave(fileId) before issuing the forcesave
 *   - index.ts calls startSaveEvents() at boot so the subscription is already up
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import Redis from 'ioredis';
import { config } from '../config.js';

const CHANNEL = 'eo:save-complete';
/** Identifies this process so it does not handle its own published message twice. */
const SOURCE = randomUUID();

const emitter = new EventEmitter();
emitter.setMaxListeners(200);

let subscriber: Redis | null = null;
let publisher: Redis | null = null;

/** Opens the Redis subscription (idempotent). Safe to call at boot and lazily. */
export function startSaveEvents(): void {
  if (subscriber) return;
  const sub = new Redis(config.REDIS_URL);
  subscriber = sub;
  sub.on('error', (err) => console.error('[save-events] subscriber error:', err.message));
  sub.on('message', (_channel, message) => {
    try {
      const { fileId, source } = JSON.parse(message) as { fileId?: string; source?: string };
      if (fileId && source !== SOURCE) emitter.emit(`saved:${fileId}`);
    } catch {
      /* ignore malformed messages */
    }
  });
  // ioredis re-subscribes by itself after a reconnect.
  sub.subscribe(CHANNEL).catch((err) => console.error('[save-events] subscribe failed:', err.message));
}

/**
 * Notify that a file has been successfully saved to S3.
 * Called by the DS callback handler after upload completes. Waiters in this process
 * are woken directly; waiters in other portals through Redis.
 */
export function notifySaveComplete(fileId: string): void {
  console.log(`[save-events] Emitting save complete for file=${fileId}`);
  emitter.emit(`saved:${fileId}`);

  try {
    publisher ??= new Redis(config.REDIS_URL);
    publisher.on('error', () => {});
    publisher.publish(CHANNEL, JSON.stringify({ fileId, source: SOURCE })).catch((err) =>
      console.error('[save-events] publish failed:', err.message)
    );
  } catch (err) {
    console.error('[save-events] publish failed:', err);
  }
}

/**
 * Wait for a file save to complete.
 * Resolves true when the save event fires, false on timeout.
 */
export function waitForSave(fileId: string, timeoutMs: number = 10000): Promise<boolean> {
  startSaveEvents();
  return new Promise((resolve) => {
    const event = `saved:${fileId}`;

    const onSaved = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      // Remove only this waiter: another export or restore may be waiting on the same file.
      emitter.removeListener(event, onSaved);
      resolve(false);
    }, timeoutMs);

    emitter.once(event, onSaved);
  });
}
