/**
 * Nightly backup job
 *
 * Sends an email to each user who has nightly_backup enabled,
 * containing all their files modified yesterday (UTC) as attachments.
 *
 * Designed to be run via: node dist/jobs/nightly-backup.js
 *
 * Runs from cron on EVERY app box (they are interchangeable slots), so the job claims the night
 * in Redis first and only the first box to claim it sends. Each user is also claimed separately,
 * so a box that crashes halfway through cannot have the rest re-sent by another, and a rerun
 * the same night (by hand, or a second cron) sends nothing twice.
 */

import 'dotenv/config';
import { hostname } from 'os';
import Redis from 'ioredis';
import { config } from '../config.js';
import { pool } from '../db/pool.js';
import { sendEmail } from '../email.js';
import * as storage from '../storage/s3.js';

/** Long enough to outlive the night it covers; short enough that the keys clean themselves up. */
const CLAIM_TTL_SECONDS = 3 * 24 * 60 * 60;

/** The UTC day whose edits a run covers, as YYYY-MM-DD. */
export function backupDay(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1)).toISOString().slice(0, 10);
}

/** SET NX: true for exactly one caller per key until it expires. */
async function claim(redis: Redis, key: string, owner: string): Promise<boolean> {
  return (await redis.set(key, owner, 'EX', CLAIM_TTL_SECONDS, 'NX')) === 'OK';
}

export async function run(now: Date = new Date(), redis: Redis = new Redis(config.REDIS_URL)): Promise<void> {
  console.log('[nightly-backup] Starting...');
  const day = backupDay(now);
  const owner = `${hostname()}:${process.pid}`;

  if (!(await claim(redis, `nightly_backup:run:${day}`, owner))) {
    const holder = await redis.get(`nightly_backup:run:${day}`);
    console.log(`[nightly-backup] ${day} already claimed by ${holder}. Nothing to do.`);
    return;
  }
  console.log(`[nightly-backup] ${day} claimed by ${owner}.`);

  // Get all users with nightly backup enabled
  const usersResult = await pool.query(
    'SELECT id, email, display_name FROM users WHERE nightly_backup = true'
  );

  if (usersResult.rows.length === 0) {
    console.log('[nightly-backup] No users opted in. Done.');
    return;
  }

  // Yesterday (UTC): the job runs just after midnight, so this is the day that just ended.
  const yesterday = new Date(`${day}T00:00:00.000Z`);
  const today = new Date(yesterday.getTime() + 24 * 60 * 60 * 1000);

  for (const user of usersResult.rows) {
    try {
      // Find files modified yesterday (between yesterday midnight and today midnight)
      const filesResult = await pool.query(
        'SELECT id, name, mime_type, s3_key FROM files WHERE user_id = $1 AND updated_at >= $2 AND updated_at < $3',
        [user.id, yesterday, today]
      );

      if (filesResult.rows.length === 0) {
        console.log(`[nightly-backup] ${user.email}: no modified files, skipping.`);
        continue;
      }

      // One email per user per night, whichever box or run gets here first.
      if (!(await claim(redis, `nightly_backup:user:${day}:${user.id}`, owner))) {
        console.log(`[nightly-backup] ${user.email}: already sent for ${day}, skipping.`);
        continue;
      }

      // Download each file and build attachments
      const attachments: { filename: string; content: Buffer; contentType: string }[] = [];

      for (const file of filesResult.rows) {
        try {
          const stream = await storage.download(file.s3_key);
          const chunks: Buffer[] = [];
          for await (const chunk of stream) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          }
          attachments.push({
            filename: file.name,
            content: Buffer.concat(chunks),
            contentType: file.mime_type,
          });
        } catch (err) {
          console.error(`[nightly-backup] Failed to read file ${file.id}:`, err);
        }
      }

      if (attachments.length === 0) {
        console.log(`[nightly-backup] ${user.email}: all file reads failed, skipping.`);
        continue;
      }

      const dateStr = yesterday.toLocaleDateString('en-GB', {
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
      });

      await sendEmail({
        to: user.email,
        subject: `Euro Bureau - Nightly backup (${dateStr})`,
        text: [
          `Hi ${user.display_name},`,
          ``,
          `Here are your ${attachments.length} file(s) modified today, attached at their latest version.`,
          ``,
          `Best regards,`,
          `Euro Bureau`,
        ].join('\n'),
        html: [
          `<p>Hi ${user.display_name},</p>`,
          `<p>Here are your <strong>${attachments.length}</strong> file(s) modified today, attached at their latest version.</p>`,
          `<p>Best regards,<br>Euro Bureau</p>`,
        ].join('\n'),
        attachments,
      });

      console.log(`[nightly-backup] ${user.email}: sent ${attachments.length} file(s).`);
    } catch (err) {
      console.error(`[nightly-backup] Error processing user ${user.email}:`, err);
    }
  }

  console.log('[nightly-backup] Done.');
}

// Run when executed directly (cron), not when imported by tests.
if (process.argv[1] && /nightly-backup\.(js|ts)$/.test(process.argv[1])) {
  run()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[nightly-backup] Fatal error:', err);
      process.exit(1);
    });
}
