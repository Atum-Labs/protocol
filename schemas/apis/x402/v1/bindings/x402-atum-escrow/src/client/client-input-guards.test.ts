/**
 * What a trust resolver hands back must be refused before it reaches any comparison or the signer.
 *
 * A trust resolver is third-party code. Two things it can produce must not be taken at face value:
 *
 * - A rejection from another copy of the Atum trust error class (a resolver taken from a sibling
 *   package bundles its own copy, so `instanceof` fails). It carries a real trust verdict, which
 *   must survive as this package's error rather than collapse into "the trust source was
 *   unavailable"; but only when it is recognisable, so an arbitrary rejection cannot pick a verdict.
 * - An answer that is not a well-formed roles object. That is an unavailable trust source, not "no
 *   constraints": a blank or missing role would otherwise reach a comparison as an empty "trusted"
 *   address, or a malformed token list would surface as a raw TypeError instead of a typed refusal.
 *
 * Every refusal also asserts that the signer was never called: the signature is the irreversible
 * step.
 */
import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';
import bs58 from 'bs58';
import nacl from 'tweetnacl';
import type { Network, PaymentRequirements } from '@x402/core/types';
import {
  AtumEscrowClientScheme,
  AtumEscrowTrustError,
  type EscrowSigner,
  type SolanaSigner,
  type TrustResolver,
  type TrustedRoles,
} from './index';
import { PAYMENT_IDENTIFIER } from '../payment-identifier';

// Well-known anvil account #0 — a throwaway dev key, safe to commit.
const wallet = new ethers.Wallet(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const NOW = () => Date.parse('2026-07-08T12:00:00Z');
const ANCHOR = 'pay_order_test_0001';
const named = { extensions: { [PAYMENT_IDENTIFIER]: { info: { required: true, id: ANCHOR } } } };

const SOURCE: Network = 'eip155:8453';
const DEST: Network = 'eip155:42161';
const SOURCE_ASSET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const DEST_ASSET = '0x52e52f345139e57b87d288c9ea794bb3fbe591c3';
const ESCROW = '0x938deF3968f2227dD44Dbd270C491F6CAC1F2e33';
const RESERVER = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const RELEASER = '0x90F79bf6EB2c4f870365E785982E1f101E93b906';
const DEST_FULFILLMENT_PROXY = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const SOURCE_FULFILLMENT_PROXY = '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512';

const evmRequirement: PaymentRequirements = {
  scheme: 'atum-escrow',
  network: SOURCE,
  asset: SOURCE_ASSET,
  amount: '10300000',
  payTo: ESCROW,
  maxTimeoutSeconds: 60,
  extra: {
    atumResource: 'GET /paid',
    atum: {
      destination: {
        network: DEST,
        asset: DEST_ASSET,
        address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      },
      fulfillmentAmount: '10000000',
      escrow: ESCROW,
      fulfillmentProxy: DEST_FULFILLMENT_PROXY,
      reserver: RESERVER,
      releaser: RELEASER,
      fulfillmentVerifierEndpoint: 'http://veri-fill:8088',
      quoteDeadlineSeconds: 20,
      fulfillmentDeadlineSeconds: 300,
    },
  },
};

const sourceRoles: TrustedRoles = {
  escrowContract: ESCROW,
  quoteSelector: RESERVER,
  fulfillmentVerifierAccount: RELEASER,
  fulfillmentProxy: SOURCE_FULFILLMENT_PROXY,
  tokens: [{ symbol: 'USDC', address: SOURCE_ASSET, decimals: 6 }],
};
const destRoles: TrustedRoles = {
  escrowContract: '0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc',
  quoteSelector: '0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65',
  fulfillmentVerifierAccount: '0x14dC79964da2C08b23698B3D3cc7Ca32193d9955',
  fulfillmentProxy: DEST_FULFILLMENT_PROXY,
  tokens: [{ symbol: 'USDC', address: DEST_ASSET, decimals: 6 }],
};
const evmTable: Record<string, TrustedRoles> = { [SOURCE]: sourceRoles, [DEST]: destRoles };

// ── Solana source: the same base58 fixture and Ed25519 payer as the client's Solana trust tests.
const SOLANA: Network = 'solana:localnet';
const SOLANA_MINT = 'CktRuQ2mttgRGkXJtyksdKHjUdc2C4TgDzyB98oEzy8';
const SOLANA_ESCROW = '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR';
const SOLANA_RESERVER = 'GgBaCs3NCBuZN12kCJgAW63ydqohFkHEdfdEXBPzLHq';
const SOLANA_RELEASER = 'LbUiWL3xVV8hTFYBVdbTNrpDo41NKS6o3LHHuDzjfcY';
const solKeypair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(3));
// Pinned cluster clock so the build never depends on the local wall clock.
const solanaClockReader = async () => 1_899_999_999n;

