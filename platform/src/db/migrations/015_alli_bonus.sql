-- Permanent storage bonus for accounts created through the unlisted /alli sign-up page.
-- Kept in its own column, separate from referral_bonus_bytes, so the two stack:
--   effective limit = plan base (10 MB free / 100 MB storage_100)
--                     + referral_bonus_bytes + alli_bonus_bytes
-- (see storage/quota.ts). referral_bonus_bytes must stay independent because the
-- referral credit is granted once per account by checking that column is still 0.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS alli_bonus_bytes BIGINT NOT NULL DEFAULT 0;
