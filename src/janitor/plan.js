export const FREE_CONTEXT_LIMIT = 9001;
export const PLUS_CONTEXT_MULTIPLIER = 5;
export const PLUS_CONTEXT_LIMIT = FREE_CONTEXT_LIMIT * PLUS_CONTEXT_MULTIPLIER;

const PLUS_SUBSCRIPTION_STATUSES = new Set(['active', 'grace', 'grace_period', 'trialing']);

export function deriveAccountPlan(profile) {
  const entitlements = Array.isArray(profile?.entitlements)
    ? profile.entitlements.filter((item) => typeof item === 'string').map((item) => item.toLowerCase())
    : [];
  const subscription =
    profile?.subscription && typeof profile.subscription === 'object' ? profile.subscription : {};
  const status = typeof subscription.status === 'string' ? subscription.status.toLowerCase() : '';
  const hasPlus =
    entitlements.includes('premium_chat') ||
    subscription.active === true ||
    subscription.in_grace_period === true ||
    PLUS_SUBSCRIPTION_STATUSES.has(status);

  return {
    id: hasPlus ? 'janitor+' : 'free',
    name: hasPlus ? 'janitor+' : 'Free',
    hasPlus,
    contextLimit: hasPlus ? PLUS_CONTEXT_LIMIT : FREE_CONTEXT_LIMIT,
    contextMultiplier: hasPlus ? PLUS_CONTEXT_MULTIPLIER : 1,
  };
}