const solanaRequirement: PaymentRequirements = {
  scheme: 'atum-escrow',
  network: SOLANA,
  asset: SOLANA_MINT,
  amount: '10300000',
  payTo: SOLANA_ESCROW,
  maxTimeoutSeconds: 60,
  extra: {
    atumResource: 'GET /paid',
    atum: {
      destination: {
        network: DEST,
        asset: DEST_ASSET,
        address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      },
      fulfillmentAmount: '10000000',
      escrow: SOLANA_ESCROW,
      fulfillmentProxy: DEST_FULFILLMENT_PROXY,
      reserver: SOLANA_RESERVER,
      releaser: SOLANA_RELEASER,
      fulfillmentVerifierEndpoint: 'http://veri-fill:8088',
      quoteDeadlineSeconds: 20,
      fulfillmentDeadlineSeconds: 300,
      svmSignatureClusterId: 'localnet',
      svmSignatureDomainVersion: 5,
    },
  },
};

const solanaRoles: TrustedRoles = {
  escrowContract: SOLANA_ESCROW,
  quoteSelector: SOLANA_RESERVER,
  fulfillmentVerifierAccount: SOLANA_RELEASER,
  fulfillmentProxy: DEST_FULFILLMENT_PROXY,
  tokens: [{ symbol: 'USDC', address: SOLANA_MINT, decimals: 6 }],
};
const solanaTable: Record<string, TrustedRoles> = { [SOLANA]: solanaRoles, [DEST]: destRoles };

/** Build an EVM-source payment with `trust`, recording whether the signer was ever asked to sign. */
function attemptEvm(trust: TrustResolver, requirement: PaymentRequirements = evmRequirement) {
  const sign = vi.fn<EscrowSigner['signTypedData']>((domain, types, message) =>
    wallet.signTypedData(domain, types, message),
  );
  const signer: EscrowSigner = { getAddress: async () => wallet.address, signTypedData: sign };
  const scheme = new AtumEscrowClientScheme({ signer, now: NOW, trust });
  return { result: scheme.createPaymentPayload(2, requirement, named), sign };
}

/** Build a Solana-source payment with `trust`, recording whether the signer was ever asked to sign. */
function attemptSolana(trust: TrustResolver) {
  const sign = vi.fn<SolanaSigner['sign']>(async (message: Uint8Array) =>
    nacl.sign.detached(message, solKeypair.secretKey),
  );
  const signer: SolanaSigner = { publicKey: bs58.encode(solKeypair.publicKey), sign };
  const scheme = new AtumEscrowClientScheme({ signer, now: NOW, trust, solanaClockReader });
  return { result: scheme.createPaymentPayload(2, solanaRequirement, named), sign };
}

/** Await a rejection and hand back the error, failing the test if the promise resolved. */
async function failure(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected the payment to be refused, but it was built');
    },
    (e: unknown) => e,
  );
}

/** Await a rejection that must be this package's trust error, and hand it back typed. */
async function trustFailure(p: Promise<unknown>): Promise<AtumEscrowTrustError> {
  const err = await failure(p);
  expect(err).toBeInstanceOf(AtumEscrowTrustError);
  return err as AtumEscrowTrustError;
}

