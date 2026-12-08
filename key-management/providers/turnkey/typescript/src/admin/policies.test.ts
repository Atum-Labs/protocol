import { describe, expect, it } from 'vitest';

import type { SigningPolicy } from '@atum-labs/km-core';

import {
  applyPolicies,
  dedupePolicies,
  derivePoliciesFromAllowlist,
  type PolicyDefinition,
  planPolicyChanges,
  TURNKEY_MAX_POLICIES,
} from './policies';

const BASE: SigningPolicy = { requireChainIdMatch: true, maxNativeValue: '0' };
const SELF = '0xE85c89453dd46c95909a0a15e265f9b84A6378D6';

function selfSend(policies: PolicyDefinition[]) {
  return policies.find((p) => p.policyName.startsWith('allowSelfSendNonceBurn'));
}

describe('derivePoliciesFromAllowlist — denyNoOpHash', () => {
  it('emits one org-wide name on every EVM and Tron chain, so a multi-chain set keeps one copy', () => {
    const evm = derivePoliciesFromAllowlist(BASE, 'evm', { chainId: 'eip155:1' });
    const otherEvm = derivePoliciesFromAllowlist(BASE, 'evm', { chainId: 'eip155:8453' });
    const tron = derivePoliciesFromAllowlist(BASE, 'tron', { chainId: 'tron:mainnet' });
    const denies = [...evm, ...otherEvm, ...tron].filter((p) => p.policyName.startsWith('denyNoOpHash'));
    expect(denies).toHaveLength(3);
    const { supersedes: _s, ...first } = denies[0]!;
    for (const { supersedes, ...p } of denies) {
      expect(p).toEqual(first);
      // Each copy names the per-chain policy it replaces, so an apply can take that over in place.
      expect(supersedes).toHaveLength(1);
      expect(supersedes![0]).toMatch(/^denyNoOpHash \((eip155:1|eip155:8453|tron:mainnet)\)$/);
    }
    expect(denies[0]!.effect).toBe('EFFECT_DENY');
    expect(denies[0]!.condition).toContain("activity.params.hash_function == 'HASH_FUNCTION_NO_OP'");
  });
});

describe('derivePoliciesFromAllowlist — self-send nonce-burn ALLOW', () => {
  it('emits the ALLOW for EVM when selfAddress is set', () => {
    const out = derivePoliciesFromAllowlist(BASE, 'evm', {
      chainId: 'eip155:42161',
      selfAddress: SELF,
    });
    const p = selfSend(out);
    expect(p).toBeDefined();
    expect(p!.policyName).toBe('allowSelfSendNonceBurn (eip155:42161)');
    expect(p!.effect).toBe('EFFECT_ALLOW');
    expect(p!.condition).toContain("activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2'");
    expect(p!.condition).toContain('eth.tx.chain_id == 42161');
    expect(p!.condition).toContain("eth.tx.type == 'TYPE_2'");
    expect(p!.condition).toContain('eth.tx.value == 0');
    expect(p!.condition).toContain('eth.tx.gas == 21000');
  });

  it('lowercases the self address in the condition', () => {
    const out = derivePoliciesFromAllowlist(BASE, 'evm', {
      chainId: 'eip155:1',
      selfAddress: SELF,
    });
    expect(selfSend(out)!.condition).toContain(`eth.tx.to == '${SELF.toLowerCase()}'`);
    expect(selfSend(out)!.condition).not.toContain(SELF); // not the mixed-case form
  });

  it('omits the ALLOW for EVM when selfAddress is absent', () => {
    const out = derivePoliciesFromAllowlist(BASE, 'evm', { chainId: 'eip155:1' });
    expect(selfSend(out)).toBeUndefined();
  });

  it('never emits the ALLOW for non-EVM chains even with selfAddress', () => {
    for (const chain of ['tron', 'solana'] as const) {
      const out = derivePoliciesFromAllowlist(BASE, chain, {
        chainId: chain === 'tron' ? 'tron:mainnet' : 'solana:mainnet',
        selfAddress: SELF,
      });
      expect(selfSend(out)).toBeUndefined();
    }
  });

  it('is additive — existing EVM policies are unchanged when the ALLOW is present', () => {
    const policy: SigningPolicy = {
      requireChainIdMatch: true,
      maxNativeValue: '0',
      allowedTo: ['0x000000000022d473030f116ddee9f6b43ac78ba3'],
    };
    const withSelf = derivePoliciesFromAllowlist(policy, 'evm', {
      chainId: 'eip155:1',
      selfAddress: SELF,
    });
    const withoutSelf = derivePoliciesFromAllowlist(policy, 'evm', { chainId: 'eip155:1' });
    // Every policy from the no-self run is present verbatim in the with-self run.
    for (const base of withoutSelf) {
      expect(withSelf).toContainEqual(base);
    }
    // The with-self run adds exactly one policy: the self-send ALLOW.
    expect(withSelf.length).toBe(withoutSelf.length + 1);
    expect(selfSend(withSelf)).toBeDefined();
  });
});

