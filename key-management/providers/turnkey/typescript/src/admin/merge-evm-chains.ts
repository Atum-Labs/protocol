// Turnkey caps an org at 100 policies, and the settler set emitted most rules once per EVM chain.
// This folds each listed per-chain family into one policy whose condition keeps a disjunct per
// chain, so a new chain adds clauses rather than policies.

import type { PolicyDefinition } from './policies';

/**
 * Per-chain families merged into one policy each. Every member names its chain in its own clause,
 * and each disjunct keeps that clause, so no chain's list (a token, spender or recipient) applies on
 * another chain. `allowedTo` stays per chain: one clause that fails to evaluate in a merged ALLOW
 * would refuse signing on every chain at once.
 */
export const MERGED_EVM_FAMILIES = [
  'allowSelfSendNonceBurn',
  'maxNativeValue',
  'maxGasLimit',
  'maxFeePerGasWei',
  'allowedErc20Recipients/transfer',
  'allowedErc20Recipients/transferFrom',
  'denyApproveToNonAllowedSpender',
  'allowTransferWithAuthorizationTypedData',
] as const;

const CHAIN_SCOPED_NAME = /^(.+) \((eip155:\d+)\)$/;
const CHAIN_CLAUSE = /^(eth\.tx\.chain_id|eth\.eip_712\.domain\.chain_id) == (\d+)$/;

/** The merged policy's name for a family. */
export function mergedEvmPolicyName(family: string): string {
  return `${family} (evm)`;
}

/**
 * Replace every policy of a `MERGED_EVM_FAMILIES` family with one policy per family, placed where
 * its first member was. The merged policy lists the per-chain names it replaces in `supersedes`,
 * so an apply can turn one live copy into it in place instead of needing a free slot.
 *
 * Each member's condition is split into its top-level `&&` clauses. The clauses every member
 * starts with are kept once, in front. Members whose remainder differs only by chain share one
 * disjunct with the chain clause ORed.
 *
 * Turnkey does not short-circuit `&&` or `||`, and a calldata slice out of range errors the whole
 * condition. So the merged policy matches the per-chain set only because every member slices the
 * same extents and reads the same fields: no request errors on one chain's disjunct and not on
 * another's. The merge refuses a family whose members differ there.
 */
export function mergeEvmChainPolicies(policies: readonly PolicyDefinition[]): PolicyDefinition[] {
  const families = new Set<string>(MERGED_EVM_FAMILIES);
  const groups = new Map<string, PolicyDefinition[]>();
  const out: Array<PolicyDefinition | string> = [];
  for (const p of policies) {
    const m = CHAIN_SCOPED_NAME.exec(p.policyName);
    if (!m || !families.has(m[1]!)) {
      out.push(p);
      continue;
    }
    const family = m[1]!;
    const members = groups.get(family);
    if (members) {
      members.push(p);
    } else {
      groups.set(family, [p]);
      out.push(family);
    }
  }
  return out.map((entry) =>
    typeof entry === 'string' ? mergeFamily(entry, groups.get(entry)!) : entry,
  );
}

