// The Stellar payment requests this SDK builds, frozen in
// PaymentRequest/v1/conformance/stellar-payment-request-build-vectors.json so the Go SDK
// (BuildStellarPaymentRequestJSON) can be held to the same bytes. Each vector is the build's inputs,
// the unsigned request as JSON.stringify gives it, and the request signed by the vector's key. This
// suite fails when the SDK builds anything else; REGEN_VECTORS=1 rewrites the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import nacl from 'tweetnacl';
import { Address } from '@atum-labs/stellar-escrow-encoding';
import { verifyPaymentRequestJSON } from '@atum-labs/payment-request-sender-auth';
import { PaymentGatewayClient, createSenderSigner, signPaymentRequest } from './index';
import type { ChainDefaults } from './chain-adapters';

const VECTORS_PATH = resolve(
  __dirname,
  '../../../../../../../declarations/PaymentRequest/v1/conformance/stellar-payment-request-build-vectors.json',
);

const COMMENT =
  'Stellar PaymentRequests built by payment-gateway-client preparePaymentRequest (TypeScript) and ' +
  'BuildStellarPaymentRequestJSON (Go): the inputs, the unsigned request as the SDK serializes it, and ' +
  'the request signed by the ed25519 seed of 32 signerSeedByte bytes, whose account is the depositor. Both SDKs must build ' +
  'unsigned byte for byte, and both verifiers must accept signed. Each refusal is a build both SDKs ' +
  'refuse before anything is signed. Regenerate: REGEN_VECTORS=1 pnpm --filter ' +
  '@atum-labs/payment-gateway-client exec jest src/stellar-payment-request-vectors.test.ts';

const fill = (byte: number) => new Uint8Array(32).fill(byte);
const account = (byte: number) => Address.account(fill(byte)).toString();
const contract = (byte: number) => Address.contract(fill(byte)).toString();

// A throwaway test seed: 32 bytes of SIGNER_SEED_BYTE. The vectors carry the byte, not the 64-hex
// seed, so the secret scan has no key literal to report.
const SIGNER_SEED_BYTE = 0x5a;
const SIGNER_KEY = SIGNER_SEED_BYTE.toString(16).padStart(2, '0').repeat(32);
const DEPOSITOR = Address.account(
  nacl.sign.keyPair.fromSeed(Uint8Array.from(Buffer.from(SIGNER_KEY, 'hex'))).publicKey,
).toString();
const TOKEN = contract(0xe1);

interface VectorDefaults {
  escrowContract: string;
  quoteSelector: string;
  fulfillmentVerifierAccount: string;
  fulfillmentVerifierEndpoint: string;
  fulfillmentProxy: string;
  depositRequestHashVersion?: number;
  depositRequestHashVersions?: number[];
}

interface VectorInput {
  depositor: string;
  fulfillmentAmount: string;
  sourceAsset: string;
  destinationAccount: string;
  destinationAsset: string;
  maxSourceAmount: string;
  requestId: string;
  quoteDeadlineSeconds: number;
  fulfillmentDeadlineSeconds: number;
  deadlineSeconds?: number;
  nowMs: number;
  /** What the ledger clock reader answers: the deposit's issued_at. */
  ledgerCloseTime: string;
  /** The delegate epoch the caller supplies, as a decimal string. */
  delegateEpoch?: string;
  /** "none": the epoch reader finds no delegate record. */
  delegateReader?: 'none';
  nonce?: string;
  sourceDefaults: VectorDefaults;
  destinationFulfillmentProxy: string;
  executor?: string;
  settlerRequirements?: { blacklist?: string[]; whitelist?: string[] };
}

interface BuildVector {
  name: string;
  input: VectorInput;
  signerSeedByte: number;
  expected: {
    escrowContract: string;
    reserver: string;
    releaser: string;
    depositRequestHashV2Mode: 'enforce';
  };
  unsigned: string;
  signed: string;
}

interface RefusalVector {
  name: string;
  input: VectorInput;
}

const DEFAULTS: VectorDefaults = {
  escrowContract: contract(0xc0),
  quoteSelector: account(0x55),
  fulfillmentVerifierAccount: account(0x66),
  fulfillmentVerifierEndpoint: 'https://verifier.example',
  fulfillmentProxy: contract(0xf0),
};

const base: VectorInput = {
  depositor: DEPOSITOR,
  fulfillmentAmount: '100000',
  sourceAsset: `stellar:testnet/sep41:${TOKEN}`,
  destinationAccount: '0xc0ffee254729296a45a3885639ac7e10f9d54979',
  destinationAsset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  maxSourceAmount: '103000',
  requestId: 'req-stellar-go-ts-1',
  quoteDeadlineSeconds: 20,
  fulfillmentDeadlineSeconds: 3600,
  nowMs: Date.parse('2035-01-01T00:00:00.000Z'),
  ledgerCloseTime: String(Date.parse('2035-01-01T00:00:00.000Z') / 1000 - 4),
  delegateEpoch: '3',
  sourceDefaults: DEFAULTS,
  destinationFulfillmentProxy: '0x0000000000000000000000000000000000000002',
};

