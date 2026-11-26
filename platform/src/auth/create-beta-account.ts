/**
 * Creates a beta account from a signup, the same way `npm run beta:approve` does:
 * a user row with a temporary password (the user sets a permanent one on first
 * login), the signup marked approved, the referral bonus claimed, and a welcome
 * email with the temporary password.
 *
 * Accounts created here also get the permanent /alli storage bonus (ALLI_BONUS_BYTES).
 * Shared by the /alli sign-up route. The CLI in beta/approve.ts keeps its own copy.
 */
import { pool } from '../db/pool.js';
import { config } from '../config.js';
import { hashPassword } from './password.js';
import { generateTempPassword } from './temp-password.js';
import { sendEmail } from '../email.js';
import { ALLI_BONUS_BYTES, planBaseBytes } from '../membership/plans.js';

export type CreateBetaAccountResult =
  | { status: 'created'; userId: string; emailSent: boolean }
  | { status: 'exists' };

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function createBetaAccount(params: {
  email: string;
  displayName: string;
}): Promise<CreateBetaAccountResult> {
  const email = params.email.trim().toLowerCase();
  const displayName = params.displayName.trim();

  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);

  const client = await pool.connect();
  let userId: string;
  try {
    await client.query('BEGIN');

    // ON CONFLICT keeps this safe against a double submit or a race with the CLI.
    const { rows } = await client.query(
      `INSERT INTO users (email, password_hash, display_name, email_verified, is_temp_password,
                          alli_bonus_bytes, storage_limit_bytes)
       VALUES ($1, $2, $3, true, true, $4::bigint, $5::bigint + $4::bigint)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [email, passwordHash, displayName, ALLI_BONUS_BYTES, planBaseBytes('free')]
    );
    if (rows.length === 0) {
      await client.query('ROLLBACK');
      return { status: 'exists' };
    }
    userId = rows[0].id;

    // Keep the signup list consistent with the CLI flow: record the signup as approved.
    await client.query(
      `INSERT INTO beta_signups (email, display_name, reason, status, reviewed_at)
       VALUES ($1, $2, 'Signed up via /alli', 'approved', NOW())
       ON CONFLICT (email) DO UPDATE SET status = 'approved', reviewed_at = NOW()`,
      [email, displayName]
    );

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Referral bonus: same hook the CLI calls when an account is verified. Non-fatal.
  try {
    const { claimReferralOnVerification } = await import('../referrals/service.js');
    await claimReferralOnVerification(userId, email);
  } catch (err) {
    console.error('[alli] Referral claim failed (non-fatal):', (err as Error).message);
  }

  const loginUrl = `${config.PUBLIC_BASE_URL.replace(/\/$/, '')}/login`;
  const safeName = escapeHtml(displayName);
  let emailSent = true;
  try {
    await sendEmail({
      to: email,
      subject: 'EuroBureau — Your beta access is ready',
      text: [
        `Hi ${displayName},`,
        ``,
        `Your EuroBureau beta account has been created! Here are your login details:`,
        ``,
        `  Email:    ${email}`,
        `  Password: ${tempPassword}`,
        ``,
        `Sign in at ${loginUrl}`,
        `You'll be asked to set a permanent password on your first login.`,
        ``,
        `Welcome aboard,`,
        `The EuroBureau team`,
      ].join('\n'),
      html: [
        `<p>Hi ${safeName},</p>`,
        `<p>Your EuroBureau beta account has been created! Here are your login details:</p>`,
        `<p><strong>Email:</strong> ${escapeHtml(email)}<br><strong>Password:</strong> ${tempPassword}</p>`,
        `<p><a href="${loginUrl}">Sign in here</a> — you'll be asked to set a permanent password on your first login.</p>`,
        `<p>Welcome aboard,<br>The EuroBureau team</p>`,
      ].join('\n'),
    });
  } catch (err) {
    emailSent = false;
    console.error('[alli] Welcome email failed:', (err as Error).message);
  }

  return { status: 'created', userId, emailSent };
}