function mergeFamily(family: string, members: readonly PolicyDefinition[]): PolicyDefinition {
  const first = members[0]!;
  for (const p of members) {
    if (p.effect !== first.effect || (p.consensus ?? '') !== (first.consensus ?? '')) {
      throw new Error(`${family}: per-chain policies differ in effect or consensus, so they cannot merge.`);
    }
    if (evaluationShape(p.condition) !== evaluationShape(first.condition)) {
      throw new Error(
        `${family}: per-chain policies differ in calldata slices or fields, so one chain's short ` +
          `calldata would error the merged policy on every chain.`,
      );
    }
  }
  const split = members.map((p) => ({ name: p.policyName, clauses: splitTopLevelAnd(p.condition) }));

  // The longest run of leading clauses every member shares, stopping before any chain clause.
  let prefixLength = 0;
  for (;;) {
    const clause = split[0]!.clauses[prefixLength];
    if (clause === undefined || CHAIN_CLAUSE.test(clause)) break;
    if (!split.every((s) => s.clauses[prefixLength] === clause)) break;
    prefixLength++;
  }
  const prefix = split[0]!.clauses.slice(0, prefixLength);

  // Group members whose remainder is identical apart from the chain id.
  const disjuncts = new Map<string, { field: string; chainIds: string[]; clauses: string[] }>();
  for (const s of split) {
    const rest = s.clauses.slice(prefixLength);
    const chainAt = rest.findIndex((c) => CHAIN_CLAUSE.test(c));
    if (chainAt === -1 || rest.slice(chainAt + 1).some((c) => CHAIN_CLAUSE.test(c))) {
      throw new Error(
        `${s.name}: expected exactly one top-level chain_id clause after the shared prefix, so the ` +
          `merged disjunct stays scoped to its chain.`,
      );
    }
    const [, field, chainId] = CHAIN_CLAUSE.exec(rest[chainAt]!)!;
    const named = CHAIN_SCOPED_NAME.exec(s.name)![2]!;
    if (named !== `eip155:${chainId}`) {
      throw new Error(`${s.name}: its chain_id clause names ${chainId}, not the chain in its name.`);
    }
    const shape = [...rest.slice(0, chainAt), `${field} == ?`, ...rest.slice(chainAt + 1)];
    const key = JSON.stringify(shape);
    const d = disjuncts.get(key);
    if (d) {
      if (!d.chainIds.includes(chainId!)) d.chainIds.push(chainId!);
    } else {
      disjuncts.set(key, { field: field!, chainIds: [chainId!], clauses: shape });
    }
  }
  const rendered = [...disjuncts.values()].map(({ field, chainIds, clauses }) => {
    const chain =
      chainIds.length === 1
        ? `${field} == ${chainIds[0]}`
        : `(${chainIds.map((id) => `${field} == ${id}`).join(' || ')})`;
    return clauses.map((c) => (c === `${field} == ?` ? chain : c)).join(' && ');
  });
  const body = rendered.length === 1 ? rendered[0]! : `(${rendered.map((r) => `(${r})`).join(' || ')})`;

  const chainNames = members.map((p) => CHAIN_SCOPED_NAME.exec(p.policyName)![2]!);
  return {
    policyName: mergedEvmPolicyName(family),
    effect: first.effect,
    condition: [...prefix, body].join(' && '),
    ...(first.consensus ? { consensus: first.consensus } : {}),
    ...(first.notes ? { notes: `${first.notes} Chains: ${chainNames.join(', ')}.` } : {}),
    supersedes: members.flatMap((p) => [p.policyName, ...(p.supersedes ?? [])]),
  };
}

const SLICE = /eth\.tx\.data\[\d+\.\.\d+\]/g;
const FIELD = /\b(?:eth|tron|activity)\.[a-z_0-9.]+/g;

/** The calldata slices and fields a condition reads, which decide the requests it errors on. */
function evaluationShape(condition: string): string {
  const unique = (re: RegExp) => [...new Set(condition.match(re) ?? [])].sort().join(',');
  return `${unique(SLICE)}|${unique(FIELD)}`;
}

/**
 * Split a condition on `&&` at the top level: outside parentheses, brackets and quoted strings.
 * Throws on unbalanced input or a top-level `||` rather than merge a condition it misread.
 */
export function splitTopLevelAnd(condition: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | undefined;
  let start = 0;
  for (let i = 0; i < condition.length; i++) {
    const ch = condition[i];
    if (quote) {
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') {
      depth--;
      if (depth < 0) throw new Error(`Unbalanced condition: ${condition}`);
    } else if (depth === 0 && condition.startsWith('||', i)) {
      throw new Error(`Top-level || is not a list of && clauses: ${condition}`);
    } else if (depth === 0 && condition.startsWith('&&', i)) {
      parts.push(condition.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  if (depth !== 0 || quote) throw new Error(`Unbalanced condition: ${condition}`);
  parts.push(condition.slice(start).trim());
  if (parts.some((p) => p === '')) throw new Error(`Empty clause in condition: ${condition}`);
  return parts;
}