describe('planPolicyChanges', () => {
  const live = (policyName: string, condition = 'a == 1', effect = 'EFFECT_ALLOW') =>
    ({ policyId: `id-${policyName}`, policyName, effect, condition, notes: '' }) as never;
  const emit = (policyName: string, condition = 'a == 1', effect = 'EFFECT_ALLOW') =>
    ({ policyName, effect, condition }) as never;

  it('reports nothing when the live set already matches', () => {
    const plan = planPolicyChanges([live('allowX')], [emit('allowX')]);
    expect(plan.drifted).toEqual([]);
    expect(plan.stale).toEqual([]);
  });

  it('reports a live policy the emitted set no longer contains', () => {
    // The case the reconciliation exists for: a retired broad ALLOW keeps granting what it always
    // granted, so a narrower replacement does not take effect until it is gone.
    const plan = planPolicyChanges(
      [live('allowSignRawPayload'), live('allowPermit2DepositTypedData (eip155:8453)')],
      [emit('allowPermit2DepositTypedData (eip155:8453)')],
    );
    expect(plan.stale.map((p) => p.policyName)).toEqual(['allowSignRawPayload']);
    expect(plan.drifted).toEqual([]);
  });

  it('reports a same-named policy whose condition changed, and does not call it stale', () => {
    const plan = planPolicyChanges([live('allowX', 'a == 1')], [emit('allowX', 'a == 2')]);
    expect(plan.drifted.map((d) => d.name)).toEqual(['allowX']);
    expect(plan.stale).toEqual([]);
  });

  it('treats an effect flip as drift, since an ALLOW turned DENY keeps its name', () => {
    const plan = planPolicyChanges(
      [live('guard', 'a == 1', 'EFFECT_ALLOW')],
      [emit('guard', 'a == 1', 'EFFECT_DENY')],
    );
    expect(plan.drifted.map((d) => d.name)).toEqual(['guard']);
  });

  it('counts a renamed policy as both a creation and a stale one', () => {
    // A rename is indistinguishable from retire-plus-add by name alone, which is why the stale
    // side has to be reported rather than silently ignored.
    const plan = planPolicyChanges([live('oldName')], [emit('newName')]);
    expect(plan.stale.map((p) => p.policyName)).toEqual(['oldName']);
    expect(plan.drifted).toEqual([]);
  });

  it('reports a temporary copy of any emitted policy as a leftover, not as stale', () => {
    const plan = planPolicyChanges(
      [
        live('denyX [replacing]', 'a == 1', 'EFFECT_DENY'),
        live('allowX [replacing]'),
        live('allowGone [replacing]'),
      ],
      [emit('denyX', 'a == 1', 'EFFECT_DENY'), emit('allowX')],
    );
    expect(plan.leftovers.map((p) => p.policyName)).toEqual(['denyX [replacing]', 'allowX [replacing]']);
    // A temporary copy whose policy is no longer emitted is just stale.
    expect(plan.stale.map((p) => p.policyName)).toEqual(['allowGone [replacing]']);
  });

  it('is pure, so a dry run can call it without writing', () => {
    const existing = [live('allowX')];
    const emitted = [emit('allowY')];
    const before = JSON.stringify({ existing, emitted });
    planPolicyChanges(existing, emitted);
    expect(JSON.stringify({ existing, emitted })).toBe(before);
  });
});

