// Sender sub-org Turnkey policy emitter.
//
// What the sender sub-org signs:
//   - secp256k1 accounts sign two EIP-712 / TIP-712 structs, each sent as `PAYLOAD_ENCODING_EIP712`
//     so the allow can bind the domain, the verifying contract and the message members:
//       - a Permit2 `PermitWitnessTransferFrom` authorizing a deposit into the escrow. `spender` is
//         bound because Permit2 leaves the transfer recipient unsigned; `witness.destination`
//         binds the payee.
//       - on a Quote API award, the escrow's `ReserveWitness`, which names the winning quote for
//         that deposit. It is bound to the escrow domain and the allowlisted escrows.
//   - The only transaction the EVM/Tron wallet signs is `approve(Permit2, ...)`; token movement
//     goes through Permit2 under the signed authorization.
//   - Optionally, per EVM chain (`originatorDeposit`), the wallet also signs `approve(escrow, amount)`
//     and `escrow.directDeposit(input)` transactions for an originator-executed direct deposit,
//     and, when enabled, `escrow.refundUnreserved(input)` to take back one never reserved.
//   - On Solana the sender signs raw ed25519 digests (the deposit's inner signature and an
//     award's reserve) and broadcasts only the escrow delegate create/revoke transactions. The
//     settler assembles and signs the deposit transaction.
//
// What it does NOT bound (see "What the sender set does NOT bind" in scripts/PROVISIONING.md):
//   - `permitted.amount`, `nonce`, `deadline` and `witness.depositRequestHash` are unbound, so a
//     stolen key can authorize deposits for the wallet's full balance into an allowlisted escrow.
//   - A reserve's `depositId`, `quoteHash`, `settler` and `sourceAmount` are unbound. The escrow
//     accepts it only from the deposit's reserver and charges `sourceAmount`, at most the permit's
//     (unbound) `permitted.amount`. With the sender's own account in `reservers`, as a Quote API
//     payer that is its own quote selector needs, the sender's key alone completes a deposit and
//     names its settler and charge. That deposit never reaches the gateway, and once reserved
//     only a release or refund signed by one of the chain's `releasers` ends it.
//   - The optional originator-deposit allows leave `nonce` and `witness.depositRequestHash` of a
//     directDeposit unbound, and cap each approve and each deposit but not their sum over time.
//   - The Solana account is not bounded against a stolen key. A Solana transaction signature is
//     raw ed25519 over the serialized message, so anyone holding the API key can produce one
//     through the raw-payload allow without calling signTransaction, which is where the
//     solana.tx.* policies below apply. They constrain honest software; bounding the balance on
//     this account, or moving it to its own sub-org, is the control that applies.
//   - The Solana deposit signature is raw ed25519 over a digest that already has the destination
//     hashed into it, so no field-level policy can reach the payee there.

import { createHash } from 'node:crypto';

import {
  EIP712_RAW_PAYLOAD_CONDITION,
  buildAllowSessionPresentationEip712Policy,
  buildAllowSessionPresentationTypedDataPolicy,
  buildAllowSignRawPayloadPolicy,
  buildAllowStellarRawPayloadPolicy,
  type PolicyDefinition,
} from './policies';

/** Canonical Uniswap Permit2, identical across every EVM chain (CREATE2 deterministic deploy). */
export const EVM_PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';

/** Tron Permit2 deployment addresses (per-network). */
export const TRON_PERMIT2 = {
  mainnet: 'TJhMXTHQHeQyMD7TcKQFqAePNgG4b31H9m',
  shasta: 'TPUqJPASUn1zLvbLBgRZ5pBYrx7WSe5ahp',
} as const;

/** ERC-20 / TRC-20 transfer/approve selectors (4-byte function signatures). */
const APPROVE_SELECTOR = '0x095ea7b3';

/**
 * Selector of `Escrow.directDeposit(DirectDepositInput)`, that is
 * `directDeposit((address,uint256,uint256,(bytes32,string,address,address)))`. Read from the
 * compiler-emitted ABI at contracts/evm/source/generated/abi/Escrow.json; sender-policies.test.ts
 * recomputes it from that file, so an ABI change fails there rather than denying every deposit.
 */
const DIRECT_DEPOSIT_SELECTOR = '0xf0028919';

/**
 * Selector of `Escrow.refundUnreserved(RefundUnreservedInput)`, that is
 * `refundUnreserved((bytes32,bytes32,bytes32,address,uint256,address,address))`. Read from the
 * same compiled ABI and recomputed from it in sender-policies.test.ts.
 */
const REFUND_UNRESERVED_SELECTOR = '0x9c52c24f';

/** The struct the sender signs. Anything else is a different authorization. */
const PERMIT2_PRIMARY_TYPE = 'PermitWitnessTransferFrom';

/** Permit2's EIP-712 domain carries no `version`, so a policy must not assert one. */
const PERMIT2_DOMAIN_NAME = 'Permit2';

/** The escrow's EIP-712 domain for every V3 witness, on EVM and Tron alike. */
export const ESCROW_DOMAIN_NAME = 'Escrow';
export const ESCROW_DOMAIN_VERSION = '3';

/** The award's reserve, signed by the deposit's reserver. */
const RESERVE_PRIMARY_TYPE = 'ReserveWitness';

/**
 * Tron's TIP-712 domain chain id, masked to 32 bits the way the TVM deposit encoder masks it, so
 * the policy always matches the domain the encoder signs.
 */
const TRON_TIP712_CHAIN_IDS: Record<string, number> = {
  mainnet: 728126428,
  shasta: 2494104990,
};

export function tronTip712ChainId(caip2: string, label = 'Sender extras'): number {
  const cluster = caip2.split(':')[1] ?? '';
  const id = Object.hasOwn(TRON_TIP712_CHAIN_IDS, cluster)
    ? TRON_TIP712_CHAIN_IDS[cluster]
    : undefined;
  if (id === undefined) {
    throw new Error(
      `${label}: unsupported Tron network "${caip2}". Known clusters: ` +
        `${Object.keys(TRON_TIP712_CHAIN_IDS).join(', ')}.`,
    );
  }
  return (id & 0xffffffff) >>> 0;
}

/**
 * Parse an `eip155:<id>` CAIP-2 into the integer form the policy engine compares against. Turnkey
 * re-parses the domain chainId, so a hex literal is refused at policy-create time with
 * `invalid comparison operation: 0 == 0x14a34`.
 */
export function evmNumericChainId(caip2: string, label = 'Sender extras'): number {
  const id = Number.parseInt(caip2.split(':')[1] ?? '', 10);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`${label}: chain id "${caip2}" is not a usable eip155 CAIP-2 identifier.`);
  }
  return id;
}

