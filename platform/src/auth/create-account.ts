/**
 * Creates a self-serve account from the public /register form: a user row with a
 * temporary password (the user sets a permanent one on first login), the referral bonus
 * claimed if they came from an invite, and a welcome email with the temporary password.
 *
 * Same flow as createBetaAccount (used by /alli), minus the /alli storage bonus and the
 * beta_signups bookkeeping. Kept separate so /alli stays untouched.
 */
import { pool } from '../db/pool.js';
import { config } from '../config.js';
import { hashPassword } from './password.js';
import { generateTempPassword } from './temp-password.js';
import { sendEmail } from '../email.js';
import { planBaseBytes } from '../membership/plans.js';

export type CreateAccountResult =
  | { status: 'created'; userId: string; emailSent: boolean }
  | { status: 'exists' };

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export async function createAccount(params: { email: string; displayName: string }): Promise<CreateAccountResult> {
  const email = params.email.trim().toLowerCase();
  const displayName = params.displayName.trim();

  const tempPassword = generateTempPassword();
  const passwordHash = await hashPassword(tempPassword);

  // ON CONFLICT keeps this safe against a double submit.
  const { rows } = await pool.query(
    `INSERT INTO users (email, password_hash, display_name, email_verified, is_temp_password, storage_limit_bytes)
     VALUES ($1, $2, $3, true, true, $4::bigint)
     ON CONFLICT (email) DO NOTHING
     RETURNING id`,
    [email, passwordHash, displayName, planBaseBytes('free')]
  );
  if (rows.length === 0) return { status: 'exists' };
  const userId: string = rows[0].id;

  // Referral bonus for the inviter and the invitee, if this address was invited. Non-fatal.
  try {
    const { claimReferralOnVerification } = await import('../referrals/service.js');
    await claimReferralOnVerification(userId, email);
  } catch (err) {
    console.error('[register] Referral claim failed (non-fatal):', (err as Error).message);
  }

  const loginUrl = `${config.PUBLIC_BASE_URL.replace(/\/$/, '')}/login`;
  const safeName = escapeHtml(displayName);
  let emailSent = true;
  try {
    await sendEmail({
      to: email,
      subject: 'EuroBureau — Your account is ready',
      text: [
        `Hi ${displayName},`,
        ``,
        `Your EuroBureau account has been created! Here are your login details:`,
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
        `<p>Your EuroBureau account has been created! Here are your login details:</p>`,
        `<p><strong>Email:</strong> ${escapeHtml(email)}<br><strong>Password:</strong> ${tempPassword}</p>`,
        `<p><a href="${loginUrl}">Sign in here</a>. You'll be asked to set a permanent password on your first login.</p>`,
        `<p>Welcome aboard,<br>The EuroBureau team</p>`,
      ].join('\n'),
    });
  } catch (err) {
    emailSent = false;
    console.error('[register] Welcome email failed:', (err as Error).message);
  }

  return { status: 'created', userId, emailSent };
}