describe('applyPolicies refuses before it writes', () => {
  // The regression this guards: the refusals used to happen AFTER the create loop, and with
  // `prune` after the delete loop too, so a run that ended in an error had already changed the
  // sub-org in both directions. planPolicyChanges alone cannot pin that — only the call order can.
  const summary = (policyName: string, condition = 'a == 1') => ({
    policyId: `id-${policyName}`,
    policyName,
    effect: 'EFFECT_ALLOW',
    condition,
    notes: '',
  });

  const fakeClient = (existing: ReturnType<typeof summary>[]) => {
    const calls: string[] = [];
    return {
      calls,
      client: {
        query: async () => ({ policies: existing }),
        executeActivity: async (activityType: string, _endpoint: string, params: never) => {
          calls.push(activityType);
          const p = params as { policyName?: string; policyId?: string };
          return {
            createPolicyResult: { policyId: `new-${p.policyName ?? 'x'}` },
            updatePolicyResultV2: { policyId: p.policyId },
          };
        },
      } as never,
    };
  };

  const emitted = [
    { policyName: 'allowNew', effect: 'EFFECT_ALLOW', condition: 'b == 2' } as never,
  ];

  it('creates nothing when a live policy is absent from the emitted set and prune is off', async () => {
    const { calls, client } = fakeClient([summary('allowRetiredBroad')]);
    await expect(
      applyPolicies(client, emitted, { organizationId: 'org' }),
    ).rejects.toThrow(/absent from the emitted set/);
    expect(calls).toEqual([]);
  });

  it('creates nothing when a policy drifted and update is off', async () => {
    const { calls, client } = fakeClient([summary('allowNew', 'a == 999')]);
    await expect(
      applyPolicies(client, emitted, { organizationId: 'org' }),
    ).rejects.toThrow(/Content drift detected/);
    expect(calls).toEqual([]);
  });

  it('deletes nothing when prune is set but a drifted policy still blocks the run', async () => {
    // The worst of the old order: prune deleted live policies and only then threw on drift.
    const { calls, client } = fakeClient([
      summary('allowNew', 'a == 999'),
      summary('allowRetiredBroad'),
    ]);
    await expect(
      applyPolicies(client, emitted, { organizationId: 'org', prune: true }),
    ).rejects.toThrow(/Content drift detected/);
    expect(calls).toEqual([]);
  });

  it('on a clean prune run, creates before it deletes so the narrow allow is live first', async () => {
    const { calls, client } = fakeClient([summary('allowRetiredBroad')]);
    const res = await applyPolicies(client, emitted, { organizationId: 'org', prune: true });
    expect(calls).toEqual(['ACTIVITY_TYPE_CREATE_POLICY_V3', 'ACTIVITY_TYPE_DELETE_POLICY']);
    expect(res.pruned.map((p) => p.name)).toEqual(['allowRetiredBroad']);
  });
});