const lower = (a: string): string => a.toLowerCase();

/**
 * Reject an EVM address that is not 20 bytes of hex. A malformed literal still produces a valid
 * condition that matches nothing, denying every payment on that chain. The Tron path fails the
 * same way through decoding and checksum verification.
 */
export function assertEvmAddress(
  address: string,
  chainKey: string,
  label = 'Sender extras',
): string {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(
      `${label}: ${JSON.stringify(address)} on chain "${chainKey}" is not a 20-byte 0x hex ` +
        `address. A malformed literal matches nothing, which denies every payment on this chain.`,
    );
  }
  return address;
}

/**
 * The form a Tron address takes inside a TIP-712 message: 20-byte hex, 0x-prefixed, 0x41 network
 * byte stripped — what the TVM deposit encoder's `normalizeAddress` puts on the wire. Accepts
 * either spelling so one config list can serve both this and the base58 calldata policy, and so a
 * config that already holds the hex form is not silently re-encoded.
 */
export function toTronEvmHex(address: string, label = 'Sender extras'): string {
  if (address.startsWith('T')) return `0x${tronBase58ToEvmHex(address)}`;
  if (/^0x[0-9a-fA-F]{40}$/.test(address)) return lower(address);
  throw new Error(
    `${label}: Tron address ${JSON.stringify(address)} is neither a base58 (T…) address nor ` +
      `a 20-byte 0x hex address, so its TIP-712 message form cannot be derived.`,
  );
}

/** Addresses only. Every address-typed EIP-712 member reaches Turnkey already lowercased by the
 * encoder, so folding the literal to match is safe here. */
const quotedLower = (xs: readonly string[]): string => xs.map((x) => `'${lower(x)}'`).join(', ');

/**
 * Destination strings, byte-for-byte. NEVER fold these: the casing rule is per-segment, and on a
 * Solana destination the CAIP-2 reference, the SPL mint and the account are all base58, so one
 * blanket toLowerCase corrupts three segments at once into a value that matches nothing.
 *
 * A quote in the value would break out of the condition literal, so reject rather than escape —
 * no legitimate destination contains one, and the grammar has no escaping rules to get right.
 */
function quotedExact(xs: readonly string[], chainKey: string): string {
  for (const x of xs) {
    if (x.includes("'") || x.includes('\\')) {
      throw new Error(
        `Sender extras: destination ${JSON.stringify(x)} on chain "${chainKey}" contains a quote ` +
          `or backslash, which cannot appear in a policy condition literal.`,
      );
    }
    if (x.length === 0 || !x.includes('@')) {
      throw new Error(
        `Sender extras: destination ${JSON.stringify(x)} on chain "${chainKey}" is not a composed ` +
          `destination (<caip19-asset>@<account>). Build it with buildEscrowDestination.`,
      );
    }
    if (Buffer.byteLength(x, 'utf8') > MAX_DESTINATION_BYTES) {
      throw new Error(
        `Sender extras: destination ${JSON.stringify(x)} on chain "${chainKey}" is longer than ` +
          `${MAX_DESTINATION_BYTES} bytes, which the escrow rejects as DestinationTooLong, so no ` +
          `deposit could ever carry it.`,
      );
    }
  }
  return xs.map((x) => `'${x}'`).join(', ');
}

/** Mirrors MAX_DESTINATION_BYTES in Escrow.sol and the sender-auth bindings. */
const MAX_DESTINATION_BYTES = 256;

/**
 * Solana programs the sender's deposit tx legitimately touches. Atum's escrow program ID is
 * read from the operator's extras file (per-deployment); the rest are network constants.
 */
const SOLANA_STANDARD_PROGRAMS = [
  '11111111111111111111111111111111', // System
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', // SPL Token
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', // Token-2022
  'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', // Associated Token Account
  'ComputeBudget111111111111111111111111111111', // Compute Budget
  'Ed25519SigVerify111111111111111111111111111', // Ed25519 (inner signature verification)
];

/** Accept one program ID or several, and drop blanks and duplicates so the emitted allowlist has
 * each program exactly once in the order given. */
