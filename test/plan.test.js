import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FREE_CONTEXT_LIMIT,
  PLUS_CONTEXT_LIMIT,
  deriveAccountPlan,
} from '../src/janitor/plan.js';

test('deriveAccountPlan treats accounts without premium entitlements as Free', () => {
  const plan = deriveAccountPlan({
    entitlements: [],
    plusbadge: false,
    subscription: { active: false, status: 'never', in_grace_period: false },
  });
  assert.deepEqual(plan, {
    id: 'free',
    name: 'Free',
    hasPlus: false,
    contextLimit: FREE_CONTEXT_LIMIT,
    contextMultiplier: 1,
  });
  assert.equal(FREE_CONTEXT_LIMIT, 9001);
});

test('deriveAccountPlan gives janitor+ five times the Free context', () => {
  assert.equal(PLUS_CONTEXT_LIMIT, 45005);
  for (const profile of [
    { entitlements: ['premium_chat'] },
    { subscription: { active: true } },
    { subscription: { status: 'active' } },
    { subscription: { in_grace_period: true } },
  ]) {
    const plan = deriveAccountPlan(profile);
    assert.equal(plan.id, 'janitor+');
    assert.equal(plan.name, 'janitor+');
    assert.equal(plan.hasPlus, true);
    assert.equal(plan.contextLimit, PLUS_CONTEXT_LIMIT);
    assert.equal(plan.contextMultiplier, 5);
  }
});