describe('applyPolicies replaces a drifted policy without a window', () => {
  // Deleting a DENY first leaves a window in which nothing forbids what it fenced. Deleting an ALLOW
  // first refuses live signatures, and the settler treats a refused signature as terminal. So a
  // drifted policy is updated in place in one activity, and a consensus that must go, which an
  // update cannot clear, is replaced through a temporary copy that keeps one live at every step.
  const summary = (policyName: string, effect: string, condition: string, consensus?: string) => ({
    policyId: `id-${policyName}`,
    policyName,
    effect,
    condition,
    ...(consensus ? { consensus } : {}),
    notes: '',
  });

  const fakeClient = (existing: ReturnType<typeof summary>[]) => {
    const calls: Array<{ activityType: string; params: Record<string, unknown> }> = [];
    return {
      calls,
      client: {
        query: async () => ({ policies: existing }),
        executeActivity: async (activityType: string, _endpoint: string, params: never) => {
          calls.push({ activityType, params: params as Record<string, unknown> });
          const p = params as { policyName?: string; policyId?: string };
          return {
            createPolicyResult: { policyId: `new-${p.policyName ?? 'x'}` },
            updatePolicyResultV2: { policyId: p.policyId },
          };
        },
      } as never,
    };
  };
  const step = (c: { activityType: string; params: Record<string, unknown> }) => [
    c.activityType,
    c.params.policyId ?? c.params.policyName,
  ];

  it.each(['EFFECT_DENY', 'EFFECT_ALLOW'])('updates a drifted %s in place, in one activity', async (effect) => {
    const { calls, client } = fakeClient([summary('x', effect, 'a == 1')]);
    const res = await applyPolicies(
      client,
      [{ policyName: 'x', effect, condition: 'a == 2', notes: 'n' } as never],
      { organizationId: 'org', update: true },
    );
    expect(calls).toEqual([
      {
        activityType: 'ACTIVITY_TYPE_UPDATE_POLICY_V2',
        params: { policyId: 'id-x', policyName: 'x', policyEffect: effect, policyCondition: 'a == 2', policyNotes: 'n' },
      },
    ]);
    expect(res.replaced).toEqual([{ name: 'x', oldPolicyId: 'id-x', newPolicyId: 'id-x' }]);
    expect(res.created).toEqual([]);
  });

  it('refuses to report success when Turnkey does not confirm the updated policy', async () => {
    const client = {
      query: async () => ({ policies: [summary('x', 'EFFECT_DENY', 'a == 1')] }),
      executeActivity: async () => ({ updatePolicyResultV2: { policyId: 'other' } }),
    } as never;
    await expect(
      applyPolicies(client, [{ policyName: 'x', effect: 'EFFECT_DENY', condition: 'a == 2' } as never], {
        organizationId: 'org',
        update: true,
      }),
    ).rejects.toThrow(/did not confirm policy id-x/);
  });

  it('replaces through a temporary copy when the consensus must go, keeping a copy live', async () => {
    const { calls, client } = fakeClient([summary('denyX', 'EFFECT_DENY', 'a == 1', 'approvers.any(u, u.id == "1")')]);
    const res = await applyPolicies(
      client,
      [{ policyName: 'denyX', effect: 'EFFECT_DENY', condition: 'a == 1' } as never],
      { organizationId: 'org', update: true },
    );
    expect(calls.map(step)).toEqual([
      ['ACTIVITY_TYPE_CREATE_POLICY_V3', 'denyX [replacing]'],
      ['ACTIVITY_TYPE_DELETE_POLICY', 'id-denyX'],
      ['ACTIVITY_TYPE_CREATE_POLICY_V3', 'denyX'],
      ['ACTIVITY_TYPE_DELETE_POLICY', 'new-denyX [replacing]'],
    ]);
    expect(calls[0]!.params).not.toHaveProperty('consensus');
    expect(res.replaced).toEqual([{ name: 'denyX', oldPolicyId: 'id-denyX', newPolicyId: 'new-denyX' }]);
  });

  it.each([
    ['changes', 'approvers.any(u, u.id == "1")'],
    ['adds', undefined],
  ])('%s a consensus in place by sending the new one', async (_label, liveConsensus) => {
    const { calls, client } = fakeClient([summary('x', 'EFFECT_DENY', 'a == 1', liveConsensus)]);
    const next = 'approvers.any(u, u.id == "2")';
    await applyPolicies(
      client,
      [{ policyName: 'x', effect: 'EFFECT_DENY', condition: 'a == 1', consensus: next } as never],
      { organizationId: 'org', update: true },
    );
    expect(calls).toEqual([
      {
        activityType: 'ACTIVITY_TYPE_UPDATE_POLICY_V2',
        params: { policyId: 'id-x', policyName: 'x', policyEffect: 'EFFECT_DENY', policyCondition: 'a == 1', policyConsensus: next },
      },
    ]);
  });

  // An interrupted temporary-copy replacement stops in one of three states. Each must recover
  // through apply alone, with some copy of the DENY live at every step.
  const emittedDenyX = [{ policyName: 'denyX', effect: 'EFFECT_DENY', condition: 'a == 2' } as never];

  it('stopped after the temporary create: updates the old copy in place, then deletes the temporary one', async () => {
    const { calls, client } = fakeClient([
      summary('denyX', 'EFFECT_DENY', 'a == 1'),
      summary('denyX [replacing]', 'EFFECT_DENY', 'a == 2'),
    ]);
    const res = await applyPolicies(client, emittedDenyX, { organizationId: 'org', update: true });
    expect(calls.map(step)).toEqual([
      ['ACTIVITY_TYPE_UPDATE_POLICY_V2', 'id-denyX'],
      ['ACTIVITY_TYPE_DELETE_POLICY', 'id-denyX [replacing]'],
    ]);
    expect(res.clearedLeftovers).toEqual([{ name: 'denyX [replacing]', policyId: 'id-denyX [replacing]' }]);
  });

  it('stopped after deleting the old copy: creates the real copy before deleting the temporary one', async () => {
    const { calls, client } = fakeClient([summary('denyX [replacing]', 'EFFECT_DENY', 'a == 2')]);
    // No --prune and no --update: the temporary copy is not stale, and nothing drifted.
    const res = await applyPolicies(client, emittedDenyX, { organizationId: 'org' });
    expect(calls.map(step)).toEqual([
      ['ACTIVITY_TYPE_CREATE_POLICY_V3', 'denyX'],
      ['ACTIVITY_TYPE_DELETE_POLICY', 'id-denyX [replacing]'],
    ]);
    expect(res.pruned).toEqual([]);
    expect(res.clearedLeftovers).toEqual([{ name: 'denyX [replacing]', policyId: 'id-denyX [replacing]' }]);
  });

  it('stopped after creating the real copy: deletes only the temporary one', async () => {
    const { calls, client } = fakeClient([
      summary('denyX', 'EFFECT_DENY', 'a == 2'),
      summary('denyX [replacing]', 'EFFECT_DENY', 'a == 2'),
    ]);
    const res = await applyPolicies(client, emittedDenyX, { organizationId: 'org' });
    expect(calls.map(step)).toEqual([['ACTIVITY_TYPE_DELETE_POLICY', 'id-denyX [replacing]']]);
    expect(res.skippedUnchanged).toEqual(['denyX']);
  });

  it('treats a temporary copy whose DENY is no longer emitted as stale', async () => {
    const { calls, client } = fakeClient([summary('denyGone [replacing]', 'EFFECT_DENY', 'a == 1')]);
    await expect(applyPolicies(client, emittedDenyX, { organizationId: 'org' })).rejects.toThrow(
      /absent from the emitted set/,
    );
    expect(calls).toEqual([]);
  });

  it('recovers an interrupted ALLOW replacement without a flag, keeping an ALLOW live', async () => {
    const { calls, client } = fakeClient([summary('allowX [replacing]', 'EFFECT_ALLOW', 'a == 2')]);
    const res = await applyPolicies(
      client,
      [{ policyName: 'allowX', effect: 'EFFECT_ALLOW', condition: 'a == 2' } as never],
      { organizationId: 'org' },
    );
    expect(calls.map(step)).toEqual([
      ['ACTIVITY_TYPE_CREATE_POLICY_V3', 'allowX'],
      ['ACTIVITY_TYPE_DELETE_POLICY', 'id-allowX [replacing]'],
    ]);
    expect(res.clearedLeftovers).toEqual([{ name: 'allowX [replacing]', policyId: 'id-allowX [replacing]' }]);
  });
});