function solanaEscrowPrograms(value: string | readonly string[] | undefined): string[] {
  const raw = value === undefined ? [] : typeof value === 'string' ? [value] : value;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const id = typeof entry === 'string' ? entry.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export interface SenderExtras {
  /** "mainnet" or "testnet" — selects Tron Permit2 deployment. */
  readonly network: 'mainnet' | 'testnet';
  /** Per-chain ERC-20 token contracts the sender may approve. Lowercased before policy emit. */
  readonly allowedTokens: Readonly<Record<string, readonly string[]>>;
  /**
   * Escrow contracts the sender may name as Permit2 `spender` and sign an award's reserve for, per
   * chain key. REQUIRED for every EVM and Tron chain.
   *
   * Permit2 leaves the transfer recipient out of the signed struct, so `spender` IS the funds
   * destination: whoever is named here is who may pull the approved allowance. A sender that
   * binds nothing else must still bind this, which is why it throws rather than defaulting.
   */
  readonly escrows: Readonly<Record<string, readonly string[]>>;
  /**
   * Witness roles the sender may sign, per chain key: `quote_selector` and
   * `fulfillment_verifier.account` from `GET /v1/defaults`. Required for every EVM and Tron chain,
   * since either role controls funds at settlement.
   */
  readonly reservers?: Readonly<Record<string, readonly string[]>>;
  readonly releasers?: Readonly<Record<string, readonly string[]>>;
  /**
   * Payment destinations the sender may commit to, per chain key, as the composed plaintext
   * strings the deposit witness carries. Compose them with `buildEscrowDestination`, never by
   * hand: the escrow stores only `keccak256(bytes(destination))`, and casing is per-segment
   * (eip155 hex folds to lowercase, base58 segments keep their exact case), so a hand-typed entry
   * can match nothing and deny every payment on that chain.
   *
   * Required for every EVM and Tron chain. A chain the sender never pays on belongs out of
   * `chains:`, not here with an empty list.
   */
  readonly allowedDestinations: Readonly<Record<string, readonly string[]>>;
  /**
   * OPTIONAL, per EVM chain key: opt the sender into the originator-executed direct deposit, where
   * the wallet itself calls `approve(escrow, amount)` and then `escrow.directDeposit(input)`
   * instead of signing a Permit2 authorization. A chain without an entry here emits nothing new,
   * so existing configs produce the same policy set as before.
   *
   * Each chain emits ALLOWs on `SIGN_TRANSACTION_V2`: one for approve to a listed escrow on an
   * allowlisted token, and one `directDeposit` allow per ABI-encoded length of the destination
   * (named `... [<length>]`; see `originatorDepositAllows`). The listed escrows are independent of
   * `escrows`: the escrow that supports `directDeposit` may be a different deployment from the one
   * the Permit2 path names, and naming one here never adds it to the Permit2 `spender` list.
   *
   * `maxAmount` is REQUIRED: the cap, in token base units, on both the approve amount and the
   * deposit amount (one number per chain, whatever the token's decimals). The directDeposit allow
   * also binds the token, `reservers`, `releasers` and `allowedDestinations` of the same chain, so
   * those must be set for it, as the Permit2 allow already requires.
   *
   * `refundUnreserved: true` also emits `allowRefundUnreservedFromEscrow (<chain>)`, so the wallet
   * can take back a direct deposit that was never reserved. See `originatorDepositAllows`. It lists
   * the same escrows, so an escrow must stay listed while it holds unreserved deposits.
   */
  readonly originatorDeposit?: Readonly<
    Record<
      string,
      {
        readonly escrows: readonly string[];
        readonly maxAmount: string;
        readonly refundUnreserved?: boolean;
      }
    >
  >;
  /** Permit2 address, if an EVM deployment ever diverges from the canonical CREATE2 one. */
  readonly permit2?: string;
  /** Atum's Solana escrow program ID, or several of them. Required if Solana is in the chain map.
   * A list allows more than one escrow deployment at once, for example while the SPL delegate
   * (one slot per wallet and mint) is moved from one program to another mint by mint. */
  readonly solanaEscrowProgramId?: string | readonly string[];
  /**
   * The sender's Stellar account(s) per Stellar chain key, `G...` strkeys. REQUIRED when a Stellar
   * chain is listed: the Stellar ed25519 raw allow is scoped to them. Turnkey cannot parse a
   * Stellar transaction, so this scoping is all the server-side fence there is.
   */
  readonly stellarSigners?: Readonly<Record<string, readonly string[]>>;
  /** Lamports cap on native SOL moves. Defaults to 10,000,000 (0.01 SOL) ATA-rent headroom. */
  readonly solanaMaxNativeValue?: string;
  /** Per-EVM-chain gas/fee caps. */
  readonly evmCaps?: Readonly<
    Record<string, { readonly maxGasLimit?: number; readonly maxFeePerGasWei?: string }>
  >;
  /** Per-Tron-chain fee_limit cap (SUN). */
  readonly tronCaps?: Readonly<Record<string, { readonly maxFeeLimitSun?: string }>>;
  /**
   * DEPRECATED, OPTIONAL: the version 1 typed session presentation, which verifiers built from this
   * repository no longer accept. See `buildAllowSessionPresentationTypedDataPolicy`. Keep it only
   * while the key's signer moves to the EthereumEip712Signature2021 form
   * (`sessionPresentationEip712`), then remove it. Absent, nothing is emitted.
   */
  readonly sessionPresentation?: {
    readonly expectedDomain: string;
    readonly holders: readonly string[];
  };
  /**
   * OPTIONAL: let the wallet's key sign in to the authorization service, with the typed session
   * presentation (an EthereumEip712Signature2021 proof), as the listed holders in the environment
   * whose expected domain is given. A holder is the wallet's own `did:pkh:eip155` DID, on one chain
   * or several. `pin` is `full` by default; `fallback` pins the top level only and is for a sub-org
   * where the nested selectors do not evaluate. See
   * `buildAllowSessionPresentationEip712Policy`. Absent, nothing is emitted.
   */
  readonly sessionPresentationEip712?: {
    readonly expectedDomain: string;
    readonly holders: readonly string[];
    readonly pin?: 'full' | 'fallback';
  };
}

export interface ChainEntry {
  readonly key: string; // matches profile YAML's `chains:` keys (Ethereum, Arbitrum, ...)
  readonly kind: 'evm' | 'tron' | 'solana' | 'stellar';
  readonly chainId: string; // CAIP-2 — eip155:1, tron:mainnet, solana:..., stellar:testnet
}

/**
 * Emit Turnkey policy definitions for a sender sub-org given operator extras + the chain
 * registry. Pure function; no Turnkey calls.
 */
export function buildSenderPolicies(
  extras: SenderExtras,
  chains: readonly ChainEntry[],
): PolicyDefinition[] {
  const policies: PolicyDefinition[] = [];
  const permit2Evm = lower(extras.permit2 ?? EVM_PERMIT2);

  // A block for a chain that is not an EVM chain in this config would otherwise be ignored, and
  // the operator would believe a direct deposit was enabled when nothing was emitted.
  for (const key of Object.keys(extras.originatorDeposit ?? {})) {
    if (!chains.some((c) => c.key === key && c.kind === 'evm')) {
      throw new Error(
        `Sender extras: originatorDeposit names "${key}", which is not an EVM chain in this ` +
          `config, so it would emit nothing. Add the chain or remove the entry.`,
      );
    }
  }

  // The Permit2 authorization, bound field by field: the only raw-payload signature the sender's
  // secp256k1 accounts produce. PAYLOAD_ENCODING_EIP712 lets Turnkey parse the struct and expose
  // its domain and message members to the policy engine.
  for (const chain of chains) {
    if (chain.kind !== 'evm' && chain.kind !== 'tron') continue;
    policies.push(
      permit2TypedDataAllow(chain, extras, permit2Evm),
      reserveWitnessTypedDataAllow(chain, extras),
    );
  }

  // Solana's deposit and reserve signatures are raw ed25519 over a 32-byte digest, which needs
  // NOT_APPLICABLE.
  if (chains.some((c) => c.kind === 'solana')) {
    policies.push(buildAllowSignRawPayloadPolicy());
  }

  // Stellar: raw ed25519 over a transaction hash or a message, scoped to the sender's own account.
  const stellarChains = chains.filter((c) => c.kind === 'stellar');
  if (stellarChains.length > 0) {
    policies.push(
      buildAllowStellarRawPayloadPolicy({
        role: 'Sender extras',
        signers: stellarChains.flatMap((c) => extras.stellarSigners?.[c.key] ?? []),
        encodings: ['PAYLOAD_ENCODING_HEXADECIMAL', 'PAYLOAD_ENCODING_TEXT_UTF8'],
      }),
    );
    for (const c of stellarChains) {
      if ((extras.stellarSigners?.[c.key] ?? []).length === 0) {
        throw new Error(`Sender extras: Stellar chain "${c.key}" has no stellarSigners.`);
      }
    }
  }

  for (const chain of chains) {
    if (chain.kind === 'evm') {
      const evmChainId = parseInt(chain.chainId.split(':')[1]!, 10);
      const tokens = extras.allowedTokens[chain.key]?.map((t) => t.toLowerCase()) ?? [];
      if (tokens.length === 0) {
        throw new Error(
          `Sender extras: chain "${chain.key}" has no allowedTokens. Add at least one ERC-20 ` +
            `contract address the sender's wallet is permitted to approve, or remove this chain.`,
        );
      }
      const tokenList = tokens.map((t) => `'${t}'`).join(', ');
      // Decode the `spender` argument of approve(address,uint256) from calldata. Selector lives
      // at data[0..10]; the address arg is 32-byte left-padded at data[10..74], with the actual
      // 20-byte address occupying data[34..74], compared to Permit2 (lowercased, no 0x prefix).
      // Uses the same Permit2 address, including any override, as the typed-data allow.
      const permit2Lower = permit2Evm.replace(/^0x/, '');
      policies.push({
        policyName: `allowApproveToPermit2 (${chain.chainId})`,
        effect: 'EFFECT_ALLOW',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `eth.tx.chain_id == ${evmChainId} && ` +
          `eth.tx.to in [${tokenList}] && ` +
          `eth.tx.data[0..10] == '${APPROVE_SELECTOR}' && ` +
          `eth.tx.data[34..74] == '${permit2Lower}'`,
        notes:
          'Allows ERC-20 approve(Permit2, amount) on allowlisted token contracts. Permit2 is ' +
          'the only legitimate approve spender for the sender flow.',
      });

      policies.push(...originatorDepositAllows(chain, evmChainId, tokenList, extras));

      // Native value defense: sender never sends ETH. Default cap = 0 (deny any non-zero).
      policies.push({
        policyName: `denyNonZeroValue (${chain.chainId})`,
        effect: 'EFFECT_DENY',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `eth.tx.chain_id == ${evmChainId} && eth.tx.value > 0`,
        notes: 'Sender flow never moves native ETH; deny any non-zero value.',
      });

      const caps = extras.evmCaps?.[chain.key];
      if (caps?.maxGasLimit != null) {
        policies.push({
          policyName: `maxGasLimit (${chain.chainId})`,
          effect: 'EFFECT_DENY',
          condition:
            `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
            `eth.tx.chain_id == ${evmChainId} && eth.tx.gas > ${caps.maxGasLimit}`,
          notes: 'Gas DoS defense.',
        });
      }
      if (caps?.maxFeePerGasWei != null) {
        policies.push({
          policyName: `maxFeePerGasWei (${chain.chainId})`,
          effect: 'EFFECT_DENY',
          condition:
            `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
            `eth.tx.chain_id == ${evmChainId} && ` +
            `(eth.tx.max_fee_per_gas > ${caps.maxFeePerGasWei} || eth.tx.gas_price > ${caps.maxFeePerGasWei})`,
          notes: 'Fee DoS defense (covers EIP-1559 and legacy).',
        });
      }
    }

    if (chain.kind === 'tron') {
      const permit2 = TRON_PERMIT2[extras.network === 'mainnet' ? 'mainnet' : 'shasta'];
      const tokens = extras.allowedTokens[chain.key]?.map((t) => t) ?? [];
      if (tokens.length === 0) {
        throw new Error(
          `Sender extras: Tron chain "${chain.key}" has no allowedTokens. Add at least one ` +
            `TRC-20 contract base58 address the sender may approve, or remove this chain.`,
        );
      }
      const tokenList = tokens.map((t) => `'${t}'`).join(', ');
      // Tron's `data` field is hex without 0x prefix. selector = data[0..8]; approve spender
      // address sits at data[32..72] as a 20-byte hex segment (no 0x41 prefix — Permit2's TVM
      // address normalized to EVM-hex form). The protocol's sender-auth check normalizes the
      // spender the same way, so we compare against the same normalization.
      const permit2Hex = tronBase58ToEvmHex(permit2);
      policies.push({
        policyName: `allowApproveToPermit2 (${chain.chainId})`,
        effect: 'EFFECT_ALLOW',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `tron.tx.contract.all(c, c.contract_address in [${tokenList}] && ` +
          `c.data[0..8] == '${APPROVE_SELECTOR.replace(/^0x/, '')}' && ` +
          `c.data[32..72] == '${permit2Hex}')`,
        notes: 'Allows TRC-20 approve(Permit2, amount) on allowlisted token contracts.',
      });

      // Native value defense for Tron contracts: sender never sends TRX.
      policies.push({
        policyName: `denyNonZeroAmount (${chain.chainId})`,
        effect: 'EFFECT_DENY',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `tron.tx.contract.any(c, c.amount > 0)`,
        notes: 'Sender flow never moves native TRX; deny any non-zero amount.',
      });

      const caps = extras.tronCaps?.[chain.key];
      if (caps?.maxFeeLimitSun != null) {
        policies.push({
          policyName: `maxFeeLimitSun (${chain.chainId})`,
          effect: 'EFFECT_DENY',
          condition:
            `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
            `tron.tx.fee_limit > ${caps.maxFeeLimitSun}`,
          notes: 'Tron bandwidth/energy DoS defense.',
        });
      }
    }

    if (chain.kind === 'solana') {
      const escrowPrograms = solanaEscrowPrograms(extras.solanaEscrowProgramId);
      if (escrowPrograms.length === 0) {
        throw new Error(
          `Sender extras includes Solana chain but no solanaEscrowProgramId. Set it to Atum's ` +
            `escrow program ID for this deployment, or to a list of them.`,
        );
      }
      const allowed = [...SOLANA_STANDARD_PROGRAMS, ...escrowPrograms];
      const list = allowed.map((p) => `'${p}'`).join(', ');
      policies.push({
        policyName: `allowedPrograms (${chain.chainId})`,
        effect: 'EFFECT_ALLOW',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `solana.tx.instructions.all(i, i.program_key in [${list}])`,
        notes:
          'Sender Solana deposit txs invoke ComputeBudget + Ed25519Program + Atum escrow only.',
      });

      // allowedPrograms alone does not bound WHAT the allowlisted programs do. Since System and
      // SPL Token are allowlisted, a top-level System.transfer (SOL drain) or SPL transfer (token
      // drain) would otherwise pass. A sender's deposit moves tokens only via escrow CPI and needs
      // just ATA-rent lamports, so cap native SOL and deny every top-level SPL transfer.
      const solCap = extras.solanaMaxNativeValue ?? '10000000';
      policies.push({
        policyName: `maxNativeValue (${chain.chainId})`,
        effect: 'EFFECT_DENY',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `solana.tx.transfers.any(t, t.amount > ${solCap})`,
        notes: 'Caps native SOL (lamports); default 10,000,000 (0.01 SOL) ATA-rent headroom.',
      });
      policies.push({
        policyName: `denySplTransfers (${chain.chainId})`,
        effect: 'EFFECT_DENY',
        condition:
          `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && ` +
          `solana.tx.spl_transfers.any(t, !(t.to in []))`,
        notes: 'Denies all top-level SPL transfers; the sender moves tokens only via escrow CPI.',
      });
    }
  }

  if (extras.sessionPresentation !== undefined) {
    policies.push(buildAllowSessionPresentationTypedDataPolicy(extras.sessionPresentation));
  }
  if (extras.sessionPresentationEip712 !== undefined) {
    policies.push(buildAllowSessionPresentationEip712Policy(extras.sessionPresentationEip712));
  }

  // Every raw-signing mode the sender does not use. Denies are evaluated ahead of allows, so
  // these hold even if an allow above is widened.
  policies.push(...typedDataOnlyRawSigningDenies('sender'));

  return policies;
}

/** The escrows a chain's typed data may name. Required for every EVM and Tron chain. */
function requiredEscrows(chain: ChainEntry, extras: SenderExtras): readonly string[] {
  const escrows = extras.escrows?.[chain.key] ?? [];
  if (escrows.length === 0) {
    throw new Error(
      `Sender extras: chain "${chain.key}" has no escrows. Permit2 leaves the transfer recipient ` +
        `out of the signed struct, so the escrow named as \`spender\` is the funds destination and ` +
        `must be bound. Read it from the gateway's GET ` +
        `/v1/defaults?chain_id=${chain.chainId} (escrow_contract).`,
    );
  }
  return escrows;
}

/**
 * What every typed-data allow on a chain derives the same way: the domain chain id and the form an
 * address takes in the struct.
 */
function typedDataChain(chain: ChainEntry, extras: SenderExtras) {
  // Tron's TIP-712 shares the EIP-712 wire format, so one condition shape covers both. What
  // differs is the domain: Tron masks its chain id to 32 bits and carries addresses as the
  // EVM-hex form of their base58, matching what the encoders put on the wire.
  const isTron = chain.kind === 'tron';
  // Both Tron domain values must come from the same cluster: `extras.network` selects the Permit2
  // deployment and the CAIP-2 selects the chain id. A mismatched pairing would match no signature
  // the runtime produces, so it is refused.
  const tronCluster = isTron ? (chain.chainId.split(':')[1] ?? '') : '';
  if (isTron) {
    const expected = extras.network === 'mainnet' ? 'mainnet' : 'shasta';
    if (tronCluster !== expected) {
      throw new Error(
        `Sender extras: network "${extras.network}" selects the ${expected} Permit2 deployment, ` +
          `but chain "${chain.key}" is "${chain.chainId}". The domain would carry one cluster's ` +
          `Permit2 with another's chain id, which matches no signature the runtime produces.`,
      );
    }
  }
  const chainIdValue = isTron ? tronTip712ChainId(chain.chainId) : evmNumericChainId(chain.chainId);

  // Address MEMBERS of the struct are hex on both chains. Tron carries base58 on-chain but the
  // TIP-712 message is built with the 0x41 prefix stripped, so a base58 literal here would match
  // nothing — the same list feeds the calldata policy below, where base58 IS what appears.
  const addr = (xs: readonly string[]): string =>
    quotedLower(xs.map((x) => (isTron ? toTronEvmHex(x) : assertEvmAddress(x, chain.key))));

  return { isTron, tronCluster, chainIdValue, addr };
}

/**
 * The per-chain Permit2 typed-data ALLOW: the sender's deposit authorization, with the
 * domain, `spender`, token, witness roles and destination pinned to the deployment's values.
 */
function permit2TypedDataAllow(
  chain: ChainEntry,
  extras: SenderExtras,
  permit2Evm: string,
): PolicyDefinition {
  const escrowsRaw = requiredEscrows(chain, extras);
  const { isTron, tronCluster, chainIdValue, addr } = typedDataChain(chain, extras);
  const permit2 = isTron
    ? `0x${tronBase58ToEvmHex(TRON_PERMIT2[tronCluster as keyof typeof TRON_PERMIT2])}`
    : permit2Evm;

  // Asserted here as well as in the approve policy, so the token clause can never be dropped.
  const tokens = extras.allowedTokens[chain.key] ?? [];
  if (tokens.length === 0) {
    throw new Error(
      `Sender extras: chain "${chain.key}" has no allowedTokens, so the typed-data allow would ` +
        `not bind which token the permit moves.`,
    );
  }
  const tokenClause = ` && eth.eip_712.message['permitted']['token'] in [${addr(tokens)}]`;

  // Both roles control funds at settlement. An empty list throws rather than dropping the clause.
  const reservers = extras.reservers?.[chain.key] ?? [];
  const releasers = extras.releasers?.[chain.key] ?? [];
  for (const [role, vals, field] of [
    ['reservers', reservers, 'quote_selector'],
    ['releasers', releasers, 'fulfillment_verifier.account'],
  ] as const) {
    if (vals.length === 0) {
      throw new Error(
        `Sender extras: chain "${chain.key}" has no ${role}. Both witness roles act at settlement, ` +
          `so this policy set binds them. Read it from the gateway's GET ` +
          `/v1/defaults?chain_id=${chain.chainId} (${field}).`,
      );
    }
  }
  const reserverClause = ` && eth.eip_712.message['witness']['reserver'] in [${addr(reservers)}]`;
  const releaserClause = ` && eth.eip_712.message['witness']['releaser'] in [${addr(releasers)}]`;

  // The payee, carried in plaintext in the deposit witness.
  const destinations = extras.allowedDestinations?.[chain.key] ?? [];
  if (destinations.length === 0) {
    throw new Error(
      `Sender extras: chain "${chain.key}" has no allowedDestinations. They bind the payee a ` +
        `deposit may name. Compose each entry with buildEscrowDestination, or remove the chain.`,
    );
  }
  const destinationClause = ` && eth.eip_712.message['witness']['destination'] in [${quotedExact(destinations, chain.key)}]`;

  return {
    policyName: `allowPermit2DepositTypedData (${chain.chainId})`,
    effect: 'EFFECT_ALLOW',
    condition:
      `${EIP712_RAW_PAYLOAD_CONDITION} && ` +
      `eth.eip_712.primary_type == '${PERMIT2_PRIMARY_TYPE}' && ` +
      `eth.eip_712.domain.name == '${PERMIT2_DOMAIN_NAME}' && ` +
      `eth.eip_712.domain.verifying_contract == '${permit2}' && ` +
      `eth.eip_712.domain.chain_id == ${chainIdValue} && ` +
      `eth.eip_712.message['spender'] in [${addr(escrowsRaw)}]` +
      tokenClause +
      reserverClause +
      releaserClause +
      destinationClause,
    notes:
      "The sender's deposit authorization: a Permit2 deposit authorization into an " +
      'allowlisted escrow, for an allowlisted token, committing to an allowlisted destination.',
  };
}

/**
 * The per-chain reserve typed-data ALLOW: the award's `ReserveWitness` under the escrow domain, on
 * an allowlisted escrow. It names the settler and charge of the deposit it completes.
 */
function reserveWitnessTypedDataAllow(chain: ChainEntry, extras: SenderExtras): PolicyDefinition {
  const escrows = requiredEscrows(chain, extras);
  const { chainIdValue, addr } = typedDataChain(chain, extras);
  return {
    policyName: `allowReserveWitnessTypedData (${chain.chainId})`,
    effect: 'EFFECT_ALLOW',
    condition:
      `${EIP712_RAW_PAYLOAD_CONDITION} && ` +
      `eth.eip_712.primary_type == '${RESERVE_PRIMARY_TYPE}' && ` +
      `eth.eip_712.domain.name == '${ESCROW_DOMAIN_NAME}' && ` +
      `eth.eip_712.domain.version == '${ESCROW_DOMAIN_VERSION}' && ` +
      `eth.eip_712.domain.chain_id == ${chainIdValue} && ` +
      `eth.eip_712.domain.verifying_contract in [${addr(escrows)}]`,
    notes:
      "An award's reserve on an allowlisted escrow: names the settler and charge of a " +
      'deposit.',
  };
}

/**
 * Calldata layout of the two transactions the originator-deposit allows match, as string indexes
 * into `eth.tx.data` (`0x` + hex, so the selector is [0..10] and word k is [10+64k..74+64k]).
 *
 * approve(address,uint256) is all static: word 0 the spender, word 1 the amount.
 *
 * directDeposit(DirectDepositInput) is not: the input tuple holds a tuple that holds a string. The
 * ABI places each dynamic member behind an offset the CALLER chooses, and the escrow decodes
 * through those offsets, so a slice at a fixed index binds the field only if the offsets that lead
 * to it are pinned too. The allow therefore pins all three offsets to the canonical encoding
 * (input at 0x20, witness at 0x80 inside it, destination at 0x80 inside that) before it reads any
 * member. With those pinned the layout below is the only layout the decoder can read.
 * sender-policies.test.ts encodes real calldata with the compiled ABI and checks every index.
 */
const APPROVE_SPENDER = [34, 74] as const; // address in the low 20 bytes of word 0
const APPROVE_AMOUNT = [74, 138] as const; // word 1
const DD_INPUT_OFFSET = [10, 74] as const; // word 0: offset of `input`, must be 0x20
const DD_TOKEN = [98, 138] as const; // input.token, address in the low 20 bytes of its word
const DD_AMOUNT = [138, 202] as const; // input.amount
const DD_WITNESS_OFFSET = [266, 330] as const; // input.depositWitness offset, must be 0x80
const DD_DESTINATION_OFFSET = [394, 458] as const; // witness.destination offset, must be 0x80
const DD_RESERVER = [482, 522] as const; // witness.reserver
const DD_RELEASER = [546, 586] as const; // witness.releaser
const DD_DESTINATION_START = 586; // destination length word, then its bytes padded to 32

const wordHex = (n: bigint): string => n.toString(16).padStart(64, '0');
const slice = (r: readonly [number, number]): string => `eth.tx.data[${r[0]}..${r[1]}]`;

/**
 * `maxAmount`, the per-chain cap in token base units, as a positive integer that fits a uint256.
 * Refused rather than coerced: a cap that silently became 0 or NaN would deny every deposit, and
 * one that silently became huge would cap nothing.
 */
function parseMaxAmount(value: unknown, chainKey: string): bigint {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    throw new Error(
      `Sender extras: originatorDeposit for chain "${chainKey}" needs maxAmount as a positive ` +
        `decimal integer string in token base units (for example '100000000' for 100 of a 6-decimal ` +
        `token), got ${typeof value === 'string' ? JSON.stringify(value) : String(value)}. Without it the approve amount would be uncapped.`,
    );
  }
  const n = BigInt(value);
  if (n >= 1n << 256n) {
    throw new Error(
      `Sender extras: originatorDeposit.maxAmount ${value} on chain "${chainKey}" does not fit a uint256.`,
    );
  }
  return n;
}

/**
 * A condition clause that is true exactly when the uint256 word at `range` is <= `cap`.
 *
 * The policy language has no numeric comparison on calldata (slices are strings, and strings
 * compare only with == and !=), so the comparison is done digit by digit on the 64-hex-digit word:
 * the word is <= cap iff it equals cap, or it shares cap's leading digits and has a smaller digit
 * at the first place they differ. Each such place is one disjunct. A short word, or one that is not
 * lowercase hex, matches none of them, and an ALLOW that matches nothing signs nothing.
 */
function hexAtMost(range: readonly [number, number], cap: bigint): string {
  const hex = wordHex(cap);
  const start = range[0];
  const parts = [`${slice(range)} == '${hex}'`];
  for (let i = 0; i < 64; i++) {
    const d = parseInt(hex[i]!, 16);
    if (d === 0) continue;
    const smaller = Array.from({ length: d }, (_, k) => `'${k.toString(16)}'`).join(', ');
    const digit = `eth.tx.data[${start + i}..${start + i + 1}] in [${smaller}]`;
    parts.push(
      i === 0
        ? `(${digit})`
        : `(eth.tx.data[${start}..${start + i}] == '${hex.slice(0, i)}' && ${digit})`,
    );
  }
  return `(${parts.join(' || ')})`;
}

/**
 * The ALLOWs of an originator-executed direct deposit on one EVM chain, or none when the chain has
 * no `originatorDeposit` entry: `allowApproveToEscrow (<chain>)`, and one
 * `allowDirectDepositToEscrow (<chain>) [<n>]` per distinct ABI-encoded length of an allowlisted
 * destination, where n is the calldata length in hex chars (`0x` included) of a canonical call.
 * Replacing the former single, unsuffixed `allowDirectDepositToEscrow (<chain>)` leaves that policy
 * stale in an already-applied sub-org. It matches nothing the buckets do not also match, since it
 * only ever matched calldata at least as long as its longest destination, but it is dead weight and
 * should be pruned.
 *
 * They are built like `allowApproveToPermit2`: same activity and chain id, same allowed-token list
 * on `eth.tx.to`, and the spender sliced from calldata at data[34..74]. The zero-native-value DENY
 * and the gas and fee caps are emitted by the caller for the chain, are DENYs, and so apply to both.
 *
 * What the two allows bind:
 *   approve         the token (`to`), the spender (a listed escrow), the amount (<= maxAmount)
 *   directDeposit   the escrow (`to`), the token, the amount (<= maxAmount), `witness.reserver`,
 *                   `witness.releaser` and `witness.destination` (the same lists the Permit2
 *                   allow binds), with the three ABI offsets pinned so those slices are the fields
 * Left unbound: `nonce`, `witness.depositRequestHash` and any bytes AFTER the destination. The
 * language has no calldata length test (an out-of-range slice is an error, which cannot be told from
 * a mismatch), so the length is only bounded below: a policy cannot match a call shorter than its
 * destination slice end. The escrow's calldata decoder ignores bytes past the decoded input, so
 * trailing bytes cannot change what is deposited. See PROVISIONING.md.
 *
 * Why the roles and destination must be bound. `reserve` needs the reserver's signature over the
 * settler that is paid, and `release` needs the releaser's, both checked against the addresses in
 * the deposit's witness (Escrow.sol `_verifyReserveSignature`, EscrowReserveLib.reserve,
 * `_consumeActiveDeposit`). A `directDeposit` that named reserver and releaser accounts the key
 * holder controls would let them reserve and release the funds to themselves.
 *
 * Why slices and not `contract_call_args`: that needs a Smart Contract Interface uploaded per
 * contract, and extras-policies.ts records that it does not reliably fire (a clause that errors
 * does not deny). Every clause here is on the ALLOW, which fails closed when it errors.
 */
function originatorDepositAllows(
  chain: ChainEntry,
  evmChainId: number,
  tokenList: string,
  extras: SenderExtras,
): PolicyDefinition[] {
  const entry = extras.originatorDeposit?.[chain.key];
  if (entry === undefined) return [];

  const listed = entry.escrows ?? [];
  if (listed.length === 0) {
    throw new Error(
      `Sender extras: originatorDeposit for chain "${chain.key}" has no escrows. An allow that ` +
        `names no escrow would match nothing, or tempt a wider one; remove the entry instead.`,
    );
  }
  const maxAmount = parseMaxAmount(entry.maxAmount, chain.key);
  // The direct-deposit escrows are their own list, not a subset of `escrows`: the escrow that
  // supports `directDeposit` can be a different deployment from the one the Permit2 path (and the
  // gateway's /v1/defaults) names. They are validated, lowercased and deduped here and nowhere else
  // read, so naming one cannot widen the Permit2 `spender` list, which stays exactly `escrows`.
  const escrows = [...new Set(listed.map((e) => lower(assertEvmAddress(e, chain.key))))];

  // The deposit allow reads the roles and the payee from the same lists the Permit2 allow binds,
  // so the two paths cannot disagree about who may act at settlement. Empty lists throw, as there.
  const roles = (
    [
      ['reservers', extras.reservers?.[chain.key] ?? []],
      ['releasers', extras.releasers?.[chain.key] ?? []],
    ] as const
  ).map(([name, vals]) => {
    if (vals.length === 0) {
      throw new Error(
        `Sender extras: originatorDeposit on chain "${chain.key}" needs ${name} for the same chain: ` +
          `directDeposit carries the role in calldata, and an unbound ${name.slice(0, -1)} could ` +
          `be an account the key holder controls.`,
      );
    }
    return [...new Set(vals.map((v) => lower(assertEvmAddress(v, chain.key)).replace(/^0x/, '')))];
  });
  const [reservers, releasers] = roles as [string[], string[]];
  const destinations = extras.allowedDestinations?.[chain.key] ?? [];
  if (destinations.length === 0) {
    throw new Error(
      `Sender extras: originatorDeposit on chain "${chain.key}" needs allowedDestinations for the ` +
        `same chain: directDeposit carries the payee in calldata.`,
    );
  }
  quotedExact(destinations, chain.key); // same validation as the Permit2 allow: quote, '@', length
  // One bucket per ABI-encoded length of the destination region. A slice that runs past the end of
  // `eth.tx.data` is an evaluation error, and an ALLOW that errors does not match, so a single
  // policy that ORed slices of different ends could never match a call shorter than its longest
  // alternative (measured on staging-testnet: only calldata of 970 hex chars matched an allow whose
  // alternatives ended at 842, 906 and 970). Inside a bucket every destination has the same end, so
  // every slice of the policy is in range for exactly the calls it is meant to match.
  const buckets = new Map<number, string[]>();
  for (const d of new Set(destinations)) {
    const bytes = Buffer.from(d, 'utf8');
    const padded = bytes.toString('hex').padEnd(Math.ceil(bytes.length / 32) * 64, '0');
    const tail = wordHex(BigInt(bytes.length)) + padded;
    const end = DD_DESTINATION_START + tail.length;
    buckets.set(end, [...(buckets.get(end) ?? []), tail]);
  }

  const base = `activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2' && eth.tx.chain_id == ${evmChainId}`;
  const list = (xs: readonly string[]): string => xs.map((x) => `'${x}'`).join(', ');
  const noPrefix = (xs: readonly string[]): string[] => xs.map((e) => e.replace(/^0x/, ''));
  const tokensNoPrefix = tokenList.replace(/'0x/g, "'");
  if (entry.refundUnreserved !== undefined && typeof entry.refundUnreserved !== 'boolean') {
    throw new Error(
      `Sender extras: originatorDeposit.refundUnreserved on chain "${chain.key}" must be true or ` +
        `false, got ${JSON.stringify(entry.refundUnreserved)}.`,
    );
  }
  // refundUnreserved pays the deposit back to msg.sender, the depositor, and only while it is not
  // reserved, so the escrow and the selector are all it needs. Binding the token or the roles would
  // strand a deposit made before one of those lists changed.
  const refund: PolicyDefinition[] = entry.refundUnreserved
    ? [
        {
          policyName: `allowRefundUnreservedFromEscrow (${chain.chainId})`,
          effect: 'EFFECT_ALLOW',
          condition:
            `${base} && ` +
            `eth.tx.to in [${list(escrows)}] && ` +
            `eth.tx.data[0..10] == '${REFUND_UNRESERVED_SELECTOR}'`,
          notes:
            'Allows escrow.refundUnreserved(input) on the listed escrows only, so the sender can ' +
            'take back its own direct deposit that was never reserved. The escrow pays the ' +
            'depositor only.',
        },
      ]
    : [];
  return [
    {
      policyName: `allowApproveToEscrow (${chain.chainId})`,
      effect: 'EFFECT_ALLOW',
      condition:
        `${base} && ` +
        `eth.tx.to in [${tokenList}] && ` +
        `eth.tx.data[0..10] == '${APPROVE_SELECTOR}' && ` +
        `${slice(APPROVE_SPENDER)} in [${list(noPrefix(escrows))}] && ` +
        hexAtMost(APPROVE_AMOUNT, maxAmount),
      notes:
        'Allows ERC-20 approve(escrow, amount) on allowlisted token contracts, for the listed ' +
        `escrows only and for an amount of at most ${maxAmount} base units, so the sender can ` +
        'fund an originator-executed direct deposit.',
    },
    ...[...buckets.entries()]
      .sort(([x], [y]) => x - y)
      .map(([end, tails]): PolicyDefinition => ({
        // The bucket's name is its calldata length in hex chars (`0x` included): the length of a
        // canonical call, which is also where its destination slice ends.
        policyName: `allowDirectDepositToEscrow (${chain.chainId}) [${end}]`,
        effect: 'EFFECT_ALLOW',
        condition:
          `${base} && ` +
          `eth.tx.to in [${list(escrows)}] && ` +
          `eth.tx.data[0..10] == '${DIRECT_DEPOSIT_SELECTOR}' && ` +
          `${slice(DD_INPUT_OFFSET)} == '${wordHex(0x20n)}' && ` +
          `${slice(DD_WITNESS_OFFSET)} == '${wordHex(0x80n)}' && ` +
          `${slice(DD_DESTINATION_OFFSET)} == '${wordHex(0x80n)}' && ` +
          `${slice(DD_TOKEN)} in [${tokensNoPrefix}] && ` +
          `${hexAtMost(DD_AMOUNT, maxAmount)} && ` +
          `${slice(DD_RESERVER)} in [${list(reservers)}] && ` +
          `${slice(DD_RELEASER)} in [${list(releasers)}] && ` +
          `eth.tx.data[${DD_DESTINATION_START}..${end}] in [${list(tails)}]`,
        notes:
          'Allows escrow.directDeposit(input) on the listed escrows only, for an allowlisted ' +
          `token, an amount of at most ${maxAmount} base units, an allowlisted reserver and ` +
          `releaser and one of ${tails.length} allowlisted destinations whose encoding ends at ` +
          `${end}. nonce, depositRequestHash and any bytes after the destination are not bound.`,
      })),
    ...refund,
  ];
}

/**
 * Convert a Tron base58check address to its EVM-hex form (20 bytes, no 0x prefix, no 0x41
 * network byte). Mirrors the protocol's Tron-to-EVM address normalization so the policy
 * condition compares against the same form the calldata carries.
 *
 * Tron base58check encodes: [0x41 (1B)] || [20B address] || [4B checksum]. The middle 20 bytes
 * are the EVM-equivalent address. We decode inline (no `tronweb` dep) and verify the 4-byte
 * checksum, throwing on a mismatch so a mistyped address cannot silently map to a different one.
 */
export function tronBase58ToEvmHex(b58: string): string {
  const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let bn = 0n;
  for (const c of b58) {
    const idx = ALPHABET.indexOf(c);
    if (idx < 0) throw new Error(`Invalid base58 character in Tron address: ${c}`);
    bn = bn * 58n + BigInt(idx);
  }
  // Convert bigint -> bytes (big-endian), pad to 25 bytes (1 prefix + 20 addr + 4 checksum).
  const bytes: number[] = [];
  while (bn > 0n) {
    bytes.unshift(Number(bn & 0xffn));
    bn >>= 8n;
  }
  // Handle leading '1' chars in base58 -> leading zero bytes.
  for (const c of b58) {
    if (c === '1') bytes.unshift(0);
    else break;
  }
  while (bytes.length < 25) bytes.unshift(0);
  if (bytes.length !== 25) {
    throw new Error(`Tron address ${b58} decoded to ${bytes.length} bytes; expected 25.`);
  }
  // Verify the trailing 4-byte base58check checksum (double-SHA256 over the 21-byte
  // prefix+address). Without this a mistyped address that still decodes to 25 bytes with a
  // 0x41 prefix would silently yield a different, unintended recipient hex.
  const checksum = createHash('sha256')
    .update(
      createHash('sha256')
        .update(Buffer.from(bytes.slice(0, 21)))
        .digest(),
    )
    .digest()
    .subarray(0, 4);
  if (!checksum.equals(Buffer.from(bytes.slice(21, 25)))) {
    throw new Error(`Tron address ${b58} failed base58check checksum verification.`);
  }
  if (bytes[0] !== 0x41) {
    throw new Error(
      `Tron address ${b58} has prefix byte 0x${bytes[0]!.toString(16)}; expected 0x41.`,
    );
  }
  return bytes
    .slice(1, 21)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * The raw-signing denies for a role whose secp256k1 accounts sign typed data only (sender,
 * verifier and settler). Shared so a hardening lands on every such role at once. `role` only fills the notes,
 * which apply-policies does not compare, so the conditions stay byte-identical across roles.
 *
 * KECCAK256 signs a caller-supplied preimage, and `0x1901 || domainSeparator || hashStruct` is one,
 * so allowing it would produce typed-data signatures without evaluating any `eth.eip_712.*`
 * condition. NO_OP signs a caller-chosen digest as-is. No role uses SHA256.
 */
export function typedDataOnlyRawSigningDenies(role: string): PolicyDefinition[] {
  return [
    {
      policyName: 'denyNonTypedDataHashFunctions',
      effect: 'EFFECT_DENY',
      condition:
        `activity.type in ['ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2', 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'] && ` +
        `activity.params.hash_function in ['HASH_FUNCTION_NO_OP', 'HASH_FUNCTION_SHA256', 'HASH_FUNCTION_KECCAK256']`,
      notes:
        'NO_OP signs a caller-chosen digest as-is; KECCAK256 signs a caller-chosen preimage, which ' +
        'reproduces any EIP-712 digest and bypasses every typed-data condition.',
    },
    {
      // A 7702 authorization delegates the EOA's execution to a contract, after which no
      // typed-data or eth.tx.* policy applies.
      policyName: 'denyAccountDelegationEncoding',
      effect: 'EFFECT_DENY',
      condition:
        `activity.type in ['ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2', 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'] && ` +
        `activity.params.encoding == 'PAYLOAD_ENCODING_EIP7702_AUTHORIZATION'`,
      notes: `One signature would delegate the ${role} EOA to an attacker contract.`,
    },
    {
      // The batch form sets `encoding` once but carries an ARRAY of payloads, and the
      // `eth.eip_712.message[...]` conditions bind only one of them.
      policyName: 'denyBatchRawPayloads',
      effect: 'EFFECT_DENY',
      condition: `activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'`,
      notes:
        'Message conditions bind one payload of a batch, so a second could ride along unbound.',
    },
  ];
}
