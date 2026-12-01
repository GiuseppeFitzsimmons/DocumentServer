// Membership plan definitions — the single source of truth mapping a plan key
// to its storage quota. Phase 2 (the Payhip webhook) will map a purchased
// product/variant to one of these keys; for now the membership:set CLI uses it
// for manual upgrades.

export interface Plan {
  key: string;
  label: string;
  storageLimitBytes: number;
  // Largest single file (upload or editor save) the plan may hold.
  maxFileBytes: number;
}

const MB = 1024 * 1024;

export const PLANS: Record<string, Plan> = {
  free: { key: 'free', label: 'Free', storageLimitBytes: 10 * MB, maxFileBytes: 2 * MB },
  storage_100: { key: 'storage_100', label: 'Storage 100MB', storageLimitBytes: 100 * MB, maxFileBytes: 10 * MB },
};

export function getPlan(key: string): Plan | null {
  return PLANS[key] ?? null;
}

// Base storage for a plan key, independent of any per-account bonuses (e.g.
// referral credit). Falls back to the free plan for unknown keys.
export function planBaseBytes(key: string | null | undefined): number {
  return (key && PLANS[key] ? PLANS[key] : PLANS.free).storageLimitBytes;
}

// Largest per-file cap across all plans. Used as the hard transport-level cap;
// the per-user plan cap is enforced in the handlers.
export function maxFileBytesAnyPlan(): number {
  return Math.max(...Object.values(PLANS).map((p) => p.maxFileBytes));
}

export function planMaxFileBytes(key: string | null | undefined): number {
  return (key && PLANS[key] ? PLANS[key] : PLANS.free).maxFileBytes;
}

// Permanent storage credit granted to each side of a successful referral.
export const REFERRAL_BONUS_BYTES = 10 * MB;

// Permanent storage credit for accounts created through the unlisted /alli page.
// Stacks with the referral bonus and with a paid plan.
export const ALLI_BONUS_BYTES = 10 * MB;

export function planKeys(): string[] {
  return Object.keys(PLANS);
}
