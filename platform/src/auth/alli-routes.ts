/**
 * /alli — unlisted sign-up page that bypasses manual beta approval.
 * Anyone who reaches this URL can create an account. It is not linked from
 * anywhere and is marked noindex.
 */
import { Router } from 'express';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { pool } from '../db/pool.js';
import { isDisposableEmail } from './disposable-email.js';
import { createBetaAccount } from './create-beta-account.js';

export const alliRouter = Router();

// Each signup sends an email, so keep this tight per client IP.
const alliLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => {
    res.status(429).render('alli', {
      title: 'Create your account',
      error: 'Too many attempts. Please try again later.',
      success: null,
      values: {},
    });
  },
});

const schema = z.object({
  email: z.string().email(),
  displayName: z.string().trim().min(1).max(100),
  agreeTerms: z.literal('yes'),
});

alliRouter.get('/alli', (req, res) => {
  if (req.session.userId) {
    res.redirect('/');
    return;
  }
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.render('alli', { title: 'Create your account', error: null, success: null, values: {} });
});

alliRouter.post('/alli', alliLimiter, async (req, res) => {
  if (req.session.userId) {
    res.redirect('/');
    return;
  }
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');

  const render = (error: string | null, success: string | null, values: Record<string, string> = {}) =>
    res.render('alli', { title: 'Create your account', error, success, values });

  const parsed = schema.safeParse(req.body);
  const values = {
    email: typeof req.body?.email === 'string' ? req.body.email : '',
    displayName: typeof req.body?.displayName === 'string' ? req.body.displayName : '',
  };
  if (!parsed.success) {
    const agreeMissing = parsed.error.issues.some((i) => i.path[0] === 'agreeTerms');
    render(
      agreeMissing
        ? 'You must agree to the Terms & Conditions to create an account.'
        : 'Please fill in a valid email and name.',
      null,
      values
    );
    return;
  }

  const email = parsed.data.email.trim().toLowerCase();
  const displayName = parsed.data.displayName;

  if (isDisposableEmail(email)) {
    render('Disposable email addresses are not accepted.', null, values);
    return;
  }

  try {
    const existing = await pool.query('SELECT 1 FROM users WHERE email = $1', [email]);
    if (existing.rows.length > 0) {
      render(null, 'An account with this email already exists. Try signing in.');
      return;
    }

    const result = await createBetaAccount({ email, displayName });
    if (result.status === 'exists') {
      render(null, 'An account with this email already exists. Try signing in.');
      return;
    }

    if (!result.emailSent) {
      render(
        'Your account was created, but we could not send the email with your password. Please contact support.',
        null,
        values
      );
      return;
    }
    render(null, 'Account created! Check your email for your temporary password, then sign in.');
  } catch (err) {
    console.error('[alli] signup error:', err);
    render('Something went wrong. Please try again.', null, values);
  }
});
