/**
 * The settler policy set built from a config, kept out of `apply-policies.ts` so the full
 * build, dedupe and merge can be tested without running the CLI (that file runs `main()` on import).
 */
import {
  buildDenyApproveToNonAllowedSpenderEvm,
  buildDenyApproveToNonAllowedSpenderTron,
  buildExtrasPolicies,
  buildSettlerRawPayloadPolicies,
  dedupePolicies,
  derivePoliciesFromAllowlist,
  mergeEvmChainPolicies,
} from '../src/admin';
import type { ChainEntry, CowswapHookConfig, PolicyDefinition, TurnkeyPolicyExtras } from '../src/admin';
import type { ChainCfg } from './sender-config';
import { toSigningPolicy } from './settler-config';
import type { AllowlistCfg, ApproveDenyCfg } from './settler-config';

export interface SettlerConfig {
  type: 'settler';
  chains: Record<string, ChainCfg>;
  /** Per-chain allow rules. A chain in `chains` may be omitted here to get extras/approveDeny
   * only (no allowedTo/denyNoOpHash/maxNativeValue derived for it). */
  allowlists: Record<string, AllowlistCfg>;
  /** Optional spender denies on approve() and the other allowance grants, per chain key. */
  approveDeny?: ApproveDenyCfg;
  /** Optional recipient allowlists + gas/fee caps (buildExtrasPolicies). */
  extras?: TurnkeyPolicyExtras;
  /**
   * Required per Stellar chain key: the settler's Stellar account(s), `G...` strkeys. The Stellar
   * raw allow is scoped to them. Turnkey cannot parse Stellar transactions, so a Stellar chain has
   * no `allowlists` fields to enforce server-side (see derivePoliciesFromAllowlist).
   */
  stellarSigners?: Record<string, string[]>;
  /** Required when extras.allowedSplRecipients is set — per Solana chain key, the asset mints. */
  solanaMints?: Record<string, string[]>;
  /** Required. Per EVM chain key, the EIP-3009 token contracts; `{}` means no EIP-3009. */
  transferWithAuthorizationTokens: Record<string, string[]>;
  /**
   * Required. The agent's API user. Apply refuses any other non-root user that `cowswapHook.users`
   * does not list, since it would hold every settler ALLOW.
   */
  agentUser: { userId: string; userName: string };
  /**
   * Optional. Fenced API users on this wallet (the CoW Swap hook, a swap CLI) that sign CoW orders
   * and nothing else, and per EVM chain the token pairs they may order.
   */
  cowswapHook?: {
    users: Array<{ userId: string; userName: string }>;
    chains: Record<string, { pairs: Array<{ sell: string; buy: string }> }>;
  };
}

export function chainEntries(chains: Record<string, ChainCfg>): ChainEntry[] {
  return Object.entries(chains).map(([key, c]) => ({ key, kind: c.kind, chainId: c.chainId }));
}

async function buildSettlerPolicies(
  cfg: SettlerConfig,
  settlerEvmSelfAddress: string,
  cowswapHook: CowswapHookConfig | undefined,
): Promise<PolicyDefinition[]> {
  const out: PolicyDefinition[] = [];
  // Non-transaction signing: identity and EIP-3009 typed data, Solana ed25519 raw signing, the
  // KECCAK256 / NO_OP / SHA256, EIP-7702 and batch denies, and the CoW Swap hook user's fence.
  out.push(
    ...buildSettlerRawPayloadPolicies({
      chains: chainEntries(cfg.chains),
      transferWithAuthorizationTokens: cfg.transferWithAuthorizationTokens,
      evmAddress: settlerEvmSelfAddress,
      ...(cfg.stellarSigners ? { stellarSigners: cfg.stellarSigners } : {}),
      ...(cowswapHook ? { cowswapHook } : {}),
    }),
  );

  for (const [key, chain] of Object.entries(cfg.chains)) {
    const allow = cfg.allowlists[key];
    // A chain may be listed with NO allowlist entry when you only want extras/approveDeny on it
    // (e.g. Tron with just a fee cap + TRC-20 recipient allowlist). Skip the derived allow/deny
    // set for it; it still resolves its chainId for the extras/approveDeny blocks below.
    if (!allow) {
      console.log(`(chain "${key}" has no allowlists entry — emitting extras/approveDeny only)`);
      continue;
    }
    // The self-send nonce-burn is always from the settler's own EOA, so every EVM chain uses the
    // one address resolved from the sub-org's Turnkey wallet. Non-EVM chains never use it.
    const selfAddress = chain.kind === 'evm' ? settlerEvmSelfAddress : undefined;
    out.push(
      ...derivePoliciesFromAllowlist(toSigningPolicy(allow), chain.kind, {
        chainId: chain.chainId,
        ...(selfAddress ? { selfAddress } : {}),
      }),
    );
  }

  for (const [key, ad] of Object.entries(cfg.approveDeny?.evm ?? {})) {
    const chain = cfg.chains[key];
    if (!chain) throw new Error(`approveDeny.evm references unknown chain key "${key}".`);
    out.push(
      buildDenyApproveToNonAllowedSpenderEvm({
        chainId: chain.chainId,
        tokenContractsHex: ad.tokenContractsHex,
        allowedSpendersHex: ad.allowedSpendersHex,
      }),
    );
  }
  for (const [key, ad] of Object.entries(cfg.approveDeny?.tron ?? {})) {
    const chain = cfg.chains[key];
    if (!chain) throw new Error(`approveDeny.tron references unknown chain key "${key}".`);
    out.push(
      buildDenyApproveToNonAllowedSpenderTron({
        chainId: chain.chainId,
        tokenContractsBase58: ad.tokenContractsBase58,
        allowedSpendersHex: ad.allowedSpendersHex,
      }),
    );
  }

  if (cfg.extras) {
    const chainKeyToChainId: Record<string, string> = {};
    for (const [key, c] of Object.entries(cfg.chains)) chainKeyToChainId[key] = c.chainId;
    out.push(
      ...(await buildExtrasPolicies(cfg.extras, {
        chainKeyToChainId,
        solanaMintsByChainKey: cfg.solanaMints ?? {},
      })),
    );
  }

  return out;
}

/** What apply-policies emits for a settler: one policy per merged EVM family, to stay under Turnkey's limit. */
export async function buildSettlerPolicySet(
  cfg: SettlerConfig,
  settlerEvmSelfAddress: string,
  cowswapHook: CowswapHookConfig | undefined,
): Promise<PolicyDefinition[]> {
  return mergeEvmChainPolicies(
    dedupePolicies(await buildSettlerPolicies(cfg, settlerEvmSelfAddress, cowswapHook)),
  );
}
