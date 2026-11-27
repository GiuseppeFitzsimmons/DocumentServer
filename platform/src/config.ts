import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  PORT: z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string(),
  REDIS_URL: z.string().default('redis://localhost:6379'),
  SESSION_SECRET: z.string().min(16),
  DS_URL: z.string().url(),
  DS_INTERNAL_URL: z.string().default(''),
  // Comma separated base URLs of every app box's DocumentServer. Used to find a
  // document's leftover "forgotten" copy, which lives on one box only. Empty = this
  // box's DocumentServer (DS_INTERNAL_URL) only.
  DS_PEER_URLS: z.string().default(''),
  DS_JWT_SECRET: z.string().min(8),
  TRUST_PROXY: z.string().default('false'),
  FILE_STORAGE_PATH: z.string().default('/data/files'),
  // Directory containing the font files and the fonts.json catalog manifest.
  // Defaults are resolved at use-site (‘/data/fonts’ in production, the repo
  // ‘fonts’ submodule in development); set this to override both.
  FONTS_DIR: z.string().default(''),
  // Base URL for runtime-fetched static content (T&C, FAQ). Points at the raw
  // GitHub content of the EuroBureau-Static repo so edits go live without a
  // redeploy. Override to pin a tag/branch or serve from a mirror. No trailing
  // slash required; it is normalised at use-site.
  STATIC_CONTENT_BASE_URL: z
    .string()
    .default('https://raw.githubusercontent.com/GiuseppeFitzsimmons/EuroBureau-Static/main'),
  STORAGE_BACKEND: z.enum(['local', 's3']).default('local'),
  PLATFORM_BASE_URL: z.string().url(),
  // Public, user-facing origin for links embedded in emails (referral invites,
  // etc). PLATFORM_BASE_URL is the INTERNAL origin DS/containers reach us on
  // (e.g. http://nginx), which is useless in an email. Defaults to the prod
  // site; dev should set this to https://dev.eurobureau.eu.
  PUBLIC_BASE_URL: z.string().url().default('https://eurobureau.eu'),
  MAIL_DOMAIN: z.string().default('eurobureau.eu'),
  RESEND_API_KEY: z.string().default(''),
  DKIM_PRIVATE_KEY: z.string().default(''),
  SMTP_HOST: z.string().default(''),
  SMTP_PORT: z.coerce.number().default(465),
  SMTP_USER: z.string().default(''),
  SMTP_PASS: z.string().default(''),
  // Payhip webhook: the store API key (Settings > Developer). The webhook's
  // "signature" field is sha256(apiKey). Empty = webhook disabled (503).
  PAYHIP_API_KEY: z.string().default(''),
  // Comma-separated Payhip product_id / product_key / product_link values that
  // grant the 100MB storage plan (single-month and subscription products).
  PAYHIP_STORAGE_PRODUCTS: z.string().default(''),
  OVH_S3_ENDPOINT: z.string().default(''),
  OVH_S3_BUCKET: z.string().default(''),
  OVH_S3_ACCESS_KEY: z.string().default(''),
  OVH_S3_SECRET_KEY: z.string().default(''),
  OVH_S3_REGION: z.string().default('par'),
});

export const config = envSchema.parse(process.env);