describe('applyPolicies turns a superseded policy into the merged one in place', () => {
  const summary = (policyName: string, effect = 'EFFECT_DENY', condition = 'a == 1') => ({
    policyId: `id-${policyName}`,
    policyName,
    effect,
    condition,
    notes: '',
  });
  const fakeClient = (existing: ReturnType<typeof summary>[]) => {
    const calls: Array<{ activityType: string; params: Record<string, unknown> }> = [];
    return {
      calls,
      client: {
        query: async () => ({ policies: existing }),
        executeActivity: async (activityType: string, _endpoint: string, params: never) => {
          calls.push({ activityType, params: params as Record<string, unknown> });
          const p = params as { policyName?: string; policyId?: string };
          return {
            createPolicyResult: { policyId: `new-${p.policyName ?? 'x'}` },
            updatePolicyResultV2: { policyId: p.policyId },
          };
        },
      } as never,
    };
  };
  const merged = {
    policyName: 'm (evm)',
    effect: 'EFFECT_DENY',
    condition: 'a == 1 && (c == 1 || c == 2)',
    supersedes: ['m (eip155:1)', 'm (eip155:2)'],
  } as never;

  it('updates the first live superseded policy, prunes the rest last, and needs no free slot', async () => {
    const live = [summary('m (eip155:1)'), summary('m (eip155:2)')];
    const plan = planPolicyChanges(live as never, [merged]);
    expect(plan.converted.map((c) => [c.from.policyName, c.to])).toEqual([['m (eip155:1)', 'm (evm)']]);
    expect(plan.stale.map((p) => p.policyName)).toEqual(['m (eip155:2)']);
    expect(plan.peakCount).toBe(2);

    const { calls, client } = fakeClient(live);
    const res = await applyPolicies(client, [merged], { organizationId: 'org', update: true, prune: true });
    expect(calls).toEqual([
      {
        activityType: 'ACTIVITY_TYPE_UPDATE_POLICY_V2',
        params: {
          policyId: 'id-m (eip155:1)',
          policyName: 'm (evm)',
          policyEffect: 'EFFECT_DENY',
          policyCondition: 'a == 1 && (c == 1 || c == 2)',
        },
      },
      { activityType: 'ACTIVITY_TYPE_DELETE_POLICY', params: { policyId: 'id-m (eip155:2)' } },
    ]);
    expect(res.converted).toEqual([{ from: 'm (eip155:1)', to: 'm (evm)', policyId: 'id-m (eip155:1)' }]);
    expect(res.pruned).toEqual([{ name: 'm (eip155:2)', policyId: 'id-m (eip155:2)' }]);
  });

  it('prunes every other live copy of a superseded name, not only the other names', () => {
    const live = [
      { ...summary('m (eip155:1)'), policyId: 'id-copy-a' },
      { ...summary('m (eip155:1)'), policyId: 'id-copy-b' },
    ];
    const plan = planPolicyChanges(live as never, [merged]);
    expect(plan.converted.map((c) => c.from.policyId)).toHaveLength(1);
    const convertedId = plan.converted[0]!.from.policyId;
    expect(plan.stale.map((p) => p.policyId)).toEqual(live.map((p) => p.policyId).filter((id) => id !== convertedId));
  });

  it('lets only one emitted policy take over a live policy both supersede', () => {
    const other = { ...(merged as object), policyName: 'n (evm)' } as never;
    const plan = planPolicyChanges([summary('m (eip155:1)')] as never, [merged, other]);
    expect(plan.converted.map((c) => [c.from.policyName, c.to])).toEqual([['m (eip155:1)', 'm (evm)']]);
    expect(plan.peakCount).toBe(2);
  });

  it('does not take over a live policy whose consensus the merged policy would drop', () => {
    const live = [{ ...summary('m (eip155:1)'), consensus: 'approvers.any(u, u.id == "1")' }];
    const plan = planPolicyChanges(live as never, [merged]);
    expect(plan.converted).toEqual([]);
    expect(plan.stale.map((p) => p.policyName)).toEqual(['m (eip155:1)']);
    expect(plan.peakCount).toBe(2);
  });

  it('refuses an emitted set that names a policy twice', () => {
    expect(() => planPolicyChanges([], [merged, merged])).toThrow(/names m \(evm\) twice/);
  });

  it('refuses without --update, since it rewrites a live policy', async () => {
    const { calls, client } = fakeClient([summary('m (eip155:1)')]);
    await expect(applyPolicies(client, [merged], { organizationId: 'org' })).rejects.toThrow(
      /--update[\s\S]*m \(eip155:1\) → m \(evm\)/,
    );
    expect(calls).toEqual([]);
  });

  it('creates the merged policy when no superseded policy has the same effect', async () => {
    const live = [summary('m (eip155:1)', 'EFFECT_ALLOW')];
    const plan = planPolicyChanges(live as never, [merged]);
    expect(plan.converted).toEqual([]);
    expect(plan.stale.map((p) => p.policyName)).toEqual(['m (eip155:1)']);
    expect(plan.peakCount).toBe(2);
  });

  it('does not take over a superseded name the set still emits', () => {
    const live = [summary('m (eip155:1)')];
    const plan = planPolicyChanges(live as never, [merged, { policyName: 'm (eip155:1)', effect: 'EFFECT_DENY', condition: 'a == 1' } as never]);
    expect(plan.converted).toEqual([]);
  });

  it('leaves a merged name that is already live to the drift path', () => {
    const live = [summary('m (evm)', 'EFFECT_DENY', 'old'), summary('m (eip155:1)')];
    const plan = planPolicyChanges(live as never, [merged]);
    expect(plan.converted).toEqual([]);
    expect(plan.drifted.map((d) => d.name)).toEqual(['m (evm)']);
    expect(plan.stale.map((p) => p.policyName)).toEqual(['m (eip155:1)']);
  });
});