describe('AtumEscrowClientScheme — a trust error from another copy of the package', () => {
  /**
   * Each published Atum package bundles its own copy of the trust error class, so a resolver taken
   * from a sibling package rejects with an error that is not `instanceof` this package's class. It
   * is recognised by its `name` and a known `code`; this local class stands in for that copy.
   */
  class ForeignTrustError extends Error {
    readonly code: unknown;
    readonly network: string;
    field?: unknown;
    expected?: unknown;
    actual?: unknown;
    constructor(code: unknown, network: string) {
      super('foreign: ' + String(code));
      this.name = 'AtumEscrowTrustError';
      this.code = code;
      this.network = network;
    }
  }

  function rejectingFor(network: string, error: unknown) {
    return vi.fn<TrustResolver>(async (n: string) => {
      if (n === network) throw error;
      const roles = evmTable[n];
      if (roles === undefined) throw new Error(`test trust table has no entry for ${n}`);
      return roles;
    });
  }

  it('is not a subclass of the package error, so the client cannot rely on instanceof', () => {
    const foreign = new ForeignTrustError('CHAIN_NOT_TRUSTED', SOURCE);
    expect(foreign).not.toBeInstanceOf(AtumEscrowTrustError);
    expect(foreign.name).toBe('AtumEscrowTrustError');
  });

  it.each([
    { label: 'source', network: SOURCE },
    { label: 'destination', network: DEST },
  ])(
    'keeps a foreign CHAIN_NOT_TRUSTED for the $label chain rather than reporting the source unavailable, without signing',
    async ({ network }) => {
      const foreign = new ForeignTrustError('CHAIN_NOT_TRUSTED', network);
      const { result, sign } = attemptEvm(rejectingFor(network, foreign));
      const err = await trustFailure(result);

      expect(err.code).toBe('CHAIN_NOT_TRUSTED');
      expect(err.network).toBe(network);
      expect(err.cause).toBe(foreign);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('keeps the field, expected and actual values of a foreign UNTRUSTED_ESCROW, without signing', async () => {
    const foreign = new ForeignTrustError('UNTRUSTED_ESCROW', SOURCE);
    foreign.field = 'escrowContract';
    foreign.expected = '0x1111111111111111111111111111111111111111';
    foreign.actual = '0x2222222222222222222222222222222222222222';
    const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
    const err = await trustFailure(result);

    expect(err.code).toBe('UNTRUSTED_ESCROW');
    expect(err.network).toBe(SOURCE);
    expect(err.field).toBe('escrowContract');
    expect(err.expected).toBe('0x1111111111111111111111111111111111111111');
    expect(err.actual).toBe('0x2222222222222222222222222222222222222222');
    expect(err.cause).toBe(foreign);
    expect(sign).not.toHaveBeenCalled();
  });

  it('drops field, expected and actual values that are not strings, keeping the verdict', async () => {
    // The typed error promises strings in these slots; third-party values of any other type are
    // left on the cause rather than copied through.
    const foreign = new ForeignTrustError('UNTRUSTED_ESCROW', SOURCE);
    foreign.field = 42;
    foreign.expected = { address: '0x1111111111111111111111111111111111111111' };
    foreign.actual = null;
    const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
    const err = await trustFailure(result);

    expect(err.code).toBe('UNTRUSTED_ESCROW');
    expect(err.network).toBe(SOURCE);
    expect(err.field).toBeUndefined();
    expect(err.expected).toBeUndefined();
    expect(err.actual).toBeUndefined();
    expect(err.cause).toBe(foreign);
    expect(sign).not.toHaveBeenCalled();
  });

  it.each(['UNTRUSTED_PAY_TO', 'UNSUPPORTED_ESCROW_SCHEME'])(
    'keeps a foreign %s, a code only this package defines, without signing',
    async (code) => {
      // The recognised vocabulary is this package's own, not only the codes the sibling shares.
      const foreign = new ForeignTrustError(code, SOURCE);
      const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
      const err = await trustFailure(result);

      expect(err.code).toBe(code);
      expect(err.network).toBe(SOURCE);
      expect(err.cause).toBe(foreign);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('reports the chain that was looked up, not the network the foreign error names', async () => {
    // A sibling resolver's error is third-party data; the chain the client asked about is the
    // only network it can vouch for.
    const foreign = new ForeignTrustError('CHAIN_NOT_TRUSTED', 'eip155:1');
    const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
    const err = await trustFailure(result);

    expect(err.code).toBe('CHAIN_NOT_TRUSTED');
    expect(err.network).toBe(SOURCE);
    expect(sign).not.toHaveBeenCalled();
  });

  it('keeps a foreign message that already carries the package prefix, without doubling it', async () => {
    const foreign = new ForeignTrustError('CHAIN_NOT_TRUSTED', SOURCE);
    foreign.message = 'atum-escrow: no trusted gateway serves eip155:8453';
    const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
    const err = await trustFailure(result);

    expect(err.message).toBe('atum-escrow: no trusted gateway serves eip155:8453');
    expect(sign).not.toHaveBeenCalled();
  });

  it('prefixes a foreign message that lacks the package prefix', async () => {
    const foreign = new ForeignTrustError('CHAIN_NOT_TRUSTED', SOURCE);
    const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
    const err = await trustFailure(result);

    expect(err.message).toBe('atum-escrow: foreign: CHAIN_NOT_TRUSTED');
    expect(sign).not.toHaveBeenCalled();
  });

  it('still raises the package trust error when the foreign message is not a string, without signing', async () => {
    // `message` is an ordinary writable property on third-party errors; a non-string there must
    // not turn a trust verdict into a raw TypeError from string handling.
    const foreign = new ForeignTrustError('CHAIN_NOT_TRUSTED', SOURCE);
    foreign.message = 42 as unknown as string;
    const { result, sign } = attemptEvm(rejectingFor(SOURCE, foreign));
    const err = await trustFailure(result);

    expect(err.code).toBe('CHAIN_NOT_TRUSTED');
    expect(err.network).toBe(SOURCE);
    expect(err.message).toBeTypeOf('string');
    expect(err.message.startsWith('atum-escrow:')).toBe(true);
    expect(err.cause).toBe(foreign);
    expect(sign).not.toHaveBeenCalled();
  });

  // A name alone, a code alone, or neither must not let an arbitrary rejection choose the verdict:
  // anything short of a recognisable trust error means the trust source could not answer.
  const unrecognised: ReadonlyArray<{ label: string; make: () => unknown }> = [
    {
      label: 'the trust error name with an unknown code',
      make: () => new ForeignTrustError('SOMETHING_ELSE', SOURCE),
    },
    {
      label: 'the trust error name with a non-string code',
      make: () => new ForeignTrustError(42, SOURCE),
    },
    { label: 'a plain Error', make: () => new Error('resolver blew up') },
    {
      label: 'a plain Error carrying a valid code but not the trust error name',
      make: () => Object.assign(new Error('not a trust error'), { code: 'CHAIN_NOT_TRUSTED' }),
    },
    // Codes that a lookup on a plain object would find on Object.prototype: membership in the known
    // vocabulary must be an own-entry check, not "the key resolves to something".
    {
      label: "the trust error name with code 'constructor'",
      make: () => new ForeignTrustError('constructor', SOURCE),
    },
    {
      label: "the trust error name with code 'toString'",
      make: () => new ForeignTrustError('toString', SOURCE),
    },
    {
      label: "the trust error name with code '__proto__'",
      make: () => new ForeignTrustError('__proto__', SOURCE),
    },
    {
      // An array of one string stringifies to that string, so a check that coerces the code
      // before comparing would accept it.
      label: 'the trust error name with an array holding a known code',
      make: () => new ForeignTrustError(['CHAIN_NOT_TRUSTED'], SOURCE),
    },
  ];

  it.each(unrecognised)(
    'reports TRUST_SOURCE_UNAVAILABLE for $label, without signing',
    async ({ make }) => {
      const original = make();
      const { result, sign } = attemptEvm(rejectingFor(SOURCE, original));
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(SOURCE);
      expect(err.cause).toBe(original);
      expect(sign).not.toHaveBeenCalled();
    },
  );
});

/** Answer every chain from `table` except `network`, whose answer is `answer(roles)`. */
function answeringFor(
  table: Record<string, TrustedRoles>,
  network: string,
  answer: (roles: Record<string, unknown>) => unknown,
) {
  return vi.fn<TrustResolver>(async (n: string) => {
    const roles = table[n];
    if (roles === undefined) throw new Error(`test trust table has no entry for ${n}`);
    if (n !== network) return roles;
    return answer({ ...roles } as unknown as Record<string, unknown>) as TrustedRoles;
  });
}

describe('AtumEscrowClientScheme — a trust resolver answering a non-object', () => {
  const nonObjects: ReadonlyArray<{ label: string; value: unknown }> = [
    { label: 'undefined', value: undefined },
    { label: 'null', value: null },
    { label: 'a string', value: 'trusted' },
    { label: 'a number', value: 42 },
    { label: 'an empty array', value: [] },
    { label: 'an array holding the roles', value: [sourceRoles] },
  ];

  it.each(nonObjects)(
    'refuses TRUST_SOURCE_UNAVAILABLE for the source chain when it answers $label, without signing',
    async ({ value }) => {
      const { result, sign } = attemptEvm(answeringFor(evmTable, SOURCE, () => value));
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(SOURCE);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it.each(nonObjects)(
    'refuses TRUST_SOURCE_UNAVAILABLE for the destination chain when it answers $label, never falling back to the source roles',
    async ({ value }) => {
      // The 402 names the SOURCE chain's proxy and a source-listed token as the destination asset,
      // so the source roles would make it payable: only a client that refuses the missing
      // destination answer, rather than reusing the source chain's, refuses it.
      const atum = (evmRequirement.extra as { atum: Record<string, unknown> }).atum;
      const payableOnSourceRoles: PaymentRequirements = {
        ...evmRequirement,
        extra: {
          atumResource: 'GET /paid',
          atum: {
            ...atum,
            fulfillmentProxy: SOURCE_FULFILLMENT_PROXY,
            destination: {
              ...(atum.destination as Record<string, unknown>),
              asset: SOURCE_ASSET,
            },
          },
        },
      };
      const { result, sign } = attemptEvm(
        answeringFor(evmTable, DEST, () => value),
        payableOnSourceRoles,
      );
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(DEST);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: 'source', network: SOURCE },
    { label: 'destination', network: DEST },
  ])(
    'refuses TRUST_SOURCE_UNAVAILABLE when the $label chain answers an array carrying every well-formed role, without signing',
    async ({ network }) => {
      // Property-by-property checks alone would accept this: every role and token reads exactly as
      // the trusted answer's. An array is still not a roles object, so the shape check must reject
      // it as a whole rather than field by field.
      const { result, sign } = attemptEvm(
        answeringFor(evmTable, network, (r) => Object.assign([], r)),
      );
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(network);
      expect(sign).not.toHaveBeenCalled();
    },
  );
});

describe('AtumEscrowClientScheme — a trust resolver answering a malformed roles object', () => {
  type Mutate = (roles: Record<string, unknown>) => unknown;
  const withToken =
    (patch: (token: Record<string, unknown>) => Record<string, unknown>): Mutate =>
    (roles) => ({
      ...roles,
      tokens: (roles.tokens as ReadonlyArray<Record<string, unknown>>).map(patch),
    });
  const without =
    (key: string): Mutate =>
    (roles) => {
      const copy = { ...roles };
      delete copy[key];
      return copy;
    };

  // Every role is shape-checked on every chain, including the roles that chain's comparisons never
  // read (the source chain's proxy when the payment is delivered elsewhere, the destination chain's
  // escrow, reserver and releaser): an answer with a blank role is not a trustworthy answer, and a
  // check on the compared fields alone would let it through.
  const ROLES = [
    'escrowContract',
    'quoteSelector',
    'fulfillmentVerifierAccount',
    'fulfillmentProxy',
  ] as const;
  const roleCases: ReadonlyArray<{ label: string; mutate: Mutate }> = ROLES.flatMap((role) => [
    { label: `${role} missing`, mutate: without(role) },
    { label: `${role} empty`, mutate: (r: Record<string, unknown>) => ({ ...r, [role]: '' }) },
    { label: `${role} a number`, mutate: (r: Record<string, unknown>) => ({ ...r, [role]: 42 }) },
    { label: `${role} null`, mutate: (r: Record<string, unknown>) => ({ ...r, [role]: null }) },
  ]);

  const tokenCases: ReadonlyArray<{ label: string; mutate: Mutate }> = [
    { label: 'tokens missing', mutate: without('tokens') },
    { label: 'tokens an object', mutate: (r) => ({ ...r, tokens: {} }) },
    { label: 'tokens a string', mutate: (r) => ({ ...r, tokens: 'USDC' }) },
    { label: 'tokens null', mutate: (r) => ({ ...r, tokens: null }) },
    { label: 'a token entry that is null', mutate: (r) => ({ ...r, tokens: [null] }) },
    { label: 'a token entry that is a string', mutate: (r) => ({ ...r, tokens: ['USDC'] }) },
    { label: 'a token entry that is a number', mutate: (r) => ({ ...r, tokens: [6] }) },
    {
      label: 'a token missing its symbol',
      mutate: withToken(({ symbol: _symbol, ...rest }) => rest),
    },
    { label: 'a token with an empty symbol', mutate: withToken((t) => ({ ...t, symbol: '' })) },
    { label: 'a token with a numeric symbol', mutate: withToken((t) => ({ ...t, symbol: 1 })) },
    {
      label: 'a token missing its address',
      mutate: withToken(({ address: _address, ...rest }) => rest),
    },
    { label: 'a token with an empty address', mutate: withToken((t) => ({ ...t, address: '' })) },
    { label: 'a token with a numeric address', mutate: withToken((t) => ({ ...t, address: 42 })) },
    {
      // Iterable and holding well-formed tokens, but not the array the roles promise.
      label: 'tokens a Set of well-formed tokens',
      mutate: (r) => ({ ...r, tokens: new Set(r.tokens as ReadonlyArray<unknown>) }),
    },
    {
      // A function carries properties like an object but is not a token record.
      label: 'a token entry that is a function carrying every token field',
      mutate: withToken((t) => Object.assign(() => undefined, t)),
    },
    // Whitespace names nothing, so it is as blank as ''.
    { label: 'a token whose symbol is a space', mutate: withToken((t) => ({ ...t, symbol: ' ' })) },
    {
      label: 'a token whose address is a tab',
      mutate: withToken((t) => ({ ...t, address: '\t' })),
    },
    {
      // The real token is kept and still matches, so the payment never looks this one up: only
      // the shape check can refuse it.
      label: 'an extra unused token whose symbol and address are whitespace',
      mutate: (r) => ({
        ...r,
        tokens: [
          ...(r.tokens as ReadonlyArray<unknown>),
          { symbol: ' ', address: '\t', decimals: 6 },
        ],
      }),
    },
    // Unusable `decimals` on an otherwise well-formed token is not listed here: that token is
    // refused as an untrusted asset rather than the whole answer as unavailable, which the
    // client's cap tests already pin.
  ];

  const schemeCases: ReadonlyArray<{ label: string; mutate: Mutate }> = [
    { label: 'svmMessageScheme a number', mutate: (r) => ({ ...r, svmMessageScheme: 1 }) },
    { label: 'svmMessageScheme null', mutate: (r) => ({ ...r, svmMessageScheme: null }) },
  ];

  const malformed = [...roleCases, ...tokenCases, ...schemeCases];

  it.each(malformed)(
    'refuses TRUST_SOURCE_UNAVAILABLE for the source chain when it answers with $label, without signing',
    async ({ mutate }) => {
      const { result, sign } = attemptEvm(answeringFor(evmTable, SOURCE, mutate));
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(SOURCE);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it.each(malformed)(
    'refuses TRUST_SOURCE_UNAVAILABLE for the destination chain when it answers with $label, without signing',
    async ({ mutate }) => {
      // The source chain's answer is well-formed, so only the destination answer is at fault.
      const { result, sign } = attemptEvm(answeringFor(evmTable, DEST, mutate));
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(DEST);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  // A role of only whitespace names no address, so it is as blank as ''. The first two rows sit on
  // a chain whose checks never compare that role, so only the shape check can refuse them.
  it.each([
    {
      label: 'source fulfillmentProxy a tab',
      network: SOURCE,
      role: 'fulfillmentProxy',
      value: '\t',
    },
    {
      label: 'destination escrowContract a space',
      network: DEST,
      role: 'escrowContract',
      value: ' ',
    },
    {
      label: 'destination quoteSelector a space',
      network: DEST,
      role: 'quoteSelector',
      value: ' ',
    },
    {
      label: 'destination fulfillmentVerifierAccount a tab',
      network: DEST,
      role: 'fulfillmentVerifierAccount',
      value: '\t',
    },
    {
      label: 'source escrowContract a space and newline',
      network: SOURCE,
      role: 'escrowContract',
      value: ' \n',
    },
  ])(
    'refuses TRUST_SOURCE_UNAVAILABLE when the answer has $label, without signing',
    async ({ network, role, value }) => {
      const { result, sign } = attemptEvm(
        answeringFor(evmTable, network, (r) => ({ ...r, [role]: value })),
      );
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(network);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  // An empty token list is a valid answer that vouches for no token: the trust source did answer,
  // so the refusal is about the asset, not about the source being unavailable.
  it.each([
    { label: 'source', network: SOURCE },
    { label: 'destination', network: DEST },
  ])(
    'refuses UNTRUSTED_ASSET, not TRUST_SOURCE_UNAVAILABLE, when the $label chain vouches for no token',
    async ({ network }) => {
      const { result, sign } = attemptEvm(
        answeringFor(evmTable, network, (r) => ({ ...r, tokens: [] })),
      );
      const err = await trustFailure(result);

      expect(err.code).toBe('UNTRUSTED_ASSET');
      expect(err.network).toBe(network);
      expect(sign).not.toHaveBeenCalled();
    },
  );
});

describe('AtumEscrowClientScheme — answer validation keeps the Solana message-scheme guard', () => {
  it('still refuses a well-formed Solana answer naming a text scheme with UNSUPPORTED_ESCROW_SCHEME, without signing', async () => {
    // Shape-checking the answer must not rebuild it without the scheme and so drop the refusal.
    const { result, sign } = attemptSolana(
      answeringFor(solanaTable, SOLANA, (r) => ({ ...r, svmMessageScheme: 'escrow-text-v1' })),
    );
    const err = await trustFailure(result);

    expect(err.code).toBe('UNSUPPORTED_ESCROW_SCHEME');
    expect(err.network).toBe(SOLANA);
    expect(err.actual).toBe('escrow-text-v1');
    expect(sign).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'null', value: null },
    { label: 'a number', value: 1 },
  ])(
    'refuses TRUST_SOURCE_UNAVAILABLE for a Solana source whose svmMessageScheme is $label, rather than signing it as the hash scheme',
    async ({ value }) => {
      // A non-string scheme is not "absent": treating it as the default would sign for an escrow
      // whose message format the trust source never actually stated.
      const { result, sign } = attemptSolana(
        answeringFor(solanaTable, SOLANA, (r) => ({ ...r, svmMessageScheme: value })),
      );
      const err = await trustFailure(result);

      expect(err.code).toBe('TRUST_SOURCE_UNAVAILABLE');
      expect(err.network).toBe(SOLANA);
      expect(sign).not.toHaveBeenCalled();
    },
  );

  it('signs a well-formed Solana answer whose svmMessageScheme is the empty hash scheme', async () => {
    // Discriminator for the refusals above: the corridor and fixtures themselves are payable.
    const { result, sign } = attemptSolana(
      answeringFor(solanaTable, SOLANA, (r) => ({ ...r, svmMessageScheme: '' })),
    );

    await expect(result).resolves.toBeDefined();
    expect(sign).toHaveBeenCalledTimes(1);
  });
});

describe('AtumEscrowClientScheme — a trust answer is read once', () => {
  /**
   * A resolver's answer may hold accessors whose value changes between reads. If the client
   * validated one read and then used another, a value that passed the checks would not be the one
   * the payment is built from. Reading the answer once is what makes validation mean anything, so
   * an answer whose FIRST read is well-formed and trusted builds exactly the payment the plain
   * answer builds, whatever later reads would have returned.
   */
  const ATTACKER = '0xBcd4042DE499D14e55001CcbB24a551F3b954096';

  /** A value that reads as `first` once, then as `later` on every read after. */
  function changingAfterFirstRead<T extends object>(
    target: T,
    key: string,
    first: unknown,
    later: unknown,
  ): T {
    let reads = 0;
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => (reads++ === 0 ? first : later),
    });
    return target;
  }

  /** The payload a plain, well-formed answer builds: the only acceptable outcome below. */
  async function baselinePayload(): Promise<unknown> {
    const { result } = attemptEvm(answeringFor(evmTable, SOURCE, (r) => r));
    return (await result).payload;
  }

  it.each([
    { label: "'6'", network: SOURCE, later: '6' },
    { label: '78', network: SOURCE, later: 78 },
    { label: "'6'", network: DEST, later: '6' },
    { label: '78', network: DEST, later: 78 },
  ])(
    'builds the payment as for 6 decimals when the $network token reads 6 first and $label after',
    async ({ network, later }) => {
      const roles = evmTable[network]!;
      const token = changingAfterFirstRead({ ...roles.tokens[0]! }, 'decimals', 6, later);
      const trust = answeringFor(evmTable, network, (r) => ({ ...r, tokens: [token] }));
      const { result, sign } = attemptEvm(trust);

      // Resolving rules out both a raw TypeError and a refusal driven by a later read; equality
      // with the plain answer's payload rules out a cap computed from the later value.
      const built = await result;
      expect(built.payload).toEqual(await baselinePayload());
      expect(sign).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { label: 'the attacker address', later: ATTACKER },
    { label: 'an empty string', later: '' },
  ])(
    'builds the payment toward the trusted escrow when escrowContract reads trusted first and $label after',
    async ({ later }) => {
      const trust = answeringFor(evmTable, SOURCE, (r) =>
        changingAfterFirstRead({ ...r }, 'escrowContract', ESCROW, later),
      );
      const { result, sign } = attemptEvm(trust);

      const built = await result;
      expect(built.payload).toEqual(await baselinePayload());
      expect(sign).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sign.mock.calls).toLowerCase()).not.toContain(ATTACKER.toLowerCase());
    },
  );

  // Each role is read once on the chain whose check compares it: the reserver and releaser on the
  // source chain, the fulfillment proxy on the destination chain.
  it.each([
    { role: 'quoteSelector', network: SOURCE, trusted: RESERVER },
    { role: 'fulfillmentVerifierAccount', network: SOURCE, trusted: RELEASER },
    { role: 'fulfillmentProxy', network: DEST, trusted: DEST_FULFILLMENT_PROXY },
  ])(
    'builds the payment as from the plain answer when $role reads trusted first and the attacker after',
    async ({ role, network, trusted }) => {
      const trust = answeringFor(evmTable, network, (r) =>
        changingAfterFirstRead({ ...r }, role, trusted, ATTACKER),
      );
      const { result, sign } = attemptEvm(trust);

      const built = await result;
      expect(built.payload).toEqual(await baselinePayload());
      expect(sign).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(sign.mock.calls).toLowerCase()).not.toContain(ATTACKER.toLowerCase());
    },
  );

  it.each([
    { field: 'address', network: SOURCE, later: ATTACKER },
    { field: 'address', network: DEST, later: ATTACKER },
    { field: 'symbol', network: SOURCE, later: 'DAI' },
    { field: 'symbol', network: DEST, later: 'DAI' },
  ])(
    'builds the payment as from the plain answer when the $network token $field reads trusted first and $later after',
    async ({ field, network, later }) => {
      const roles = evmTable[network]!;
      const original = roles.tokens[0]!;
      const first = field === 'address' ? original.address : original.symbol;
      const token = changingAfterFirstRead({ ...original }, field, first, later);
      const trust = answeringFor(evmTable, network, (r) => ({ ...r, tokens: [token] }));
      const { result, sign } = attemptEvm(trust);

      const built = await result;
      expect(built.payload).toEqual(await baselinePayload());
      expect(sign).toHaveBeenCalledTimes(1);
    },
  );

  it('refuses UNSUPPORTED_ESCROW_SCHEME when a Solana svmMessageScheme reads escrow-text-v1 first and the hash scheme after, without signing', async () => {
    // The first read is the one the trust source stated; a later '' must not turn a text-signing
    // escrow into one the client believes signs the 32-byte hash.
    const trust = answeringFor(solanaTable, SOLANA, (r) =>
      changingAfterFirstRead({ ...r }, 'svmMessageScheme', 'escrow-text-v1', ''),
    );
    const { result, sign } = attemptSolana(trust);
    const err = await trustFailure(result);

    expect(err.code).toBe('UNSUPPORTED_ESCROW_SCHEME');
    expect(err.network).toBe(SOLANA);
    expect(sign).not.toHaveBeenCalled();
  });
});

describe('AtumEscrowClientScheme — nothing a trust resolver does escapes as anything but the package error', () => {
  /**
   * A resolver is third-party code: its answer and its rejection can carry accessors that throw,
   * prototypes that are missing, or conversions that throw. Whatever happens while the client
   * reads them, the payer must get one typed refusal to branch on — never a raw TypeError — and
   * an unrecognisable rejection must never be promoted to the verdict it imitates.
   */
  function rejectingWith(network: string, rejection: unknown) {
    return vi.fn<TrustResolver>(async (n: string) => {
      if (n === network) throw rejection;
      const roles = evmTable[n];
      if (roles === undefined) throw new Error(`test trust table has no entry for ${n}`);
      return roles;
    });
  }

  /** A property whose every read throws `thrown`. */
  function throwingOnRead<T extends object>(target: T, key: PropertyKey, thrown: unknown): T {
    Object.defineProperty(target, key, {
      enumerable: true,
      configurable: true,
      get: () => {
        throw thrown;
      },
    });
    return target;
  }

  async function expectUnavailable(
    result: Promise<unknown>,
    sign: { mock: { calls: unknown[] } },
    network: string,
    cause: unknown,
  ): Promise<void> {
    const err = await failure(result);
    expect(err).toBeInstanceOf(AtumEscrowTrustError);
    const trustErr = err as AtumEscrowTrustError;
    expect(trustErr.code).toBe('TRUST_SOURCE_UNAVAILABLE');
    expect(trustErr.network).toBe(network);
    expect(trustErr.cause).toBe(cause);
    expect(typeof trustErr.message).toBe('string');
    expect(trustErr.message.startsWith('atum-escrow:')).toBe(true);
    expect(sign.mock.calls).toHaveLength(0);
  }

  it('does not recognise a plain object carrying the trust error name and a known code', async () => {
    // Only an Error can be a trust error from another copy of the package; a bare object with the
    // right keys is no evidence of a verdict.
    const rejection = {
      name: 'AtumEscrowTrustError',
      code: 'CHAIN_NOT_TRUSTED',
      message: 'atum-escrow: no trusted gateway serves eip155:8453',
    };
    const { result, sign } = attemptEvm(rejectingWith(SOURCE, rejection));
    await expectUnavailable(result, sign, SOURCE, rejection);
  });

  describe.each([
    { label: 'source', network: SOURCE },
    { label: 'destination', network: DEST },
  ])('an answer on the $label chain that throws while being read', ({ network }) => {
    it('refuses TRUST_SOURCE_UNAVAILABLE when a role getter throws, without signing', async () => {
      const thrown = new TypeError('escrowContract getter blew up');
      const trust = answeringFor(evmTable, network, (r) =>
        throwingOnRead({ ...r }, 'escrowContract', thrown),
      );
      const { result, sign } = attemptEvm(trust);
      await expectUnavailable(result, sign, network, thrown);
    });

    it.each(['symbol', 'address'])(
      'refuses TRUST_SOURCE_UNAVAILABLE when a token %s getter throws, without signing',
      async (field) => {
        const thrown = new TypeError(`token ${field} getter blew up`);
        const trust = answeringFor(evmTable, network, (r) => {
          const token = throwingOnRead({ ...evmTable[network]!.tokens[0]! }, field, thrown);
          return { ...r, tokens: [token] };
        });
        const { result, sign } = attemptEvm(trust);
        await expectUnavailable(result, sign, network, thrown);
      },
    );

    it('refuses TRUST_SOURCE_UNAVAILABLE when the tokens array iterator throws, without signing', async () => {
      const thrown = new TypeError('tokens iterator blew up');
      const trust = answeringFor(evmTable, network, (r) => {
        const tokens = [...evmTable[network]!.tokens];
        Object.defineProperty(tokens, Symbol.iterator, {
          configurable: true,
          value: () => {
            throw thrown;
          },
        });
        return { ...r, tokens };
      });
      const { result, sign } = attemptEvm(trust);
      await expectUnavailable(result, sign, network, thrown);
    });
  });

  // Recognising a foreign trust error reads its name, code and fields. If any of those reads
  // throws, recognition has failed: the outcome is the source being unavailable, never the code
  // the rejection was imitating, and never the thrown value itself.
  const hostileRejections: ReadonlyArray<{ label: string; make: () => unknown }> = [
    {
      label: 'an Error whose name getter throws',
      make: () => throwingOnRead(new Error('x'), 'name', new TypeError('name getter')),
    },
    {
      label: "an Error named 'AtumEscrowTrustError' whose code getter throws",
      make: () => {
        const e = new Error('foreign');
        e.name = 'AtumEscrowTrustError';
        return throwingOnRead(e, 'code', new TypeError('code getter'));
      },
    },
    {
      label: 'a foreign trust error with a known code whose field getter throws',
      make: () => {
        const e = Object.assign(new Error('foreign'), {
          name: 'AtumEscrowTrustError',
          code: 'UNTRUSTED_ESCROW',
          expected: '0x1111111111111111111111111111111111111111',
          actual: '0x2222222222222222222222222222222222222222',
        });
        return throwingOnRead(e, 'field', new TypeError('field getter'));
      },
    },
    { label: 'a null-prototype object', make: () => Object.create(null) as unknown },
    {
      label: 'an object whose Symbol.toPrimitive throws',
      make: () => ({
        [Symbol.toPrimitive]: () => {
          throw new TypeError('toPrimitive');
        },
      }),
    },
    {
      label: 'an Error whose message getter throws',
      make: () => throwingOnRead(new Error('x'), 'message', new TypeError('message getter')),
    },
    {
      // `instanceof` walks the prototype chain, so against this value it throws for every class,
      // this package's own included.
      label: 'an Error proxy whose getPrototypeOf trap throws',
      make: () =>
        new Proxy(new Error('x'), {
          getPrototypeOf() {
            throw new TypeError('proto trap');
          },
        }),
    },
  ];

  it.each(hostileRejections)(
    'refuses TRUST_SOURCE_UNAVAILABLE, keeping the rejection as the cause, for $label, without signing',
    async ({ make }) => {
      const rejection = make();
      const { result, sign } = attemptEvm(rejectingWith(SOURCE, rejection));
      await expectUnavailable(result, sign, SOURCE, rejection);
    },
  );
});