const BUILDS: { name: string; input: VectorInput }[] = [
  { name: 'v1-defaults', input: base },
  {
    name: 'v2-settler-executor-whitelist',
    input: {
      ...base,
      requestId: 'req-stellar-go-ts-2',
      sourceDefaults: { ...DEFAULTS, depositRequestHashVersions: [1, 2] },
      executor: 'settler',
      settlerRequirements: { whitelist: [account(0x77)] },
    },
  },
  {
    name: 'v2-legacy-version-field',
    input: {
      ...base,
      requestId: 'req-stellar-go-ts-3',
      sourceDefaults: { ...DEFAULTS, depositRequestHashVersion: 2 },
    },
  },
  {
    name: 'explicit-deadline-nonce-sub-second-clock',
    input: {
      ...base,
      requestId: 'req-stellar-go-ts-4',
      nowMs: Date.parse('2035-01-01T00:00:00.000Z') + 437,
      deadlineSeconds: 7200,
      nonce: '18446744073709551615',
      delegateEpoch: '18446744073709551615',
      sourceDefaults: { ...DEFAULTS, depositRequestHashVersions: [2] },
    },
  },
  {
    name: 'mixed-case-source-namespace',
    input: {
      ...base,
      requestId: 'req-stellar-go-ts-5',
      sourceAsset: `Stellar:testnet/SEP41:${TOKEN}`,
      destinationAsset: `stellar:testnet/sep41:${contract(0xe2)}`,
      destinationAccount: account(0x88),
    },
  },
];

const REFUSALS: RefusalVector[] = [
  {
    name: 'no-delegate-record',
    input: { ...base, delegateEpoch: undefined, delegateReader: 'none' },
  },
  { name: 'delegate-epoch-zero', input: { ...base, delegateEpoch: '0' } },
];

class NoFetchClient extends PaymentGatewayClient {
  async fetchChainDefaults(): Promise<ChainDefaults> {
    throw new Error('fetchChainDefaults must not be called on the offline path');
  }
}

const client = () => new NoFetchClient({ BASE: 'https://gateway.invalid' });

function prepare(input: VectorInput) {
  return client().preparePaymentRequest({
    depositor: input.depositor,
    fulfillmentAmount: input.fulfillmentAmount,
    sourceAsset: input.sourceAsset,
    destinationAccount: input.destinationAccount,
    destinationAsset: input.destinationAsset,
    maxSourceAmount: input.maxSourceAmount,
    requestId: input.requestId,
    quoteDeadlineSeconds: input.quoteDeadlineSeconds,
    fulfillmentDeadlineSeconds: input.fulfillmentDeadlineSeconds,
    ...(input.deadlineSeconds !== undefined ? { deadlineSeconds: input.deadlineSeconds } : {}),
    now: () => input.nowMs,
    stellarClockReader: async () => BigInt(input.ledgerCloseTime),
    ...(input.delegateEpoch !== undefined ? { stellarDelegateEpoch: input.delegateEpoch } : {}),
    ...(input.delegateReader === 'none'
      ? { stellarDelegateEpochReader: async () => undefined }
      : {}),
    ...(input.nonce !== undefined ? { nonce: input.nonce } : {}),
    ...(input.executor !== undefined ? { executor: input.executor as 'settler' } : {}),
    ...(input.settlerRequirements !== undefined
      ? { settlerRequirements: input.settlerRequirements }
      : {}),
    resolvedDefaults: {
      source: input.sourceDefaults,
      destination: { fulfillmentProxy: input.destinationFulfillmentProxy },
    },
  });
}

async function build(name: string, input: VectorInput): Promise<BuildVector> {
  const request = await prepare(input);
  const unsigned = JSON.stringify(request);
  const signed = JSON.stringify(
    await signPaymentRequest(
      JSON.parse(unsigned),
      createSenderSigner('stellar:testnet', { privateKey: SIGNER_KEY }),
    ),
  );
  return {
    name,
    input,
    signerSeedByte: SIGNER_SEED_BYTE,
    expected: {
      escrowContract: input.sourceDefaults.escrowContract,
      reserver: input.sourceDefaults.quoteSelector,
      releaser: input.sourceDefaults.fulfillmentVerifierAccount,
      depositRequestHashV2Mode: 'enforce',
    },
    unsigned,
    signed,
  };
}

describe('Stellar PaymentRequest build vectors (shared with the Go SDK)', () => {
  it('the SDK builds the frozen requests', async () => {
    const built = await Promise.all(BUILDS.map((b) => build(b.name, b.input)));
    if (process.env.REGEN_VECTORS === '1') {
      writeFileSync(
        VECTORS_PATH,
        JSON.stringify({ _comment: COMMENT, builds: built, refusals: REFUSALS }, null, 2) + '\n',
      );
    }
    const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as {
      builds: BuildVector[];
      refusals: RefusalVector[];
    };
    expect(doc.builds).toEqual(built);
    expect(doc.refusals).toEqual(REFUSALS);
  });

  it.each(BUILDS.map((b) => [b.name] as const))('%s: the signed request verifies', async (name) => {
    const doc = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as { builds: BuildVector[] };
    const v = doc.builds.find((b) => b.name === name)!;
    const result = verifyPaymentRequestJSON(v.signed, v.expected);
    expect(result.results[0]!.amount).toBe(v.input.maxSourceAmount);
    expect(result.results[0]!.permit.scheme).toBe('STELLAR');
  });

  it.each(REFUSALS.map((r) => [r.name, r] as const))(
    '%s: refused before anything is signed',
    async (_name, r) => {
      await expect(prepare(r.input)).rejects.toThrow(/delegate/i);
    },
  );
});
