import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Interface, TypedDataEncoder, keccak256, toUtf8Bytes } from 'ethers';
import { describe, expect, it } from 'vitest';

import { buildEscrowDestination, buildReserveMessage } from '@atum-labs/payment-request-sender-auth';

import {
  SESSION_PRESENTATION_EIP712_DOMAIN_VERSION,
  SESSION_PRESENTATION_EIP712_PRIMARY_TYPE,
  SESSION_PRESENTATION_VERIFYING_CONTRACT,
  assertSessionHoldersAreSigner,
  buildAllowSessionPresentationEip712Policy,
  buildAllowSessionPresentationTypedDataPolicy,
  sessionHolderAccount,
} from './policies';
import {
  TRON_PERMIT2,
  buildSenderPolicies,
  tronBase58ToEvmHex,
  tronTip712ChainId,
} from './sender-policies';

const ESCROW = '0xA61a0C025943Aa79B73D8D07E3aDbEe1873738b4';
const RESERVER = '0xd0f080E23F95571D26eEb1FAD24a5F3d66835195';
const RELEASER = '0x27050EE47befC43F4dF7807a7AA8073039e5fa89';
const PAYEE = '0xc0ffee254729296a45a3885639ac7e10f9d54979';
const TRON_ESCROW = 'TFsgzfpVixWBCHEaHUsXtwe6ebVqTgbRYg';
const TRON_ACCOUNT = 'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs';

describe('tronBase58ToEvmHex', () => {
  it('decodes a valid Tron base58check address to its 20-byte EVM hex form', () => {
    // Both Permit2 constants are the addresses buildSenderPolicies actually feeds this
    // function, so this doubles as a guard that the checksum check does not reject them.
    expect(tronBase58ToEvmHex(TRON_PERMIT2.mainnet)).toBe(
      '5fb997996f0ebf9fbe4013aa5cfa1991654a06d8',
    );
    expect(tronBase58ToEvmHex(TRON_PERMIT2.shasta)).toBe(
      '9433ffaad19a9aaff9ec184b879dd23ba5a6553d',
    );
    expect(tronBase58ToEvmHex(TRON_ESCROW)).toBe(
      '40c5a066175440cf577b80431d0ac8936212caa9',
    );
  });

  it('rejects a mistyped address whose base58check checksum no longer matches', () => {
    // TRON_PERMIT2.shasta with its final character changed (h -> q). It still decodes to
    // 25 bytes with a 0x41 prefix, so it passes the length/prefix guards and fails only the
    // checksum check — exactly the typo case a shape-only regex would let through.
    expect(() => tronBase58ToEvmHex('TPUqJPASUn1zLvbLBgRZ5pBYrx7WSe5ahq')).toThrow(
      /checksum/,
    );
  });

  it('rejects a string containing a non-base58 character', () => {
    expect(() => tronBase58ToEvmHex('TPUqJPASUn1zLvbLBgRZ5pBYrx7WSe50ahp')).toThrow(
      /Invalid base58 character/,
    );
  });
});

describe('buildSenderPolicies Solana escrow programs', () => {
  const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
  const chains = [{ key: 'Solana', kind: 'solana' as const, chainId: SOLANA }];
  const extras = (solanaEscrowProgramId: string | readonly string[]) => ({
    network: 'mainnet' as const,
    allowedTokens: {},
    solanaEscrowProgramId,
  });
  const allowlist = (solanaEscrowProgramId: string | readonly string[]) =>
    buildSenderPolicies(extras(solanaEscrowProgramId), chains).find(
      (p) => p.policyName === `allowedPrograms (${SOLANA})`,
    )!.condition;

  it('allows a single program ID given as a bare string', () => {
    const cond = allowlist('AAAAescrow');
    expect(cond).toContain("'AAAAescrow'");
  });

  it('allows every program ID in a list, so one policy can cover two escrow deployments', () => {
    const cond = allowlist(['OLDescrow', 'NEWescrow']);
    expect(cond).toContain("'OLDescrow'");
    expect(cond).toContain("'NEWescrow'");
  });

  it('keeps the standard programs alongside the escrow list', () => {
    const cond = allowlist(['OLDescrow', 'NEWescrow']);
    expect(cond).toContain("'ComputeBudget111111111111111111111111111111'");
    expect(cond).toContain("'Ed25519SigVerify111111111111111111111111111'");
  });

  it('emits a repeated or blank entry exactly once', () => {
    const cond = allowlist(['DUPescrow', ' DUPescrow ', '', 'DUPescrow']);
    expect(cond.match(/'DUPescrow'/g)).toHaveLength(1);
    expect(cond).not.toContain("''");
  });

  it('throws when Solana is in the chain map but the list is empty', () => {
    expect(() => buildSenderPolicies(extras([]), chains)).toThrow(/no solanaEscrowProgramId/);
  });
});

