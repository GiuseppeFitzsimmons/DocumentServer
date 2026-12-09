/**
 * Per-user live events (Server-Sent Events), shared across portal boxes.
 *
 * A browser opens GET /api/events and keeps it open. Any portal process can call
 * publishUserEvent(); the message goes through Redis pub/sub so the box that holds
 * the user's stream delivers it, whichever box handled the triggering request.
 */

import { Router, type Response } from 'express';
import Redis from 'ioredis';
import { config } from '../config.js';
import { requireAuth } from '../auth/middleware.js';

const CHANNEL = 'eo:user-events';
const HEARTBEAT_MS = 25_000;

export interface UserEvent {
  type: string;
  [key: string]: unknown;
}

const streams = new Map<string, Set<Response>>();

let subscriber: Redis | null = null;
let publisher: Redis | null = null;

function deliver(userId: string, event: UserEvent): void {
  const set = streams.get(userId);
  if (!set) return;
  const data = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of set) res.write(data);
}

/** Opens the Redis subscription (idempotent). Called at boot. */
export function startUserEvents(): void {
  if (subscriber) return;
  const sub = new Redis(config.REDIS_URL);
  subscriber = sub;
  sub.on('error', (err) => console.error('[user-events] subscriber error:', err.message));
  sub.on('message', (_channel, message) => {
    try {
      const { userId, event } = JSON.parse(message) as { userId?: string; event?: UserEvent };
      if (userId && event) deliver(userId, event);
    } catch {
      /* ignore malformed messages */
    }
  });
  sub.subscribe(CHANNEL).catch((err) => console.error('[user-events] subscribe failed:', err.message));
}

/** Best-effort: never throws, so a Redis problem cannot break the action that triggered it. */
export function publishUserEvent(userId: string, event: UserEvent): void {
  try {
    if (!publisher) {
      publisher = new Redis(config.REDIS_URL);
      publisher.on('error', () => {});
    }
    publisher.publish(CHANNEL, JSON.stringify({ userId, event })).catch((err) =>
      console.error('[user-events] publish failed:', err.message)
    );
  } catch (err) {
    console.error('[user-events] publish failed:', err);
  }
}

export const eventsRouter = Router();

eventsRouter.get('/', requireAuth, (req, res) => {
  const userId = req.session.userId!;

  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  let set = streams.get(userId);
  if (!set) streams.set(userId, (set = new Set()));
  set.add(res);

  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
  req.on('close', () => {
    clearInterval(heartbeat);
    set!.delete(res);
    if (set!.size === 0) streams.delete(userId);
  });
});
