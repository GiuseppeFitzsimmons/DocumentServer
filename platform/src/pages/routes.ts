import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../db/pool.js';
import { config } from '../config.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { generateTempPassword } from '../auth/temp-password.js';
import { sendEmail } from '../email.js';
import { isDisposableEmail } from '../auth/disposable-email.js';
import { createAccount } from '../auth/create-account.js';
import rateLimit from 'express-rate-limit';

export const pageRouter = Router();

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});
const setPasswordSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters'),
  confirmPassword: z.string(),
}).refine(data => data.password === data.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword'],
});

pageRouter.get('/login', (req, res) => {
  if (req.session.userId) {
    res.redirect('/');
    return;
  }
  res.render('login', { title: 'Sign in', error: null });
});

pageRouter.post('/login', async (req, res) => {
  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    res.render('login', { title: 'Sign in', error: 'Invalid email or password.' });
    return;
  }

  const { password } = parsed.data;
  // Emails are stored lowercased (signup and beta-approve normalise them), but the
  // users.email column is case-sensitive TEXT. Normalise the login input too so
  // "Foo@Bar.com" matches the stored "foo@bar.com".
  const email = parsed.data.email.trim().toLowerCase();

  try {
    const result = await pool.query(
      'SELECT id, email, display_name, password_hash, is_temp_password FROM users WHERE email = $1',
      [email]
    );

    if (result.rows.length === 0) {
      res.render('login', { title: 'Sign in', error: 'Invalid email or password.' });
      return;
    }

    const user = result.rows[0];
    const valid = await verifyPassword(user.password_hash, password);

    if (!valid) {
      res.render('login', { title: 'Sign in', error: 'Invalid email or password.' });
      return;
    }

    req.session.userId = user.id;

    if (user.is_temp_password) {
      req.session.isTempPassword = true;
      res.redirect('/set-password');
    } else {
      res.redirect('/');
    }
  } catch (err) {
    console.error('Login error:', err);
    res.render('login', { title: 'Sign in', error: 'Something went wrong.' });
  }
});

pageRouter.get('/register', (req, res) => {
  if (req.session.userId) {
    res.redirect('/');
    return;
  }
  // When arriving from a referral link the email is prefilled + locked (the
  // reward is scoped to that address). The token is stashed in the session by
  // the /r/:token landing route below.
  const referralEmail = req.session.referralEmail || null;
  res.render('register', { title: 'Create your account', error: null, success: null, referralEmail });
});

// Referral invite landing: validate the token, remember the scoped email, and
// drop the visitor on the signup form with that email prefilled.
pageRouter.get('/r/:token', async (req, res) => {
  const { lookupInvite } = await import('../referrals/service.js');
  const invite = await lookupInvite(req.params.token);
  if (!invite) {
    res.render('register', {
      title: 'Create your account',
      error: 'This invite link is invalid or has already been used.',
      success: null,
      referralEmail: null,
    });
    return;
  }
  req.session.referralEmail = invite.invitedEmail;
  res.redirect('/register');
});

// Each signup sends an email, so keep it tight per client IP (same limit as /alli).
const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => {
    res.status(429).render('register', {
      title: 'Create your account',
      error: 'Too many attempts. Please try again later.',
      success: null,
      referralEmail: req.session.referralEmail || null,
    });
  },
});

pageRouter.post('/register', registerLimiter, async (req, res) => {
  if (req.session.userId) {
    res.redirect('/');
    return;
  }

  const schema = z.object({
    email: z.string().email(),
    displayName: z.string().trim().min(1).max(100),
    // Checkbox posts "yes" when ticked, absent otherwise. Must be accepted.
    agreeTerms: z.literal('yes'),
  });

  const referralEmail = req.session.referralEmail || null;
  const render = (error: string | null, success: string | null, keepReferral = true) =>
    res.render('register', { title: 'Create your account', error, success, referralEmail: keepReferral ? referralEmail : null });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    const agreeMissing = parsed.error.issues.some(i => i.path[0] === 'agreeTerms');
    render(agreeMissing
      ? 'You must agree to the Terms & Conditions to create an account.'
      : 'Please fill in a valid email and name.', null);
    return;
  }

  const { email, displayName } = parsed.data;
  // When arriving via a referral link the signup email is locked to the invited
  // address so the reward stays scoped. Ignore any tampered form value.
  const emailLower = (referralEmail || email).trim().toLowerCase();

  if (isDisposableEmail(emailLower)) {
    render('Disposable email addresses are not accepted.', null);
    return;
  }

  try {
    const existingUser = await pool.query('SELECT id FROM users WHERE email = $1', [emailLower]);
    if (existingUser.rows.length > 0) {
      render(null, 'An account with this email already exists. Try signing in.', false);
      return;
    }

    const result = await createAccount({ email: emailLower, displayName });
    if (result.status === 'exists') {
      render(null, 'An account with this email already exists. Try signing in.', false);
      return;
    }
    delete req.session.referralEmail;

    if (!result.emailSent) {
      render('Your account was created, but we could not send the email with your password. Please contact support.', null, false);
      return;
    }
    render(null, 'Account created! Check your email for your temporary password, then sign in.', false);
  } catch (err) {
    console.error('Signup error:', err);
    render('Something went wrong. Please try again.', null);
  }
});

pageRouter.get('/set-password', (req, res) => {
  if (!req.session.userId) {
    res.redirect('/login');
    return;
  }
  if (!req.session.isTempPassword) {
    res.redirect('/');
    return;
  }
  res.render('set-password', { title: 'Set your password', error: null });
});