describe('applyPolicies refuses a live set holding duplicate names', () => {
  // A live set can hold two copies of one name. Keying the live set by name silently drops one
  // copy; whichever survives decides whether the run sees drift, and the other — possibly a stale
  // DENY or a broad ALLOW — is never reconciled. An emitted name is the run's responsibility, so it must refuse
  // before writing anything rather than guess which copy is authoritative.
  const live = (policyId: string, policyName: string, effect: string, condition: string) => ({
    policyId,
    policyName,
    effect,
    condition,
    notes: '',
  });

  const fakeClient = (existing: ReturnType<typeof live>[]) => {
    const calls: Array<{ activityType: string; params: Record<string, unknown> }> = [];
    return {
      calls,
      client: {
        query: async () => ({ policies: existing }),
        executeActivity: async (activityType: string, _endpoint: string, params: never) => {
          calls.push({ activityType, params: params as Record<string, unknown> });
          const p = params as { policyName?: string; policyId?: string };
          return {
            createPolicyResult: { policyId: `new-${p.policyName ?? 'x'}` },
            updatePolicyResultV2: { policyId: p.policyId },
          };
        },
      } as never,
    };
  };

  const emittedDeny = [
    { policyName: 'denyX', effect: 'EFFECT_DENY', condition: 'a == 2', notes: '' } as never,
  ];

  const rejection = async (p: Promise<unknown>): Promise<Error> => {
    const outcome = await p.then(
      () => ({ ok: true as const }),
      (e: unknown) => ({ ok: false as const, e }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('unreachable');
    expect(outcome.e).toBeInstanceOf(Error);
    return outcome.e as Error;
  };

  const options = [
    { label: 'no flags', opts: {} },
    { label: 'update', opts: { update: true } },
    { label: 'prune', opts: { prune: true } },
    { label: 'update and prune', opts: { update: true, prune: true } },
  ];

  for (const { label, opts } of options) {
    it(`refuses before any write when an emitted name has two live copies (${label})`, async () => {
      const { calls, client } = fakeClient([
        live('id-deny-old', 'denyX', 'EFFECT_DENY', 'a == 1'),
        live('id-deny-new', 'denyX', 'EFFECT_DENY', 'a == 3'),
      ]);
      const err = await rejection(
        applyPolicies(client, emittedDeny, { organizationId: 'org', ...opts }),
      );
      expect(err.message).toContain('denyX');
      expect(err.message).toContain('id-deny-old');
      expect(err.message).toContain('id-deny-new');
      expect(calls).toEqual([]);
    });

    it(`refuses even when one live copy matches the emitted definition exactly (${label})`, async () => {
      // Listed last so a last-wins by-name lookup keeps the matching copy, reports "in sync", and
      // never sees the stray one.
      const { calls, client } = fakeClient([
        live('id-deny-stray', 'denyX', 'EFFECT_DENY', 'a == 1'),
        live('id-deny-match', 'denyX', 'EFFECT_DENY', 'a == 2'),
      ]);
      const err = await rejection(
        applyPolicies(client, emittedDeny, { organizationId: 'org', ...opts }),
      );
      expect(err.message).toContain('denyX');
      expect(err.message).toContain('id-deny-match');
      expect(err.message).toContain('id-deny-stray');
      expect(calls).toEqual([]);
    });
  }

  it('prunes both copies of a duplicated name the emitted set no longer emits', async () => {
    // A stale name is going away regardless, so duplicates there are not ambiguous: delete both.
    const { calls, client } = fakeClient([
      live('id-stale-a', 'allowRetiredBroad', 'EFFECT_ALLOW', 'a == 1'),
      live('id-stale-b', 'allowRetiredBroad', 'EFFECT_ALLOW', 'a == 1'),
    ]);
    const res = await applyPolicies(
      client,
      [{ policyName: 'allowNew', effect: 'EFFECT_ALLOW', condition: 'b == 2' } as never],
      { organizationId: 'org', prune: true },
    );
    expect(calls.map((c) => c.activityType)).toEqual([
      'ACTIVITY_TYPE_CREATE_POLICY_V3',
      'ACTIVITY_TYPE_DELETE_POLICY',
      'ACTIVITY_TYPE_DELETE_POLICY',
    ]);
    expect(calls.slice(1).map((c) => c.params.policyId).sort()).toEqual(['id-stale-a', 'id-stale-b']);
    expect(res.pruned.map((p) => p.name)).toEqual(['allowRetiredBroad', 'allowRetiredBroad']);
  });

  it('without prune, duplicated stale names still hit the ordinary stale refusal before any write', async () => {
    const { calls, client } = fakeClient([
      live('id-stale-a', 'allowRetiredBroad', 'EFFECT_ALLOW', 'a == 1'),
      live('id-stale-b', 'allowRetiredBroad', 'EFFECT_ALLOW', 'a == 1'),
    ]);
    await expect(
      applyPolicies(
        client,
        [{ policyName: 'allowNew', effect: 'EFFECT_ALLOW', condition: 'b == 2' } as never],
        { organizationId: 'org' },
      ),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe('policy count ceiling', () => {
  const live = (policyName: string, condition = 'a == 1') =>
    ({ policyId: `id-${policyName}`, policyName, effect: 'EFFECT_ALLOW', condition, notes: '' }) as never;
  const emit = (policyName: string, condition = 'a == 1') =>
    ({ policyName, effect: 'EFFECT_ALLOW', condition }) as never;
  const many = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

  // A client whose live set tracks creates and deletes, recording the most policies ever live.
  const countingClient = (existing: ReturnType<typeof live>[]) => {
    let size = (existing as unknown[]).length;
    const state = { max: size, writes: 0 };
    const client = {
      query: async () => ({ policies: existing }),
      executeActivity: async (
        activityType: string,
        _e: string,
        params: { policyName?: string; policyId?: string },
      ) => {
        state.writes++;
        if (activityType === 'ACTIVITY_TYPE_DELETE_POLICY') size--;
        else if (activityType === 'ACTIVITY_TYPE_CREATE_POLICY_V3') size++;
        state.max = Math.max(state.max, size);
        return {
          createPolicyResult: { policyId: `new-${params.policyName ?? 'x'}` },
          updatePolicyResultV2: { policyId: params.policyId },
        };
      },
    } as never;
    return { client, state };
  };

  it.each([
    ['nothing to write', [live('a'), live('b')], [emit('a'), emit('b')], 2],
    ['two creates', [live('a')], [emit('a'), emit('n1'), emit('n2')], 3],
    ['an in-place update adds nothing', [live('a')], [emit('a', 'a == 2')], 1],
    ['a leftover stays until the end', [live('a'), live('a [replacing]')], [emit('a', 'a == 2')], 2],
    ['an unrelated leftover stays until the end', [live('a'), live('b [replacing]')], [emit('a', 'a == 2'), emit('b')], 3],
    ['stale policies are deleted last, so they count', [live('old'), live('a')], [emit('n'), emit('a', 'a == 2')], 3],
    ['an orphan leftover of a new name stays until the end', [live('x [replacing]')], [emit('x')], 2],
  ])('%s', async (_name, existing, emitted, peak) => {
    expect(planPolicyChanges(existing, emitted).peakCount).toBe(peak);
    // The computed peak is the real one: replay the apply against a counting client.
    const { client, state } = countingClient(existing);
    await applyPolicies(client, emitted, { organizationId: 'org', update: true, prune: true });
    expect(state.max).toBe(peak);
  });

  it('refuses before writing anything when the run would pass the limit', async () => {
    const existing = many(TURNKEY_MAX_POLICIES - 1, 'p').map((n) => live(n));
    const emitted = [...many(TURNKEY_MAX_POLICIES - 1, 'p').map((n) => emit(n, 'a == 2')), emit('n1'), emit('n2')];
    const { client, state } = countingClient(existing);
    await expect(applyPolicies(client, emitted, { organizationId: 'org', update: true })).rejects.toThrow(
      /up to 101 policies at once \(99 live now\).*Free 1 slot/s,
    );
    expect(state.writes).toBe(0);
  });

  it('updates every policy in place at the limit, with no free slot', async () => {
    const existing = many(TURNKEY_MAX_POLICIES, 'p').map((n) => live(n));
    const emitted = many(TURNKEY_MAX_POLICIES, 'p').map((n) => emit(n, 'a == 2'));
    const { client, state } = countingClient(existing);
    await applyPolicies(client, emitted, { organizationId: 'org', update: true });
    expect(state.max).toBe(TURNKEY_MAX_POLICIES);
    expect(state.writes).toBe(TURNKEY_MAX_POLICIES);
  });

  it('frees the slots of superseded copies before it creates, so a full org adds a policy', async () => {
    const copy = (chain: number) => ({ ...(live(`m (eip155:${chain})`) as object), effect: 'EFFECT_DENY' }) as never;
    const merged = {
      policyName: 'm (evm)',
      effect: 'EFFECT_DENY',
      condition: 'a == 1',
      supersedes: ['m (eip155:1)', 'm (eip155:2)'],
    } as never;
    const others = many(TURNKEY_MAX_POLICIES - 2, 'p');
    const existing = [copy(1), copy(2), ...others.map((n) => live(n))];
    const emitted = [emit('new'), ...others.map((n) => emit(n)), merged];
    const plan = planPolicyChanges(existing, emitted);
    expect(plan.superseded.map((p) => p.policyName)).toEqual(['m (eip155:2)']);
    expect(plan.peakCount).toBe(TURNKEY_MAX_POLICIES);
    const { client, state } = countingClient(existing);
    const res = await applyPolicies(client, emitted, { organizationId: 'org', update: true, prune: true });
    expect(state.max).toBe(TURNKEY_MAX_POLICIES);
    expect(res.pruned).toEqual([{ name: 'm (eip155:2)', policyId: 'id-m (eip155:2)' }]);
  });

  it.each([
    ['a live unchanged superseder', 'a == 1', ['m (eip155:2)'], 2],
    ['a drifted superseder', 'a == 0', [], 3],
  ])('frees early the copies of %s only', (_name, liveCondition, early, peak) => {
    const merged = { policyName: 'm (evm)', effect: 'EFFECT_ALLOW', condition: 'a == 1', supersedes: ['m (eip155:2)'] } as never;
    const existing = [live('m (evm)', liveCondition), live('m (eip155:2)')];
    const plan = planPolicyChanges(existing, [merged, emit('new')]);
    expect(plan.superseded.map((p) => p.policyName)).toEqual(early);
    expect(plan.peakCount).toBe(peak);
  });

  it('allows a run that peaks exactly at the limit', async () => {
    const existing = many(TURNKEY_MAX_POLICIES - 1, 'p').map((n) => live(n));
    const emitted = [...many(TURNKEY_MAX_POLICIES - 1, 'p').map((n) => emit(n)), emit('new')];
    const { client, state } = countingClient(existing);
    await applyPolicies(client, emitted, { organizationId: 'org' });
    expect(state.max).toBe(TURNKEY_MAX_POLICIES);
  });
});

describe('dedupePolicies', () => {
  const deny = (supersedes?: string[]) =>
    ({ policyName: 'denyNoOpHash', effect: 'EFFECT_DENY', condition: 'a == 1', ...(supersedes ? { supersedes } : {}) }) as PolicyDefinition;

  it('keeps one copy of an exact duplicate and every name either copy supersedes', () => {
    expect(dedupePolicies([deny(['x (eip155:1)']), deny(['x (eip155:2)']), deny(['x (eip155:1)'])])).toEqual([
      deny(['x (eip155:1)', 'x (eip155:2)']),
    ]);
  });

  it('refuses a same-name policy with another condition or consensus', () => {
    expect(() => dedupePolicies([deny(), { ...deny(), condition: 'a == 2' }])).toThrow(/two different policies/);
    expect(() => dedupePolicies([deny(), { ...deny(), consensus: 'approvers.any(u, u.id == "1")' }])).toThrow(
      /two different policies/,
    );
  });
});