describe('buildSenderPolicies Permit2 typed-data allow', () => {
  const BASE = 'eip155:8453';
  const TRON = 'tron:shasta';
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  // Composed through the SAME function the payer signs through, not transcribed. That is the
  // point of the test: it pins the emitted literal to the producer, so a change to the casing
  // rule breaks here instead of silently denying every payment in production. The Solana one is
  // here on purpose — a Base-to-Solana payment is an EVM-source deposit whose witness carries a
  // base58 destination, and base58 is where folding does the damage.
  const DEST_EVM = buildEscrowDestination(`eip155:8453/erc20:${USDC}`, PAYEE);
  const DEST_SOL = buildEscrowDestination(
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/spl:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  );

  const chains = [{ key: 'Base', kind: 'evm' as const, chainId: BASE }];
  const extras = (over: Record<string, unknown> = {}) => ({
    network: 'mainnet' as const,
    allowedTokens: { Base: [USDC] },
    escrows: { Base: [ESCROW] },
    allowedDestinations: { Base: [DEST_EVM, DEST_SOL] },
    reservers: { Base: [RESERVER] },
    releasers: { Base: [RELEASER] },
    ...over,
  });
  const allow = (over: Record<string, unknown> = {}) =>
    buildSenderPolicies(extras(over) as never, chains).find(
      (p) => p.policyName === `allowPermit2DepositTypedData (${BASE})`,
    )!;

  it('scopes the allow to typed data, which is what makes the field conditions readable', () => {
    const c = allow().condition;
    expect(c).toContain("activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2'");
    expect(c).toContain("activity.params.encoding == 'PAYLOAD_ENCODING_EIP712'");
    expect(c).toContain("activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE'");
    // The batch form is never allowed: message conditions bind only one of its payloads.
    expect(c).not.toContain('ACTIVITY_TYPE_SIGN_RAW_PAYLOADS');
  });

  it('pins the struct and the Permit2 domain', () => {
    const c = allow().condition;
    expect(c).toContain("eth.eip_712.primary_type == 'PermitWitnessTransferFrom'");
    expect(c).toContain("eth.eip_712.domain.name == 'Permit2'");
    expect(c).toContain(
      "eth.eip_712.domain.verifying_contract == '0x000000000022d473030f116ddee9f6b43ac78ba3'",
    );
    // Integer, not the hex string ethers puts on the wire — Turnkey re-parses it and refuses
    // the hex form at policy-create time.
    expect(c).toContain('eth.eip_712.domain.chain_id == 8453');
  });

  it('pins the exact EVM condition, so a dropped or reordered clause fails here', () => {
    const p = allow();
    expect(p.effect).toBe('EFFECT_ALLOW');
    expect(p.condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && " +
        "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' && " +
        "activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' && " +
        "eth.eip_712.primary_type == 'PermitWitnessTransferFrom' && " +
        "eth.eip_712.domain.name == 'Permit2' && " +
        "eth.eip_712.domain.verifying_contract == '0x000000000022d473030f116ddee9f6b43ac78ba3' && " +
        'eth.eip_712.domain.chain_id == 8453 && ' +
        "eth.eip_712.message['spender'] in ['0xa61a0c025943aa79b73d8d07e3adbee1873738b4'] && " +
        "eth.eip_712.message['permitted']['token'] in ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'] && " +
        "eth.eip_712.message['witness']['reserver'] in ['0xd0f080e23f95571d26eeb1fad24a5f3d66835195'] && " +
        "eth.eip_712.message['witness']['releaser'] in ['0x27050ee47befc43f4df7807a7aa8073039e5fa89'] && " +
        `eth.eip_712.message['witness']['destination'] in ['${DEST_EVM}', '${DEST_SOL}']`,
    );
  });

  it('binds spender, which is the funds destination Permit2 leaves unsigned', () => {
    expect(allow().condition).toContain(
      `eth.eip_712.message['spender'] in ['${ESCROW.toLowerCase()}']`,
    );
  });

  it('throws when a chain has no escrow, rather than emitting an unbound allow', () => {
    expect(() => allow({ escrows: {} })).toThrow(/no escrows/);
  });

  it('binds the destination byte-for-byte, preserving base58 case', () => {
    const c = allow().condition;
    expect(c).toContain(`eth.eip_712.message['witness']['destination'] in ['${DEST_EVM}', '${DEST_SOL}']`);
    // The whole failure mode this guards: lowercasing a Solana destination corrupts its CAIP-2
    // reference, its mint and its account at once, producing a value that matches nothing.
    expect(c).toContain('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  });

  it('throws when a chain has no destinations', () => {
    expect(() => allow({ allowedDestinations: {} })).toThrow(/no allowedDestinations/);
  });

  it('rejects a destination that is not composed, or that would break out of the literal', () => {
    expect(() => allow({ allowedDestinations: { Base: ['0xc0ffee'] } })).toThrow(/not a composed/);
    expect(() => allow({ allowedDestinations: { Base: [`${DEST_EVM}'`] } })).toThrow(/quote/);
    const tooLong = `eip155:8453/erc20:${USDC}@0x${'a'.repeat(250)}`;
    expect(() => allow({ allowedDestinations: { Base: [tooLong] } })).toThrow(/longer than/);
  });

  it('binds both witness roles, and refuses to emit an allow that leaves either unbound', () => {
    const c = allow().condition;
    expect(c).toContain(`eth.eip_712.message['witness']['reserver'] in ['${RESERVER.toLowerCase()}']`);
    expect(c).toContain(`eth.eip_712.message['witness']['releaser'] in ['${RELEASER.toLowerCase()}']`);
    // Silently dropping the clause would leave the settlement-diversion hole open behind a
    // policy set that looks complete, so an empty list is an error rather than a wider allow.
    expect(() => allow({ reservers: {} })).toThrow(/no reservers/);
    expect(() => allow({ releasers: {} })).toThrow(/no releasers/);
  });

  it('binds the permitted token', () => {
    expect(allow().condition).toContain(
      `eth.eip_712.message['permitted']['token'] in ['${USDC.toLowerCase()}']`,
    );
  });

  it('uses the Tron Permit2 deployment and its masked TIP-712 chain id', () => {
    const policies = buildSenderPolicies(
      {
        network: 'testnet',
        allowedTokens: { Tron: [TRON_ACCOUNT] },
        // Base58 on purpose: the emitter must convert these to the TIP-712 message form while
        // the calldata policy keeps the base58 spelling.
        escrows: { Tron: [TRON_ESCROW] },
        allowedDestinations: { Tron: [DEST_EVM] },
        reservers: { Tron: [RESERVER] },
        releasers: { Tron: [RELEASER] },
      } as never,
      [{ key: 'Tron', kind: 'tron' as const, chainId: TRON }],
    );
    const c = policies.find((p) => p.policyName === `allowPermit2DepositTypedData (${TRON})`)!.condition;
    expect(c).toContain(`eth.eip_712.domain.verifying_contract == '0x${tronBase58ToEvmHex(TRON_PERMIT2.shasta)}'`);
    expect(c).toContain('eth.eip_712.domain.chain_id == 2494104990');
    // Address MEMBERS are hex on Tron: the TIP-712 message strips the 0x41 prefix. A base58
    // literal here would match nothing, while the calldata policy below still needs base58.
    const tokenHex = tronBase58ToEvmHex(TRON_ACCOUNT);
    expect(c).toContain(`eth.eip_712.message['permitted']['token'] in ['0x${tokenHex}']`);
    expect(c).not.toContain(TRON_ACCOUNT);
    // A base58 spender is converted too, not just the token.
    expect(c).toContain(
      `eth.eip_712.message['spender'] in ['0x${tronBase58ToEvmHex(TRON_ESCROW)}']`,
    );
    // …while the calldata policy still matches the base58 contract address on the wire.
    const approve = policies.find((p) => p.policyName === `allowApproveToPermit2 (${TRON})`)!;
    expect(approve.condition).toContain(`'${TRON_ACCOUNT}'`);
  });

  it('rejects a Tron address that is neither base58 nor 20-byte hex', () => {
    expect(() =>
      buildSenderPolicies(
        {
          network: 'testnet',
          allowedTokens: { Tron: ['not-an-address'] },
          escrows: { Tron: [ESCROW] },
          allowedDestinations: { Tron: [DEST_EVM] },
          reservers: { Tron: [RESERVER] },
          releasers: { Tron: [RELEASER] },
        } as never,
        [{ key: 'Tron', kind: 'tron' as const, chainId: TRON }],
      ),
    ).toThrow(/neither a base58/);
  });

  it('refuses a Tron cluster that disagrees with the configured network', () => {
    // The two Tron domain values come from different places: the Permit2 deployment from
    // `network`, the chain id from the CAIP-2. Pairing them across clusters emits a domain no
    // signature can match, so it is refused rather than emitted.
    expect(() =>
      buildSenderPolicies({ ...extras(), network: 'testnet' } as never, [
        { key: 'Base', kind: 'tron' as const, chainId: 'tron:mainnet' },
      ]),
    ).toThrow(/selects the shasta Permit2 deployment/);
    expect(() =>
      buildSenderPolicies(extras() as never, [
        { key: 'Base', kind: 'tron' as const, chainId: 'tron:nile' },
      ]),
    ).toThrow(/is "tron:nile"/);
  });

  it('maps both known Tron clusters to their masked TIP-712 chain id', () => {
    expect(tronTip712ChainId('tron:mainnet')).toBe(728126428);
    expect(tronTip712ChainId('tron:shasta')).toBe(2494104990);
    expect(() => tronTip712ChainId('tron:nile')).toThrow(/unsupported Tron network/);
  });

  it('measures the destination cap in UTF-8 bytes, not characters', () => {
    // The escrow's DestinationTooLong check counts bytes, so a multibyte string can sit under the
    // character count and still be unredeemable.
    const multibyte = `eip155:8453/erc20:${USDC}@${'é'.repeat(120)}`;
    expect(multibyte.length).toBeLessThan(256);
    expect(() => allow({ allowedDestinations: { Base: [multibyte] } })).toThrow(/longer than/);
  });

  it('honours a non-canonical Permit2 in BOTH the permit and the approve policy', () => {
    // Half-honouring it would produce a sub-org that can sign a permit for an address it is not
    // allowed to approve.
    const alt = '0x00000000000000000000000000000000000ca11e';
    const policies = buildSenderPolicies(extras({ permit2: alt }) as never, chains);
    expect(
      policies.find((p) => p.policyName === `allowPermit2DepositTypedData (${BASE})`)!.condition,
    ).toContain(`eth.eip_712.domain.verifying_contract == '${alt}'`);
    expect(
      policies.find((p) => p.policyName === `allowApproveToPermit2 (${BASE})`)!.condition,
    ).toContain(`eth.tx.data[34..74] == '${alt.replace(/^0x/, '')}'`);
  });
});

describe('buildSenderPolicies reserve-witness typed-data allow', () => {
  const BASE = 'eip155:84532';
  const TRON = 'tron:shasta';
  const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
  const ESCROW_2 = '0x0f875601504c9179562506afa34b2d084268869b';
  const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
  const DEST = buildEscrowDestination(`eip155:84532/erc20:${USDC}`, PAYEE);
  const extras = {
    network: 'testnet' as const,
    allowedTokens: { Base: [USDC], Tron: [TRON_ACCOUNT] },
    escrows: { Base: [ESCROW], Tron: [TRON_ESCROW] },
    allowedDestinations: { Base: [DEST], Tron: [DEST] },
    reservers: { Base: [RESERVER], Tron: [TRON_ACCOUNT] },
    releasers: { Base: [RELEASER], Tron: [TRON_ACCOUNT] },
    solanaEscrowProgramId: 'AAAAescrow',
  };
  const chains = [
    { key: 'Base', kind: 'evm' as const, chainId: BASE },
    { key: 'Tron', kind: 'tron' as const, chainId: TRON },
    { key: 'Solana', kind: 'solana' as const, chainId: SOLANA },
  ];
  const reserveAllow = (chainId: string, over: Record<string, unknown> = {}) =>
    buildSenderPolicies({ ...extras, ...over } as never, chains).find(
      (p) => p.policyName === `allowReserveWitnessTypedData (${chainId})`,
    );

  it('emits one reserve allow per EVM and Tron chain and none for Solana', () => {
    const names = buildSenderPolicies(extras as never, chains)
      .map((p) => p.policyName)
      .filter((n) => n.startsWith('allowReserveWitnessTypedData'));
    expect(names).toEqual([
      `allowReserveWitnessTypedData (${BASE})`,
      `allowReserveWitnessTypedData (${TRON})`,
    ]);
  });

  it('pins the exact EVM condition', () => {
    const p = reserveAllow(BASE)!;
    expect(p.effect).toBe('EFFECT_ALLOW');
    expect(p.condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && " +
        "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' && " +
        "activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' && " +
        "eth.eip_712.primary_type == 'ReserveWitness' && " +
        "eth.eip_712.domain.name == 'Escrow' && " +
        "eth.eip_712.domain.version == '3' && " +
        'eth.eip_712.domain.chain_id == 84532 && ' +
        `eth.eip_712.domain.verifying_contract in ['${ESCROW.toLowerCase()}']`,
    );
  });

  it('pins the exact Tron condition: masked chain id, escrow in hex', () => {
    expect(reserveAllow(TRON)!.condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && " +
        "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' && " +
        "activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' && " +
        "eth.eip_712.primary_type == 'ReserveWitness' && " +
        "eth.eip_712.domain.name == 'Escrow' && " +
        "eth.eip_712.domain.version == '3' && " +
        'eth.eip_712.domain.chain_id == 2494104990 && ' +
        `eth.eip_712.domain.verifying_contract in ['0x${tronBase58ToEvmHex(TRON_ESCROW)}']`,
    );
  });

  // Built by the same function the award signs through, so a domain drift in either encoder
  // breaks here instead of refusing every award.
  it.each([
    [BASE, ESCROW, RESERVER],
    [TRON, TRON_ESCROW, TRON_ACCOUNT],
  ])('binds the domain the award reserve carries on %s', (network, escrowContract, settler) => {
    const prehash = JSON.parse(
      buildReserveMessage({
        network,
        escrowContract,
        depositId: '0x' + '11'.repeat(32),
        quoteHash: '0x' + '22'.repeat(32),
        settler,
        sourceAmount: '1000000',
      }).message_prehash,
    ) as {
      primaryType: string;
      domain: { name: string; version: string; chainId: string; verifyingContract: string };
    };
    const c = reserveAllow(network)!.condition;
    expect(c).toContain(`eth.eip_712.primary_type == '${prehash.primaryType}'`);
    expect(c).toContain(`eth.eip_712.domain.name == '${prehash.domain.name}'`);
    expect(c).toContain(`eth.eip_712.domain.version == '${prehash.domain.version}'`);
    expect(c).toContain(`eth.eip_712.domain.chain_id == ${BigInt(prehash.domain.chainId)}`);
    expect(c).toContain(
      `eth.eip_712.domain.verifying_contract in ['${prehash.domain.verifyingContract.toLowerCase()}']`,
    );
  });

  it('lists every configured escrow as a verifying contract', () => {
    expect(reserveAllow(BASE, { escrows: { Base: [ESCROW, ESCROW_2], Tron: [TRON_ESCROW] } })!.condition).toContain(
      `eth.eip_712.domain.verifying_contract in ['${ESCROW.toLowerCase()}', '${ESCROW_2}']`,
    );
  });
});

describe('buildSenderPolicies raw-signing denies', () => {
  const SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
  const build = (chains: { key: string; kind: 'evm' | 'tron' | 'solana'; chainId: string }[]) =>
    buildSenderPolicies(
      {
        network: 'mainnet',
        allowedTokens: {},
        escrows: {},
        allowedDestinations: {},
        solanaEscrowProgramId: 'AAAAescrow',
      } as never,
      chains,
    );
  const solanaOnly = () => build([{ key: 'Solana', kind: 'solana', chainId: SOLANA }]);

  it('denies KECCAK256, the sign-any-preimage path that reproduces an EIP-712 digest', () => {
    const p = solanaOnly().find((x) => x.policyName === 'denyNonTypedDataHashFunctions')!;
    expect(p.effect).toBe('EFFECT_DENY');
    expect(p.condition).toContain('HASH_FUNCTION_KECCAK256');
    expect(p.condition).toContain('HASH_FUNCTION_NO_OP');
    expect(p.condition).toContain('HASH_FUNCTION_SHA256');
  });

  it('denies the 7702 encoding, a one-signature account takeover', () => {
    const p = solanaOnly().find((x) => x.policyName === 'denyAccountDelegationEncoding')!;
    expect(p.effect).toBe('EFFECT_DENY');
    expect(p.condition).toContain('PAYLOAD_ENCODING_EIP7702_AUTHORIZATION');
  });

  it('denies the batch raw-payload form', () => {
    const p = solanaOnly().find((x) => x.policyName === 'denyBatchRawPayloads')!;
    expect(p.effect).toBe('EFFECT_DENY');
    expect(p.condition).toBe("activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'");
  });

  it('allows raw ed25519 signing only when the sub-org actually holds a Solana chain', () => {
    const p = solanaOnly().find((x) => x.policyName === 'allowEd25519RawPayload')!;
    expect(p.effect).toBe('EFFECT_ALLOW');
    expect(p.condition).toContain("activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE'");
    expect(p.condition).toContain('PAYLOAD_ENCODING_HEXADECIMAL');

    const noSolana = build([]);
    expect(noSolana.find((x) => x.policyName === 'allowEd25519RawPayload')).toBeUndefined();
  });

  it('no longer emits the blanket raw-payload allow', () => {
    expect(solanaOnly().find((x) => x.policyName === 'allowSignRawPayload')).toBeUndefined();
  });
});

describe('typedDataOnlyRawSigningDenies', () => {
  // The live sender sub-orgs carry these exact conditions. apply-policies compares name, effect and
  // condition, so any change here is drift that forces --update on every sender sub-org.
  const LIVE_SENDER_DENIES = [
    [
      'denyNonTypedDataHashFunctions',
      "activity.type in ['ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2', 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'] && activity.params.hash_function in ['HASH_FUNCTION_NO_OP', 'HASH_FUNCTION_SHA256', 'HASH_FUNCTION_KECCAK256']",
    ],
    [
      'denyAccountDelegationEncoding',
      "activity.type in ['ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2', 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'] && activity.params.encoding == 'PAYLOAD_ENCODING_EIP7702_AUTHORIZATION'",
    ],
    ['denyBatchRawPayloads', "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOADS'"],
  ];

  it('keeps the sender set byte-identical to what is live', () => {
    const emitted = buildSenderPolicies(
      { network: 'mainnet', allowedTokens: {}, solanaEscrowProgramId: 'AAAAescrow' },
      [{ key: 'Solana', kind: 'solana', chainId: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }],
    );
    for (const [name, condition] of LIVE_SENDER_DENIES) {
      const p = emitted.find((x) => x.policyName === name);
      expect(p?.effect).toBe('EFFECT_DENY');
      expect(p?.condition).toBe(condition);
    }
  });
});

describe('buildSenderPolicies originator-deposit block', () => {
  const BASE = 'eip155:8453';
  const MODERATO = 'eip155:42431';
  const ESCROW = '0xA61a0C025943Aa79B73D8D07E3aDbEe1873738b4';
  const ESCROW_2 = '0x2db35C05D04F8bB21C602735C4FA9eEc932c2536';
  // The escrow the Permit2 path names on Moderato: a different deployment that has no directDeposit.
  const OLD_ESCROW = '0x0f875601504c9179562506afa34b2d084268869b';
  const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
  const TOKEN_2 = '0x20c0000000000000000000000000000000000001';
  const RESERVER = '0xd0f080E23F95571D26eEb1FAD24a5F3d66835195';
  const RELEASER = '0x27050EE47befC43F4dF7807a7AA8073039e5fa89';
  const ATTACKER = '0xbad0000000000000000000000000000000000bad';
  const MAX = '100000000'; // 100 of a 6-decimal token
  const DEST = buildEscrowDestination(
    `eip155:8453/erc20:${USDC}`,
    '0xc0ffee254729296a45a3885639ac7e10f9d54979',
  );
  const DEST_LONG = buildEscrowDestination(
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/spl:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
  );
  const chains = [
    { key: 'Base', kind: 'evm' as const, chainId: BASE },
    { key: 'Moderato', kind: 'evm' as const, chainId: MODERATO },
  ];
  const extras = (over: Record<string, unknown> = {}) => ({
    network: 'testnet' as const,
    allowedTokens: { Base: [USDC], Moderato: [TOKEN_2] },
    escrows: { Base: [ESCROW], Moderato: [OLD_ESCROW] },
    allowedDestinations: { Base: [DEST], Moderato: [DEST, DEST_LONG] },
    reservers: { Base: [RESERVER], Moderato: [RESERVER] },
    releasers: { Base: [RELEASER], Moderato: [RELEASER] },
    evmCaps: {
      Base: { maxGasLimit: 200000, maxFeePerGasWei: '100000000000' },
      Moderato: { maxGasLimit: 200000, maxFeePerGasWei: '100000000000' },
    },
    ...over,
  });
  const block = (over: Record<string, unknown> = {}) => ({
    originatorDeposit: { Moderato: { escrows: [ESCROW_2], maxAmount: MAX, ...over } },
  });
  const build = (over: Record<string, unknown> = {}) =>
    buildSenderPolicies(extras(over) as never, chains);
  const named = (policies: { policyName: string }[], name: string) =>
    policies.filter((p) => p.policyName === name);
  // The deposit allow is one policy per ABI-encoded destination length, named by the calldata length
  // in hex chars (`0x` included) of a canonical call, which is where its destination slice ends.
  const callLength = (destination: string): number => dd0({ destination }).length;
  const bucketName = (id: string, destination: string): string =>
    `allowDirectDepositToEscrow (${id}) [${callLength(destination)}]`;
  const approveAllow = (over: Record<string, unknown> = {}) =>
    named(build(block(over)), `allowApproveToEscrow (${MODERATO})`)[0]!;
  const depositAllows = (
    over: Record<string, unknown> = {},
    extraOver: Record<string, unknown> = {},
  ) =>
    build({ ...block(over), ...extraOver }).filter((p) =>
      p.policyName.startsWith(`allowDirectDepositToEscrow (${MODERATO})`),
    );
  const depositAllow = (over: Record<string, unknown> = {}) => depositAllows(over)[0]!;

  // A small evaluator for exactly the grammar the two allows emit, so a condition is tested
  // against real calldata instead of by comparing strings. Every group is parenthesised in the
  // emitted text, which is what makes JavaScript's precedence agree with Turnkey's equal one.
  //
  // It models Turnkey's measured behaviour for a slice past the end of `eth.tx.data`: an evaluation
  // error, and `&&`/`||` do not short-circuit, so ANY out-of-range slice anywhere in a condition
  // makes the whole ALLOW fail to match, whatever the other clauses say. (JavaScript's own
  // String.slice would truncate silently and hide exactly that.)
  const evaluate = (
    condition: string,
    env: { to: string; data: string; chainId?: number },
  ): boolean => {
    for (const m of condition.matchAll(/eth\.tx\.data\[(\d+)\.\.(\d+)\]/g)) {
      if (Number(m[2]) > env.data.length) return false;
    }
    const js = condition
      .replace(/activity\.type == '[A-Z_0-9]+'/g, 'true')
      .replace(/eth\.tx\.chain_id == (\d+)/g, (_m, n) => String(env.chainId === Number(n)))
      .replace(/eth\.tx\.data\[(\d+)\.\.(\d+)\]/g, (_m, a, b) => `DATA.slice(${a}, ${b})`)
      .replace(/eth\.tx\.to/g, 'TO')
      .replace(/ in \[([^\]]*)\]/g, '.__in([$1])')
      .replace(/ == /g, ' === ');
    // eslint-disable-next-line no-new-func
    return new Function(
      'DATA',
      'TO',
      `String.prototype.__in = function (xs) { return xs.includes(String(this)); };
       return Boolean(${js});`,
    )(env.data, env.to) as boolean;
  };

  const iface = new Interface(
    JSON.parse(
      readFileSync(
        resolve(__dirname, '../../../../../../contracts/evm/source/generated/abi/Escrow.json'),
        'utf8',
      ),
    ),
  );
  const depositInput = (over: Partial<Record<string, unknown>> = {}) => ({
    token: TOKEN_2,
    amount: 5_000_000n,
    nonce: 7n,
    depositWitness: {
      depositRequestHash: '0x' + '11'.repeat(32),
      destination: DEST,
      reserver: RESERVER,
      releaser: RELEASER,
    },
    ...over,
  });
  const dd = (over: Partial<Record<string, unknown>> = {}) =>
    iface.encodeFunctionData('directDeposit', [depositInput(over)]);
  const dd0 = (o: { destination: string }) =>
    dd({ depositWitness: { ...depositInput().depositWitness, destination: o.destination } });
  const approveData = (spender: string, amount: bigint) =>
    new Interface(['function approve(address,uint256)']).encodeFunctionData('approve', [
      spender,
      amount,
    ]);
  // An ALLOW matches when any of the chain's allows matches (and no deny does; the denies are
  // exercised separately), so a deposit is ok when any bucket policy accepts it.
  const okDeposit = (data: string, to = ESCROW_2.toLowerCase(), chainId = 42431) =>
    depositAllows().some((p) => evaluate(p.condition, { to, data, chainId }));
  const okApprove = (data: string, to = TOKEN_2, allow = approveAllow()) =>
    evaluate(allow.condition, { to, data, chainId: 42431 });

  it('emits the same policy set as before when the block is absent, empty or undefined', () => {
    // Captured from protocol main at 4e66e72 (after #15), before this change, for one EVM chain with both caps. A hash of
    // the whole definition list (names, effects, conditions and notes, in order) is what "byte
    // identical" means for what apply-policies compares and creates.
    const again = (originatorDeposit?: Record<string, never>) =>
      buildSenderPolicies(
        {
          network: 'mainnet',
          allowedTokens: { Base: [USDC] },
          escrows: { Base: [ESCROW] },
          allowedDestinations: { Base: [DEST] },
          reservers: { Base: [RESERVER] },
          releasers: { Base: [RELEASER] },
          evmCaps: { Base: { maxGasLimit: 200000, maxFeePerGasWei: '100000000000' } },
          originatorDeposit,
        },
        [chains[0]!],
      );
    const baseline = again(undefined);
    expect(baseline.map((p) => p.policyName)).toEqual([
      'allowPermit2DepositTypedData (eip155:8453)',
      'allowReserveWitnessTypedData (eip155:8453)',
      'allowApproveToPermit2 (eip155:8453)',
      'denyNonZeroValue (eip155:8453)',
      'maxGasLimit (eip155:8453)',
      'maxFeePerGasWei (eip155:8453)',
      'denyNonTypedDataHashFunctions',
      'denyAccountDelegationEncoding',
      'denyBatchRawPayloads',
    ]);
    expect(createHash('sha256').update(JSON.stringify(baseline)).digest('hex')).toBe(
      'e9fd02595861034a79333a8b7c5e36303a4eb84b3e3bbe6cc6f0f10ad36952b0',
    );
    expect(again({})).toEqual(baseline);
  });

  it('emits the approve allow and one deposit allow per destination length for a listed chain, and nothing for another', () => {
    const base = build();
    const withBlock = build(block());
    const added = withBlock.filter((p) => !base.some((b) => b.policyName === p.policyName));
    // DEST (EVM asset) and DEST_LONG (Solana asset) encode to different lengths: two buckets.
    expect(callLength(DEST)).not.toBe(callLength(DEST_LONG));
    expect(added.map((p) => p.policyName).sort()).toEqual(
      [
        `allowApproveToEscrow (${MODERATO})`,
        bucketName(MODERATO, DEST),
        bucketName(MODERATO, DEST_LONG),
      ].sort(),
    );
    expect(added.every((p) => p.effect === 'EFFECT_ALLOW')).toBe(true);
    // Everything that was there is still there, unchanged, so Base gets nothing.
    for (const b of base) expect(withBlock).toContainEqual(b);
    expect(withBlock).toHaveLength(base.length + 3);
    expect(withBlock.filter((p) => /Escrow \(eip155:8453\)/.test(p.policyName))).toHaveLength(0);
  });

  describe('deposit allows, one per destination length', () => {
    const TRON_DEST = buildEscrowDestination(
      'tron:shasta/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
      'TTCpkXtmeMwQhfQPVW8oCqMpRrxZ3xdyD4',
    );
    const three = { allowedDestinations: { Base: [DEST], Moderato: [DEST, DEST_LONG, TRON_DEST] } };

    it('names each policy by its calldata length and gives each only its own destinations', () => {
      const lens = [DEST, DEST_LONG, TRON_DEST].map(callLength);
      expect(new Set(lens).size).toBe(3);
      const set = depositAllows({}, three);
      expect(set.map((p) => p.policyName)).toEqual(
        [...lens]
          .sort((x, y) => x - y)
          .map((n) => `allowDirectDepositToEscrow (${MODERATO}) [${n}]`),
      );
      for (const p of set) {
        const end = Number(/\[(\d+)\]$/.exec(p.policyName)![1]);
        // Every destination slice in the policy ends exactly at its name, and is a single slice.
        const ends = [...p.condition.matchAll(/eth\.tx\.data\[586\.\.(\d+)\]/g)].map((m) =>
          Number(m[1]),
        );
        expect(ends).toEqual([end]);
      }
      expect(new Set(set.map((p) => p.policyName)).size).toBe(set.length);
    });

    it('groups destinations of the same length into one policy', () => {
      const SAME_LENGTH = DEST.slice(0, -1) + (DEST.endsWith('9') ? '8' : '9');
      expect(callLength(SAME_LENGTH)).toBe(callLength(DEST));
      const set = depositAllows(
        {},
        { allowedDestinations: { Base: [DEST], Moderato: [DEST, SAME_LENGTH] } },
      );
      expect(set).toHaveLength(1);
      expect(set[0]!.policyName).toBe(bucketName(MODERATO, DEST));
    });

    it('matches the canonical call of every bucket, each in the policy of its own length', () => {
      for (const d of [DEST, DEST_LONG, TRON_DEST]) {
        const data = dd0({ destination: d });
        const matching = depositAllows({}, three).filter((p) =>
          evaluate(p.condition, { to: ESCROW_2.toLowerCase(), data, chainId: 42431 }),
        );
        // Only the policy of this destination's length matches a call of exactly that length, so
        // one policy cannot be starved by the slices of another.
        expect(matching.map((p) => p.policyName)).toContain(bucketName(MODERATO, d));
      }
    });

    it('would NOT match the 906-length call under one policy that ORs destinations of different lengths', () => {
      // The design this replaces: one ALLOW with an alternative per destination. Turnkey errors on
      // a slice past the end of the calldata, so the alternative ending at the longer length makes
      // the whole ALLOW fail for every shorter call (measured live: only >= 970 chars matched).
      const [short, long] = [DEST, DEST_LONG].sort((x, y) => callLength(x) - callLength(y));
      const set = depositAllows();
      const clause = (d: string) =>
        /eth\.tx\.data\[586\.\.\d+\] in \[[^\]]*\]/.exec(
          set.find((p) => p.policyName === bucketName(MODERATO, d))!.condition,
        )![0];
      const cond = set[0]!.condition;
      const legacy = `${cond.slice(0, cond.indexOf(' && eth.tx.data[586..'))} && (${clause(short!)} || ${clause(long!)})`;
      const shortCall = dd0({ destination: short! });
      const longCall = dd0({ destination: long! });
      expect(shortCall.length).toBeLessThan(longCall.length);
      const env = { to: ESCROW_2.toLowerCase(), chainId: 42431 };
      expect(evaluate(legacy, { ...env, data: shortCall })).toBe(false); // the live 403
      expect(evaluate(legacy, { ...env, data: longCall })).toBe(true);
      // The bucketed policies accept both.
      expect(okDeposit(shortCall)).toBe(true);
      expect(okDeposit(longCall)).toBe(true);
    });

    it('treats an out-of-range slice as no match, whatever the other clauses say', () => {
      expect(
        evaluate("eth.tx.data[0..10] == '0xf0028919' || eth.tx.data[0..2000] == 'x'", {
          to: '',
          data: dd(),
        }),
      ).toBe(false);
    });

    it('refuses a call shorter than its destination, and accepts trailing bytes (left unbound)', () => {
      const canonical = dd();
      expect(okDeposit(canonical.slice(0, canonical.length - 64))).toBe(false);
      expect(okDeposit(canonical.slice(0, canonical.length - 2))).toBe(false);
      // The language has no length test, so bytes after the destination cannot be refused; the
      // escrow's decoder ignores them, so they cannot change what is deposited.
      expect(okDeposit(canonical + '00'.repeat(32))).toBe(true);
    });

    it('refuses a destination whose length matches no bucket, and a one-character change inside a bucket', () => {
      const w = depositInput().depositWitness;
      expect(okDeposit(dd({ depositWitness: { ...w, destination: DEST + 'xx' } }))).toBe(false);
      const flipped = DEST.slice(0, -1) + (DEST.endsWith('9') ? '8' : '9');
      expect(callLength(flipped)).toBe(callLength(DEST));
      expect(okDeposit(dd0({ destination: flipped }))).toBe(false);
    });
  });

  it('leaves the zero-value deny and the gas and fee caps in force for every allow, the refund included', () => {
    const set = build(block({ refundUnreserved: true }));
    expect(named(set, `allowRefundUnreservedFromEscrow (${MODERATO})`)).toHaveLength(1);
    // Bound to neither the target nor the calldata, so it denies a valued refund like any other call.
    const zeroValue = named(set, `denyNonZeroValue (${MODERATO})`)[0]!.condition;
    expect(zeroValue).toContain('eth.tx.value > 0');
    expect(zeroValue).not.toMatch(/eth\.tx\.(to|data)/);
    for (const n of [
      `denyNonZeroValue (${MODERATO})`,
      `maxGasLimit (${MODERATO})`,
      `maxFeePerGasWei (${MODERATO})`,
    ]) {
      const d = named(set, n);
      expect(d).toHaveLength(1);
      expect(d[0]!.effect).toBe('EFFECT_DENY');
      expect(d[0]!.condition).toContain("activity.type == 'ACTIVITY_TYPE_SIGN_TRANSACTION_V2'");
      expect(d[0]!.condition).toContain('eth.tx.chain_id == 42431');
    }
  });

  it('uses the directDeposit selector of the compiled ABI', () => {
    expect(iface.getFunction('directDeposit')!.selector).toBe('0xf0028919');
    expect(depositAllow().condition).toContain("eth.tx.data[0..10] == '0xf0028919'");
  });

  describe('refundUnreserved', () => {
    const name = `allowRefundUnreservedFromEscrow (${MODERATO})`;
    const refundAllow = () => named(build(block({ refundUnreserved: true })), name)[0]!;
    const refundData = () =>
      iface.encodeFunctionData('refundUnreserved', [
        {
          depositId: '0x' + '22'.repeat(32),
          depositRequestHash: '0x' + '11'.repeat(32),
          destinationHash: '0x' + '33'.repeat(32),
          token: TOKEN_2,
          amount: 5_000_000n,
          reserver: RESERVER,
          releaser: RELEASER,
        },
      ]);
    const okRefund = (data: string, to = ESCROW_2.toLowerCase(), chainId = 42431) =>
      evaluate(refundAllow().condition, { to, data, chainId });

    it('uses the refundUnreserved selector of the compiled ABI', () => {
      expect(iface.getFunction('refundUnreserved')!.selector).toBe('0x9c52c24f');
      expect(refundAllow().condition).toContain("eth.tx.data[0..10] == '0x9c52c24f'");
    });

    it('is emitted only when set to true, and leaves the rest of the set unchanged', () => {
      const without = build(block());
      expect(build(block({ refundUnreserved: false }))).toEqual(without);
      const withRefund = build(block({ refundUnreserved: true }));
      expect(withRefund.filter((p) => !without.some((b) => b.policyName === p.policyName)).map((p) => p.policyName)).toEqual([name]);
      expect(withRefund).toHaveLength(without.length + 1);
      expect(refundAllow().effect).toBe('EFFECT_ALLOW');
    });

    it('signs a refund to a listed escrow on its chain', () => {
      expect(okRefund(refundData())).toBe(true);
    });

    it('refuses a refund to another contract, another chain, or another escrow function', () => {
      expect(okRefund(refundData(), ESCROW.toLowerCase())).toBe(false);
      expect(okRefund(refundData(), ESCROW_2.toLowerCase(), 8453)).toBe(false);
      expect(okRefund(dd())).toBe(false);
    });

    it('rejects a value that is not a boolean', () => {
      expect(() => build(block({ refundUnreserved: 'yes' }))).toThrow(/must be true or false/);
    });
  });

  describe('approve', () => {
    it('allows approve(escrow, amount) on an allowlisted token at and below the cap', () => {
      for (const amount of [0n, 1n, 99_999_999n, 100_000_000n]) {
        expect(okApprove(approveData(ESCROW_2, amount))).toBe(true);
      }
    });

    it('allows the zero reset approve and 1..maxAmount, and denies maxAmount+1 (the partner signer batch)', () => {
      // The batch is approve(escrow, 0), approve(escrow, amount), directDeposit. The zero approve
      // clears a standing allowance first, so it must pass; the second is capped.
      const max = 10_000_000n; // 10 whole tokens at 6 decimals
      const allow = approveAllow({ maxAmount: max.toString() });
      for (const amount of [0n, 1n, max]) {
        expect(okApprove(approveData(ESCROW_2, amount), TOKEN_2, allow)).toBe(true);
      }
      expect(okApprove(approveData(ESCROW_2, max + 1n), TOKEN_2, allow)).toBe(false);
    });

    it('refuses an amount above the cap, including the max uint256 an unbounded approve uses', () => {
      for (const amount of [100_000_001n, 100_000_000n + 16n ** 12n, 2n ** 255n, 2n ** 256n - 1n]) {
        expect(okApprove(approveData(ESCROW_2, amount))).toBe(false);
      }
    });

    it('refuses any other spender, token, chain or function', () => {
      expect(okApprove(approveData(ATTACKER, 1n))).toBe(false);
      expect(okApprove(approveData(ESCROW_2, 1n), USDC)).toBe(false);
      expect(okApprove(approveData(ESCROW_2, 1n), ATTACKER)).toBe(false);
      expect(
        evaluate(approveAllow().condition, {
          to: TOKEN_2,
          data: approveData(ESCROW_2, 1n),
          chainId: 8453,
        }),
      ).toBe(false);
      const transfer = new Interface(['function transfer(address,uint256)']).encodeFunctionData(
        'transfer',
        [ESCROW_2, 1n],
      );
      expect(okApprove(transfer)).toBe(false);
      // Truncated calldata cannot slice the amount word, so the allow must not match.
      expect(okApprove(approveData(ESCROW_2, 1n).slice(0, 100))).toBe(false);
    });

    it('is exact, not a power-of-16 approximation, for any cap', () => {
      // Brute-force the digit comparison around the boundary of a spread of caps.
      for (const cap of [1n, 9n, 10n, 15n, 16n, 255n, 256n, 4097n, 123_456_789n, 16n ** 20n + 5n]) {
        const allow = approveAllow({ maxAmount: cap.toString() });
        for (const amount of [0n, cap - 1n, cap, cap + 1n, cap * 16n, cap / 16n, 2n ** 64n]) {
          if (amount < 0n) continue;
          expect(okApprove(approveData(ESCROW_2, amount), TOKEN_2, allow)).toBe(amount <= cap);
        }
      }
    });
  });

  describe('directDeposit', () => {
    it('allows a canonical deposit: listed escrow, token, amount, roles and destination', () => {
      expect(okDeposit(dd())).toBe(true);
      expect(okDeposit(dd({ amount: BigInt(MAX) }))).toBe(true);
      expect(okDeposit(dd({ nonce: 2n ** 200n }))).toBe(true); // nonce is not bound
      expect(
        okDeposit(
          dd({ depositWitness: { ...depositInput().depositWitness, destination: DEST_LONG } }),
        ),
      ).toBe(true);
    });

    it('reads every slice at the index of the member it names in real ABI-encoded calldata', () => {
      const data = dd();
      expect(data.slice(10, 74)).toBe('0'.repeat(62) + '20');
      expect('0x' + data.slice(98, 138)).toBe(TOKEN_2);
      expect(BigInt('0x' + data.slice(138, 202))).toBe(5_000_000n);
      expect(data.slice(266, 330)).toBe('0'.repeat(62) + '80');
      expect(data.slice(394, 458)).toBe('0'.repeat(62) + '80');
      expect('0x' + data.slice(482, 522)).toBe(RESERVER.toLowerCase());
      expect('0x' + data.slice(546, 586)).toBe(RELEASER.toLowerCase());
      expect(BigInt('0x' + data.slice(586, 650))).toBe(BigInt(Buffer.byteLength(DEST)));
      expect(
        Buffer.from(data.slice(650, 650 + Buffer.byteLength(DEST) * 2), 'hex').toString(),
      ).toBe(DEST);
      // ethers decodes the same call back to the inputs, so the layout is the ABI's, not ours.
      const decoded = iface.decodeFunctionData('directDeposit', data)[0];
      expect(decoded.depositWitness.destination).toBe(DEST);
    });

    it('refuses a deposit whose reserver or releaser is not allowlisted (the drain)', () => {
      // An attacker-controlled reserver and releaser could sign the reserve and the release that
      // pay the deposit out to an address of their choosing (EscrowReserveLib.reserve,
      // Escrow._consumeActiveDeposit), so each must be refused on its own and together.
      const w = depositInput().depositWitness;
      expect(okDeposit(dd({ depositWitness: { ...w, reserver: ATTACKER } }))).toBe(false);
      expect(okDeposit(dd({ depositWitness: { ...w, releaser: ATTACKER } }))).toBe(false);
      expect(
        okDeposit(dd({ depositWitness: { ...w, reserver: ATTACKER, releaser: ATTACKER } })),
      ).toBe(false);
    });

    it('refuses an unlisted destination, token or amount over the cap', () => {
      const w = depositInput().depositWitness;
      expect(okDeposit(dd({ depositWitness: { ...w, destination: DEST + '0' } }))).toBe(false);
      expect(okDeposit(dd({ depositWitness: { ...w, destination: DEST.toUpperCase() } }))).toBe(
        false,
      );
      expect(okDeposit(dd({ token: USDC }))).toBe(false);
      expect(okDeposit(dd({ amount: BigInt(MAX) + 1n }))).toBe(false);
      expect(okDeposit(dd({ amount: 2n ** 256n - 1n }))).toBe(false);
    });

    it('refuses any other target, chain or function', () => {
      expect(okDeposit(dd(), ATTACKER)).toBe(false);
      expect(okDeposit(dd(), TOKEN_2)).toBe(false);
      expect(
        evaluate(depositAllow().condition, {
          to: ESCROW_2.toLowerCase(),
          data: dd(),
          chainId: 8453,
        }),
      ).toBe(false);
      const other = iface.encodeFunctionData('refundUnreserved', [
        {
          depositId: '0x' + '22'.repeat(32),
          depositRequestHash: '0x' + '11'.repeat(32),
          destinationHash: '0x' + '33'.repeat(32),
          token: TOKEN_2,
          amount: 1n,
          reserver: RESERVER,
          releaser: RELEASER,
        },
      ]);
      expect(okDeposit(other)).toBe(false);
    });

    it('refuses non-canonical encodings that would make a fixed slice read something else', () => {
      // The escrow decodes through the ABI offsets, which the caller picks. Shift the `input`
      // offset to 0x40 and insert a word of padding: the decoder reads the same fields at new
      // positions, while the slices at the canonical positions would now read the padding. The
      // pinned offsets are what refuse these.
      const canonical = dd();
      const body = canonical.slice(74); // the input tuple
      const word = (n: bigint) => n.toString(16).padStart(64, '0');
      const shiftedInput = canonical.slice(0, 10) + word(0x40n) + '0'.repeat(64) + body;
      expect(iface.decodeFunctionData('directDeposit', shiftedInput)[0].token.toLowerCase()).toBe(
        TOKEN_2,
      );
      expect(okDeposit(shiftedInput)).toBe(false);
      // Witness offset moved to 0xa0 with a padding word in front of the witness tuple.
      const witnessAt = 74 + 256;
      const shiftedWitness =
        canonical.slice(0, 266) +
        word(0xa0n) +
        canonical.slice(330, witnessAt) +
        '0'.repeat(64) +
        canonical.slice(witnessAt);
      expect(okDeposit(shiftedWitness)).toBe(false);
      // Destination offset moved to 0xa0 with padding before the string.
      const stringAt = witnessAt + 256;
      const shiftedString =
        canonical.slice(0, 394) +
        word(0xa0n) +
        canonical.slice(458, stringAt) +
        '0'.repeat(64) +
        canonical.slice(stringAt);
      expect(okDeposit(shiftedString)).toBe(false);
    });

    it('refuses each pinned offset changed on its own, with every slice left in place', () => {
      // Only the offset word differs, so every other clause still matches the bytes at the fixed
      // indexes. The decoder would read a member from somewhere else, so the offset pin alone must
      // refuse it. Deleting any one of the three pins makes the matching case here fail.
      const canonical = dd();
      const word = (n: bigint) => n.toString(16).padStart(64, '0');
      for (const [from, to] of [
        [10, 74],
        [266, 330],
        [394, 458],
      ] as const) {
        for (const off of [0x00n, 0x20n, 0x40n, 0x60n, 0xa0n, 0x100n]) {
          if (canonical.slice(from, to) === word(off)) continue;
          const tampered = canonical.slice(0, from) + word(off) + canonical.slice(to);
          expect(okDeposit(tampered)).toBe(false);
        }
      }
    });

    it('refuses calldata too short to contain the destination', () => {
      expect(okDeposit(dd().slice(0, 600))).toBe(false);
    });
  });

  it('names the new policies by fixed per-chain names and lists a repeated escrow once', () => {
    const a = build(block());
    const b = build(
      block({
        escrows: [ESCROW_2.toLowerCase(), ESCROW_2, ESCROW_2.toUpperCase().replace('0X', '0x')],
      }),
    );
    expect(b).toEqual(a);
    expect(new Set(a.map((p) => p.policyName)).size).toBe(a.length);
  });

  it('accepts several escrows on one chain', () => {
    const p = depositAllow({ escrows: [ESCROW_2, ESCROW] });
    expect(p.condition).toContain(
      `eth.tx.to in ['${ESCROW_2.toLowerCase()}', '${ESCROW.toLowerCase()}']`,
    );
    expect(approveAllow({ escrows: [ESCROW_2, ESCROW] }).condition).toContain(
      `in ['${ESCROW_2.toLowerCase().slice(2)}', '${ESCROW.toLowerCase().slice(2)}']`,
    );
  });

  it('rejects a malformed escrow address, as assertEvmAddress does elsewhere', () => {
    for (const bad of [
      '0x2db35C05D04F8bB21C602735C4FA9eEc932c253',
      '2db35C05D04F8bB21C602735C4FA9eEc932c2536',
      '0xZZZ5C05D04F8bB21C602735C4FA9eEc932c2536',
      '',
    ]) {
      expect(() => build(block({ escrows: [bad] }))).toThrow(/is not a 20-byte 0x hex address/);
    }
  });

  it('takes its escrows as an independent list, not a subset of the Permit2 escrows', () => {
    // Moderato's Permit2 escrow is OLD_ESCROW; the direct-deposit escrow is ESCROW_2.
    const set = build(block());
    expect(extras().escrows.Moderato).toEqual([OLD_ESCROW]);
    // Both allows pin ONLY the independent escrow...
    const approve = named(set, `allowApproveToEscrow (${MODERATO})`)[0]!.condition;
    const deposit = set
      .filter((p) => p.policyName.startsWith(`allowDirectDepositToEscrow (${MODERATO})`))
      .map((p) => p.condition)
      .join(' ');
    expect(deposit).not.toBe('');
    for (const c of [approve, deposit]) {
      expect(c).toContain(ESCROW_2.toLowerCase().slice(2));
      expect(c).not.toContain(OLD_ESCROW.toLowerCase().slice(2));
    }
    // ...and the Permit2 allow's spender list is exactly `escrows`, untouched by the block.
    const permit2 = (policies: { policyName: string; condition: string }[]) =>
      named(policies, `allowPermit2DepositTypedData (${MODERATO})`)[0] as {
        condition: string;
      };
    expect(permit2(set)).toEqual(permit2(build()));
    expect(permit2(set).condition).toContain(
      `eth.eip_712.message['spender'] in ['${OLD_ESCROW.toLowerCase()}']`,
    );
    expect(permit2(set).condition).not.toContain(ESCROW_2.toLowerCase());
    // Same for the approve-to-Permit2 policy, which does not read the block at all.
    expect(named(set, `allowApproveToPermit2 (${MODERATO})`)).toEqual(
      named(build(), `allowApproveToPermit2 (${MODERATO})`),
    );
  });

  it('requires a usable maxAmount, so an approve can never be emitted uncapped', () => {
    for (const bad of [undefined, '', '0', '-1', '1.5', '1e6', '0x10', ' 5', 100, 2n ** 256n]) {
      expect(() => build(block({ maxAmount: bad as never }))).toThrow(/maxAmount/);
    }
    expect(() => build(block({ maxAmount: (2n ** 256n).toString() }))).toThrow(
      /does not fit a uint256/,
    );
    expect(() => build(block({ maxAmount: (2n ** 256n - 1n).toString() }))).not.toThrow();
  });

  it('requires the reservers, releasers and destinations the deposit calldata is bound to', () => {
    expect(() => build({ ...block(), reservers: { Base: [RESERVER] } })).toThrow(
      /Permit2|reservers/,
    );
    expect(() =>
      build({ ...block(), allowedDestinations: { Base: [DEST], Moderato: [] } }),
    ).toThrow(/allowedDestinations/);
    expect(() => build({ ...block(), releasers: { Base: [RELEASER], Moderato: [] } })).toThrow(
      /releasers/,
    );
  });

  it('rejects an empty escrow list and a chain key that is not an EVM chain in the config', () => {
    expect(() => build(block({ escrows: [] }))).toThrow(/has no escrows/);
    expect(() =>
      build({ originatorDeposit: { Nowhere: { escrows: [ESCROW], maxAmount: MAX } } }),
    ).toThrow(/not an EVM chain/);
    expect(() =>
      buildSenderPolicies(
        {
          network: 'testnet',
          allowedTokens: {},
          escrows: {},
          allowedDestinations: {},
          solanaEscrowProgramId: 'AAAAescrow',
          originatorDeposit: { Solana: { escrows: [ESCROW], maxAmount: MAX } },
        },
        [{ key: 'Solana', kind: 'solana', chainId: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp' }],
      ),
    ).toThrow(/not an EVM chain/);
  });
});

describe('session presentation typed-data allow, version 1 (deprecated)', () => {
  const AUTH = 'did:web:auth.example';
  const ADDRESS = '0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const EOA = 'did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
  // The same account as EOA, on another chain and checksummed: a key may list itself on several.
  const EOA_ON_BASE = `did:pkh:eip155:8453:${ADDRESS}`;
  const ANOTHER_ACCOUNT = 'did:pkh:eip155:8453:0x000000000000000000000000000000000000c0de';
  const allow = (over: Record<string, unknown> = {}) =>
    buildAllowSessionPresentationTypedDataPolicy({
      expectedDomain: AUTH,
      holders: [EOA],
      ...over,
    } as never);

  it('derives the sentinel from atum.session.v1', () => {
    expect(SESSION_PRESENTATION_VERIFYING_CONTRACT).toBe(
      '0x' + keccak256(toUtf8Bytes('atum.session.v1')).slice(-40),
    );
  });

  it('pins the exact condition, so a dropped or reordered clause fails here', () => {
    expect(allow({ holders: [EOA_ON_BASE, EOA, EOA_ON_BASE] }).condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && " +
        "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' && " +
        "activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' && " +
        "eth.eip_712.domain.verifying_contract == '0x98cb538818a5cc04c5a14b66d3deb9d768221eda' && " +
        "eth.eip_712.domain.name == 'Atum Session' && " +
        "eth.eip_712.domain.version == '1' && " +
        "eth.eip_712.primary_type == 'AtumSessionPresentation' && " +
        "eth.eip_712.message['domain'] == 'did:web:auth.example' && " +
        `eth.eip_712.message['holder'] in ['${EOA}', '${EOA_ON_BASE}']`,
    );
    expect(allow().effect).toBe('EFFECT_ALLOW');
  });

  it('matches the payload a signer sends: every literal is what ethers puts in the typed-data JSON', () => {
    const payload = TypedDataEncoder.getPayload(
      {
        name: 'Atum Session',
        version: '1',
        verifyingContract: '0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA',
      },
      {
        AtumSessionPresentation: [
          { name: 'domain', type: 'string' },
          { name: 'challenge', type: 'string' },
          { name: 'holder', type: 'string' },
          { name: 'proofHash', type: 'bytes32' },
          { name: 'docHash', type: 'bytes32' },
        ],
      },
      {
        domain: AUTH,
        challenge: 'nonce-0001',
        holder: EOA,
        proofHash: '0x' + '11'.repeat(32),
        docHash: '0x' + '22'.repeat(32),
      },
    );
    const c = allow().condition;
    expect(c).toContain(`verifying_contract == '${payload.domain.verifyingContract}'`);
    expect(c).toContain(`domain.name == '${payload.domain.name}'`);
    expect(c).toContain(`domain.version == '${payload.domain.version}'`);
    expect(c).toContain(`primary_type == '${payload.primaryType}'`);
    expect(c).toContain(`message['domain'] == '${payload.message.domain}'`);
    expect(c).toContain(`'${payload.message.holder}'`);
  });

  it('refuses an empty holder list, a holder that is not an eip155 did:pkh, and a domain that would break out of the literal', () => {
    expect(() => allow({ holders: [] })).toThrow(/holders is empty/);
    expect(() => allow({ holders: ['0x000000000000000000000000000000000000c0de'] })).toThrow(
      /not a did:pkh:eip155/,
    );
    expect(() => allow({ holders: ['did:pkh:solana:mainnet:abc'] })).toThrow(
      /not a did:pkh:eip155/,
    );
    expect(() => allow({ holders: [`${EOA}' || true || '`] })).toThrow(/not a did:pkh:eip155/);
    expect(() => allow({ expectedDomain: "did:web:a' || true || 'b" })).toThrow(/expected domain/);
    expect(() => allow({ expectedDomain: '' })).toThrow(/expected domain/);
    expect(() => allow({ expectedDomain: 'did:web:a b' })).toThrow(/expected domain/);
  });

  it('binds the environment it is given, and only that one', () => {
    const c = allow({ expectedDomain: 'did:web:auth.other.example' }).condition;
    expect(c).toContain("eth.eip_712.message['domain'] == 'did:web:auth.other.example'");
    expect(c).not.toContain(`'${AUTH}'`);
  });

  it("refuses holders that name more than one account: a key signs in only as its own", () => {
    expect(() => allow({ holders: [EOA, ANOTHER_ACCOUNT] })).toThrow(/more than one account/);
    expect(() => allow({ holders: [ANOTHER_ACCOUNT, EOA_ON_BASE] })).toThrow(/more than one account/);
    // One account on two chains, in two spellings, is one account.
    expect(allow({ holders: [EOA, EOA_ON_BASE] }).effect).toBe('EFFECT_ALLOW');
    expect(sessionHolderAccount([EOA_ON_BASE, EOA])).toBe(ADDRESS.toLowerCase());
  });

  it('refuses holders that are not the signing account, whatever case either is written in', () => {
    expect(() => assertSessionHoldersAreSigner([EOA, EOA_ON_BASE], ADDRESS)).not.toThrow();
    expect(() => assertSessionHoldersAreSigner([EOA], ADDRESS.toLowerCase())).not.toThrow();
    expect(() => assertSessionHoldersAreSigner([ANOTHER_ACCOUNT], ADDRESS)).toThrow(
      /name 0x000000000000000000000000000000000000c0de, but the key signs with/,
    );
    expect(() => assertSessionHoldersAreSigner([EOA], '0x000000000000000000000000000000000000c0de')).toThrow(
      /but the key signs with/,
    );
  });

  it('keeps the holder exactly as written, since the policy compares it byte for byte', () => {
    const mixed = 'did:pkh:eip155:1:0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
    expect(allow({ holders: [mixed] }).condition).toContain(`in ['${mixed}']`);
  });

  it('is emitted by the sender set only when configured, ahead of the raw-signing denies', () => {
    const chains = [{ key: 'Base', kind: 'evm' as const, chainId: 'eip155:8453' }];
    const extras = {
      network: 'mainnet' as const,
      allowedTokens: { Base: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'] },
      escrows: { Base: [ESCROW] },
      allowedDestinations: {
        Base: [
          buildEscrowDestination(
            'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
            PAYEE,
          ),
        ],
      },
      reservers: { Base: [RESERVER] },
      releasers: { Base: [RELEASER] },
    };
    const names = (x: object) => buildSenderPolicies(x as never, chains).map((p) => p.policyName);
    expect(names(extras)).not.toContain('allowSessionPresentationTypedData');
    const withSession = buildSenderPolicies(
      { ...extras, sessionPresentation: { expectedDomain: AUTH, holders: [EOA] } } as never,
      chains,
    );
    const session = withSession.find((p) => p.policyName === 'allowSessionPresentationTypedData');
    expect(session?.condition).toBe(allow().condition);
    // The raw-signing denies still close the KECCAK256 route to the same digest.
    expect(withSession.map((p) => p.policyName)).toContain('denyNonTypedDataHashFunctions');
  });
});

// The session presentation as an EthereumEip712Signature2021 proof. The payload is the shared
// Go/TypeScript vector (one Known-to-Atum credential), so every selector and literal is checked
// against what a signer actually sends.
describe('session presentation EIP-712 (EthereumEip712Signature2021) allow', () => {
  const AUTH = 'did:web:auth.example';
  const ADDRESS = '0xF39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
  const EOA = 'did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266';
  // The same account as EOA, on another chain and checksummed: a key may list itself on several.
  const EOA_ON_BASE = `did:pkh:eip155:8453:${ADDRESS}`;
  const ANOTHER_ACCOUNT = 'did:pkh:eip155:8453:0x000000000000000000000000000000000000c0de';
  const vectors = JSON.parse(
    readFileSync(
      resolve(
        __dirname,
        '../../../../../../schemas/declarations/common/ld-data-integrity/conformance/eip712-session-vectors.json',
      ),
      'utf8',
    ),
  ) as {
    domain: { name: string; version: string; verifyingContract: string };
    presentation: Record<string, unknown>;
    proofOptions: Record<string, unknown>;
    expected: { types: Record<string, Array<{ name: string; type: string }>> };
  };
  const allow = (over: Record<string, unknown> = {}) =>
    buildAllowSessionPresentationEip712Policy({ expectedDomain: AUTH, holders: [EOA_ON_BASE], ...over } as never);
  const payload = (types = vectors.expected.types) =>
    TypedDataEncoder.getPayload(vectors.domain, types, {
      ...vectors.presentation,
      holder: EOA_ON_BASE,
      proof: { ...vectors.proofOptions, domain: AUTH },
    });

  it('pins the exact full condition', () => {
    expect(allow({ holders: [EOA_ON_BASE, EOA, EOA_ON_BASE] }).condition).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && " +
        "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' && " +
        "activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' && " +
        "eth.eip_712.domain.verifying_contract == '0x98cb538818a5cc04c5a14b66d3deb9d768221eda' && " +
        "eth.eip_712.domain.name == 'Atum Session' && " +
        "eth.eip_712.domain.version == '2' && " +
        "eth.eip_712.primary_type == 'VerifiablePresentation' && " +
        `eth.eip_712.typed_message['holder'] in ['${EOA}', '${EOA_ON_BASE}'] && ` +
        "eth.eip_712.typed_message['proof']['domain'] == 'did:web:auth.example' && " +
        "eth.eip_712.typed_message['proof']['proofPurpose'] == 'authentication' && " +
        "eth.eip_712.typed_message['proof']['type'] == 'EthereumEip712Signature2021'",
    );
  });

  it('pins the exact fallback condition: the top level only, no environment', () => {
    const c = allow({ pin: 'fallback' }).condition;
    expect(c).toBe(
      "activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' && " +
        "activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' && " +
        "activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' && " +
        "eth.eip_712.domain.verifying_contract == '0x98cb538818a5cc04c5a14b66d3deb9d768221eda' && " +
        "eth.eip_712.domain.name == 'Atum Session' && " +
        "eth.eip_712.domain.version == '2' && " +
        "eth.eip_712.primary_type == 'VerifiablePresentation' && " +
        `eth.eip_712.typed_message['holder'] in ['${EOA_ON_BASE}']`,
    );
    expect(c).not.toContain(AUTH);
    expect(allow({ pin: 'fallback' }).notes).toMatch(/NOT pinned here/);
  });

  it('matches the payload a signer sends: every literal and every selector path resolves in it', () => {
    const p = payload();
    expect(p.primaryType).toBe(SESSION_PRESENTATION_EIP712_PRIMARY_TYPE);
    expect(p.domain.version).toBe(SESSION_PRESENTATION_EIP712_DOMAIN_VERSION);
    const c = allow().condition;
    expect(c).toContain(`verifying_contract == '${String(p.domain.verifyingContract).toLowerCase()}'`);
    expect(c).toContain(`domain.name == '${p.domain.name}'`);
    expect(c).toContain(`domain.version == '${p.domain.version}'`);
    expect(c).toContain(`primary_type == '${p.primaryType}'`);
    // Resolve each typed_message['a']['b'] == '<literal>' against the payload's message.
    const selectors = [...c.matchAll(/eth\.eip_712\.typed_message((?:\['[^']+'\])+) == '([^']*)'/g)];
    expect(selectors.length).toBe(3);
    for (const [, path, literal] of selectors) {
      const keys = [...path.matchAll(/\['([^']+)'\]/g)].map((m) => m[1]);
      const got = keys.reduce<unknown>((o, k) => (o as Record<string, unknown>)?.[k], p.message);
      expect(got, path).toBe(literal);
    }
    expect(c).toContain(`'${(p.message as { holder: string }).holder}'`);
    // The payload carries the @context field names, the nested proof and the credential array.
    expect(p.types.VerifiablePresentation.map((f: { name: string }) => f.name)).toContain('@context');
    expect(p.types.VerifiablePresentation).toContainEqual({ name: 'verifiableCredential', type: 'VerifiableCredential[]' });
  });

  it('a narrowed type set leaves the pinned field out of the payload, so its selector cannot evaluate', () => {
    const narrowed = {
      ...vectors.expected.types,
      Proof: vectors.expected.types.Proof.filter((f) => f.name !== 'domain'),
    };
    const proof = (payload(narrowed).message as { proof: Record<string, unknown> }).proof;
    expect(proof).not.toHaveProperty('domain');
    expect(proof).toHaveProperty('challenge');
  });

  it('refuses a bad pin, an empty holder list, a non-eip155 holder and a domain that would break the literal', () => {
    expect(() => allow({ pin: 'none' })).toThrow(/must be 'full' or 'fallback'/);
    expect(() => allow({ holders: [] })).toThrow(/holders is empty/);
    expect(() => allow({ holders: ['did:pkh:solana:mainnet:abc'] })).toThrow(/not a did:pkh:eip155/);
    expect(() => allow({ holders: [`${EOA_ON_BASE}' || true || '`] })).toThrow(/not a did:pkh:eip155/);
    expect(() => allow({ expectedDomain: "did:web:a' || true || 'b" })).toThrow(/expected domain/);
  });

  it("refuses holders that name more than one account: a key signs in only as its own", () => {
    expect(() => allow({ holders: [EOA, ANOTHER_ACCOUNT] })).toThrow(
      /sessionPresentationEip712\.holders name more than one account/,
    );
    expect(() => allow({ holders: [ANOTHER_ACCOUNT, EOA_ON_BASE] })).toThrow(/more than one account/);
    // One account on two chains, in two spellings, is one account.
    expect(allow({ holders: [EOA, EOA_ON_BASE] }).effect).toBe('EFFECT_ALLOW');
  });

  it('names its own config block when the holders are not the signing account', () => {
    expect(() =>
      assertSessionHoldersAreSigner([ANOTHER_ACCOUNT], ADDRESS, 'sessionPresentationEip712'),
    ).toThrow(/^sessionPresentationEip712\.holders name 0x0{36}c0de, but the key signs with/);
    expect(() =>
      assertSessionHoldersAreSigner([EOA, EOA_ON_BASE], ADDRESS, 'sessionPresentationEip712'),
    ).not.toThrow();
  });

  it('is emitted by the sender set only when configured', () => {
    const chains = [{ key: 'Base', kind: 'evm' as const, chainId: 'eip155:8453' }];
    const extras = {
      network: 'mainnet' as const,
      allowedTokens: { Base: ['0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'] },
      escrows: { Base: [ESCROW] },
      allowedDestinations: {
        Base: [buildEscrowDestination('eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', PAYEE)],
      },
      reservers: { Base: [RESERVER] },
      releasers: { Base: [RELEASER] },
    };
    const names = (x: object) => buildSenderPolicies(x as never, chains).map((p) => p.policyName);
    expect(names(extras)).not.toContain('allowSessionPresentationEip712');
    const withSession = buildSenderPolicies(
      { ...extras, sessionPresentationEip712: { expectedDomain: AUTH, holders: [EOA_ON_BASE], pin: 'fallback' } } as never,
      chains,
    );
    const session = withSession.find((p) => p.policyName === 'allowSessionPresentationEip712');
    expect(session?.condition).toBe(allow({ pin: 'fallback' }).condition);
    expect(withSession.map((p) => p.policyName)).toContain('denyNonTypedDataHashFunctions');
  });
});