pageRouter.post('/set-password', async (req, res) => {
  if (!req.session.userId) {
    res.redirect('/login');
    return;
  }
  if (!req.session.isTempPassword) {
    res.redirect('/');
    return;
  }

  const parsed = setPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    const msg = parsed.error.issues.map(i => i.message).join(', ');
    res.render('set-password', { title: 'Set your password', error: msg });
    return;
  }

  const { password } = parsed.data;

  try {
    const passwordHash = await hashPassword(password);
    await pool.query(
      'UPDATE users SET password_hash = $1, is_temp_password = false WHERE id = $2',
      [passwordHash, req.session.userId]
    );

    delete req.session.isTempPassword;
    res.redirect('/');
  } catch (err) {
    console.error('Set password error:', err);
    res.render('set-password', { title: 'Set your password', error: 'Something went wrong.' });
  }
});

pageRouter.get('/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('sid');
    res.redirect('/login');
  });
});

// --- Forgot / Reset Password ---

pageRouter.get('/forgot-password', (req, res) => {
  if (req.session.userId) {
    res.redirect('/');
    return;
  }
  res.render('forgot-password', { title: 'Reset your password', error: null, success: null });
});

pageRouter.post('/forgot-password', async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();

  if (!email || !z.string().email().safeParse(email).success) {
    res.render('forgot-password', { title: 'Reset your password', error: 'Please enter a valid email address.', success: null });
    return;
  }

  // Always show success to prevent email enumeration
  const successMessage = 'If an account with that email exists, a reset link has been sent. Check your inbox.';

  try {
    const userResult = await pool.query('SELECT id, display_name FROM users WHERE email = $1', [email]);
    if (userResult.rows.length === 0) {
      res.render('forgot-password', { title: 'Reset your password', error: null, success: successMessage });
      return;
    }

    const user = userResult.rows[0];

    // Invalidate any existing unused tokens for this user
    await pool.query(
      'UPDATE password_reset_tokens SET used = true WHERE user_id = $1 AND used = false',
      [user.id]
    );

    // Generate a secure token
    const { randomBytes } = await import('crypto');
    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    await pool.query(
      'INSERT INTO password_reset_tokens (user_id, token, expires_at) VALUES ($1, $2, $3)',
      [user.id, token, expiresAt]
    );

    const resetUrl = `${config.PUBLIC_BASE_URL.replace(/\/$/, '')}/reset-password/${token}`;

    await sendEmail({
      to: email,
      subject: 'Euro Bureau - Password Reset',
      text: [
        `Hi ${user.display_name},`,
        ``,
        `You requested a password reset. Click the link below to set a new password:`,
        ``,
        resetUrl,
        ``,
        `This link expires in 1 hour.`,
        ``,
        `If you didn't request this, you can safely ignore this email.`,
      ].join('\n'),
      html: [
        `<p>Hi ${user.display_name},</p>`,
        `<p>You requested a password reset. Click the link below to set a new password:</p>`,
        `<p><a href="${resetUrl}">${resetUrl}</a></p>`,
        `<p>This link expires in 1 hour.</p>`,
        `<p>If you didn't request this, you can safely ignore this email.</p>`,
      ].join('\n'),
    });
  } catch (err) {
    console.error('Forgot password error:', err);
  }

  res.render('forgot-password', { title: 'Reset your password', error: null, success: successMessage });
});

const resetPasswordSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters'),
  confirmPassword: z.string(),
}).refine(data => data.password === data.confirmPassword, {
  message: 'Passwords do not match',
  path: ['confirmPassword'],
});

pageRouter.get('/reset-password/:token', async (req, res) => {
  const { token } = req.params;

  const result = await pool.query(
    'SELECT id, expires_at, used FROM password_reset_tokens WHERE token = $1',
    [token]
  );

  if (result.rows.length === 0 || result.rows[0].used || new Date(result.rows[0].expires_at) < new Date()) {
    res.render('forgot-password', { title: 'Reset your password', error: 'This reset link is invalid or has expired.', success: null });
    return;
  }

  res.render('reset-password', { title: 'Set a new password', error: null, token });
});

pageRouter.post('/reset-password/:token', async (req, res) => {
  const { token } = req.params;

  const tokenResult = await pool.query(
    'SELECT id, user_id, expires_at, used FROM password_reset_tokens WHERE token = $1',
    [token]
  );

  if (tokenResult.rows.length === 0 || tokenResult.rows[0].used || new Date(tokenResult.rows[0].expires_at) < new Date()) {
    res.render('forgot-password', { title: 'Reset your password', error: 'This reset link is invalid or has expired.', success: null });
    return;
  }

  const parsed = resetPasswordSchema.safeParse(req.body);
  if (!parsed.success) {
    const msg = parsed.error.issues.map(i => i.message).join(', ');
    res.render('reset-password', { title: 'Set a new password', error: msg, token });
    return;
  }

  const { password } = parsed.data;
  const userId = tokenResult.rows[0].user_id;

  try {
    const passwordHash = await hashPassword(password);

    await pool.query('UPDATE users SET password_hash = $1, is_temp_password = false WHERE id = $2', [passwordHash, userId]);
    await pool.query('UPDATE password_reset_tokens SET used = true WHERE id = $1', [tokenResult.rows[0].id]);

    res.render('forgot-password', { title: 'Password reset', error: null, success: 'Your password has been reset. You can now sign in.' });
  } catch (err) {
    console.error('Reset password error:', err);
    res.render('reset-password', { title: 'Set a new password', error: 'Something went wrong.', token });
  }
});
