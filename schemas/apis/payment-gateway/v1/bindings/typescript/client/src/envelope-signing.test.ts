import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import { Address } from '@atum-labs/stellar-escrow-encoding';
import {
  buildEnvelope,
  buildEnvelopeForAccount,
  ed25519SignerFromSecretKey,
  didForAccount,
  verificationMethodForAccount,
  signerFromEthersWallet,
  verifyEnvelope,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
  PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
} from './signing';
import type { Ed25519EnvelopeSigner, EnvelopeSigner } from './signing';
import { HOLDER_DID, MAX_HOLDER_VCS } from './envelope-signing';
import { PAYMENT_REQUEST_ENVELOPE_CONTEXT } from './pre-context.generated';

// The verifier the gateway runs. Asserting against it is what makes these tests
// about the envelope rather than about this file's own expectations.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyVP } = require('@atum-labs/ld-signing');

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CHAIN_ID = 'eip155:1';
// proof.created is inside the signed payload, so it is pinned rather than left to the clock.
const CREATED = '2026-04-01T00:00:00.000Z';

const wallet = new ethers.Wallet(PRIVATE_KEY);
const account = wallet.address.toLowerCase();
const holder = didForAccount(CHAIN_ID, account);
// No cast: a DeclarationSigner satisfies EnvelopeSigner structurally, which is the property
// that lets one signer serve all three surfaces. If this ever needs a cast, the signer types
// have diverged and an integrator has to hold two.
const signer = signerFromEthersWallet(wallet);

// A KnownToAtum credential shaped the way the verifier expects. Its proof is structural: the VP
// path does not verify embedded VC signatures unless the caller opts in, but the block must exist.
function credential() {
  return {
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v1',
    ],
    id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000acce',
    type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
    issuer: 'did:web:devnet.atum.network',
    issuanceDate: CREATED,
    credentialSubject: { id: holder, role: 'originator' },
    proof: {
      type: 'EcdsaSecp256k1RecoverySignature2020',
      created: CREATED,
      verificationMethod: `${holder}#blockchainAccountId`,
      proofPurpose: 'assertionMethod',
    },
  };
}

function options(overrides: Record<string, unknown> = {}) {
  return {
    holderVCs: [credential()],
    signer,
    holder,
    verificationMethod: verificationMethodForAccount(CHAIN_ID, account),
    challenge: 'req-envelope-1',
    domain: 'did:web:devnet.atum.network',
    created: CREATED,
    ...overrides,
  } as Parameters<typeof buildEnvelope>[0];
}

function verifyOptions(overrides: Record<string, unknown> = {}) {
  return {
    expectedChallenge: 'req-envelope-1',
    expectedDomain: 'did:web:devnet.atum.network',
    expectedHolder: holder,
    expectedDeclarationType: PAYMENT_REQUEST_ENVELOPE_TYPE,
    now: new Date(Date.parse(CREATED) + 30_000),
    maxProofAgeMs: 5 * 60 * 1000,
    maxFutureSkewMs: 30 * 1000,
    requiredVCTypes: ['KnownToAtumVerifiableCredential'],
    // Both are required, not optional. The PRE context is deliberately absent from the shared
    // loader, so a verifier that omits it cannot canonicalize a PRE at all — and without the
    // URL the type term is dropped and the envelope stops being type-bound, which the verifier
    // refuses rather than silently allowing.
    envelopeContextUrl: PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
    extraEnvelopeContexts: {
      [PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL]: PAYMENT_REQUEST_ENVELOPE_CONTEXT,
    },
    ...overrides,
  };
}

describe('buildEnvelope — positive', () => {
  it('accepts the 16 credentials the envelope schema allows', async () => {
    // Distinct ids and proofs: identical credentials are refused as indistinguishable.
    const holderVCs = Array.from({ length: 16 }, (_, i) => {
      const vc = credential();
      const n = String(i).padStart(2, '0');
      return {
        ...vc,
        id: `urn:uuid:1f1c1b3a-0000-4000-8000-0000000000${n}`,
        proof: { ...vc.proof, created: `2026-04-01T00:00:${n}.000Z` },
      };
    });
    const envelope = await buildEnvelope(options({ holderVCs }));
    expect(envelope.verifiableCredential).toHaveLength(16);
    await expect(verifyVP(envelope, verifyOptions())).resolves.toBeDefined();
  });

  it('produces a holder-signed presentation', async () => {
    const envelope = await buildEnvelope(options());

    expect(envelope.proof.proofPurpose).toBe('authentication');
    expect(envelope.proof.challenge).toBe('req-envelope-1');
    expect(envelope.proof.domain).toBe('did:web:devnet.atum.network');
    expect(envelope.proof.verificationMethod).toBe(`${holder}#blockchainAccountId`);
  });

  it('carries the PRE declaration context, not the FulfillmentQuoteEnvelope one', async () => {
    const envelope = await buildEnvelope(options());
    const context = JSON.stringify(envelope['@context']);

    expect(context).toContain('PaymentRequestEnvelope/v1/context.jsonld');
    expect(context).not.toContain('FulfillmentQuoteEnvelope');
    expect(JSON.stringify(envelope.type)).toContain(PAYMENT_REQUEST_ENVELOPE_TYPE);
  });

  it('is accepted by the verifier the gateway runs', async () => {
    const envelope = await buildEnvelope(options());
    await expect(verifyVP(envelope, verifyOptions())).resolves.toBeDefined();
  });

  it('is reproducible for the same inputs', async () => {
    const a = await buildEnvelope(options());
    const b = await buildEnvelope(options());
    expect(a.proof.jws).toBe(b.proof.jws);
  });

  it('accepts a custodial-style async signer', async () => {
    const remote: EnvelopeSigner = {
      signDigest: async (digest) => {
        await new Promise((r) => setTimeout(r, 1));
        const sig = wallet.signingKey.sign(digest);
        const out = new Uint8Array(65);
        out.set(ethers.getBytes(sig.r), 0);
        out.set(ethers.getBytes(sig.s), 32);
        out[64] = sig.yParity;
        return out;
      },
    };
    const envelope = await buildEnvelope(options({ signer: remote }));
    await expect(verifyVP(envelope, verifyOptions())).resolves.toBeDefined();
  });

  it('derives the holder identity from a chain and address', async () => {
    const envelope = await buildEnvelopeForAccount(CHAIN_ID, account, {
      holderVCs: [credential()],
      signer,
      challenge: 'req-envelope-1',
      domain: 'did:web:devnet.atum.network',
      created: CREATED,
    });

    expect(envelope.holder).toBe(holder);
    expect(envelope.proof.verificationMethod).toBe(`${holder}#blockchainAccountId`);
  });
});

describe('buildEnvelope — adversarial', () => {
  it.each([
    [
      'no credentials',
      { holderVCs: [] },
      /^buildEnvelope: holderVCs must contain at least one credential/,
    ],
    [
      'credentials not an array',
      { holderVCs: null },
      /^buildEnvelope: holderVCs must contain at least one credential/,
    ],
    ['no signer', { signer: null }, /^buildEnvelope: signer must implement signDigest/],
    [
      'a key where a signer belongs',
      { signer: PRIVATE_KEY },
      /^buildEnvelope: signer must implement signDigest/,
    ],
    [
      'an ed25519 signer without signMessage',
      { signer: { keyType: 'ed25519' } },
      /^buildEnvelope: signer must implement signDigest/,
    ],
    ['no holder', { holder: '' }, /^buildEnvelope: holder is required/],
    [
      'no verification method',
      { verificationMethod: '' },
      /^buildEnvelope: verificationMethod is required/,
    ],
    ['no challenge', { challenge: '' }, /^buildEnvelope: challenge is required/],
    ['no domain', { domain: '' }, /^buildEnvelope: domain is required/],
    [
      'a credential that is not an object',
      { holderVCs: [null] },
      /^buildEnvelope: every credential in holderVCs must be a JSON object/,
    ],
    [
      'a credential that is an array',
      { holderVCs: [[]] as never },
      /^buildEnvelope: every credential in holderVCs must be a JSON object/,
    ],
    [
      'more credentials than the envelope schema allows',
      { holderVCs: Array.from({ length: 17 }, credential) },
      /^buildEnvelope: holderVCs holds 17 credentials; the envelope schema allows at most 16/,
    ],
    [
      'a holder that is not a did:pkh',
      { holder: 'did:web:devnet.atum.network' },
      /^buildEnvelope: holder must be a did:pkh/,
    ],
    [
      'a holder spelled in upper case',
      { holder: holder.replace('did:pkh:', 'DID:PKH:') },
      /^buildEnvelope: holder must be a did:pkh/,
    ],
    [
      'a holder with a fragment',
      { holder: `${holder}#blockchainAccountId` },
      /^buildEnvelope: holder must be a did:pkh/,
    ],
  ])('refuses %s', async (_label, override, match) => {
    await expect(buildEnvelope(options(override as Record<string, unknown>))).rejects.toThrow(
      match as RegExp,
    );
  });

  it('refuses a signer that pre-applied the recovery alignment', async () => {
    const preApplied: EnvelopeSigner = {
      signDigest: (digest) => {
        const sig = wallet.signingKey.sign(digest);
        const out = new Uint8Array(65);
        out.set(ethers.getBytes(sig.r), 0);
        out.set(ethers.getBytes(sig.s), 32);
        out[64] = sig.yParity + 27;
        return out;
      },
    };
    await expect(buildEnvelope(options({ signer: preApplied }))).rejects.toThrow(
      /must not pre-apply/,
    );
  });

  it.each([
    ['too short', 64],
    ['too long', 66],
  ])('refuses a %s signature', async (_label, length) => {
    const bad: EnvelopeSigner = { signDigest: () => new Uint8Array(length) };
    await expect(buildEnvelope(options({ signer: bad }))).rejects.toThrow(/want 65/);
  });

  it('propagates a signer refusal without emitting an envelope', async () => {
    const refuses: EnvelopeSigner = {
      signDigest: () => {
        throw new Error('policy: signing denied for this payload');
      },
    };
    await expect(buildEnvelope(options({ signer: refuses }))).rejects.toThrow(
      /policy: signing denied/,
    );
  });

  it('produces an envelope a tampered copy of which does not verify', async () => {
    const envelope = await buildEnvelope(options());
    const tampered = {
      ...envelope,
      holder: 'did:pkh:eip155:1:0x000000000000000000000000000000000000dead',
    };
    await expect(verifyVP(tampered, verifyOptions())).rejects.toThrow();
  });

  it.each([
    ['a challenge from another request', { expectedChallenge: 'req-some-other-payment' }],
    ['a domain from another environment', { expectedDomain: 'did:web:production.atum.network' }],
    [
      'a holder other than the signer',
      { expectedHolder: 'did:pkh:eip155:1:0x000000000000000000000000000000000000dead' },
    ],
    [
      'acceptance as a FulfillmentQuoteEnvelope',
      { expectedDeclarationType: 'FulfillmentQuoteEnvelope' },
    ],
  ])('the verifier refuses %s', async (_label, override) => {
    const envelope = await buildEnvelope(options());
    await expect(verifyVP(envelope, verifyOptions(override))).rejects.toThrow();
  });

  // The PRE context is not on the shared loader, so a verifier that omits the overlay cannot
  // canonicalize the envelope. It must say so rather than verifying something else.
  it('cannot be verified without the PRE context overlay', async () => {
    const envelope = await buildEnvelope(options());
    await expect(
      verifyVP(envelope, verifyOptions({ extraEnvelopeContexts: undefined })),
    ).rejects.toThrow();
  });
});

// A partner's credential about this holder, signed under the partner's own context, from the
// FulfillmentQuote conformance fixtures the Go and TypeScript verifiers both check.
const FIXTURES = resolve(
  __dirname,
  '../../../../../../../declarations/FulfillmentQuote/v1/conformance/fixtures',
);
const PARTNER_CONTEXT_URL = 'https://partner.example/credentials/v1';
const fixture = (name: string) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));
const partnerCredential = () => fixture('secp256k1-ts-vc-proof-partner.json');
const partnerContexts = () => ({
  [PARTNER_CONTEXT_URL]: fixture('partner-credentials-v1-context.jsonld'),
});

function partnerOptions(overrides: Record<string, unknown> = {}) {
  return options({
    holderVCs: [credential(), partnerCredential()],
    extraCredentialContexts: partnerContexts(),
    ...overrides,
  });
}

function partnerVerifyOptions() {
  return verifyOptions({
    extraEnvelopeContexts: {
      [PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL]: PAYMENT_REQUEST_ENVELOPE_CONTEXT,
      ...partnerContexts(),
    },
  });
}

describe('buildEnvelope — partner credentials', () => {
  it('carries a partner credential, which the verifier accepts with the same context', async () => {
    const envelope = await buildEnvelope(partnerOptions());

    expect(envelope.verifiableCredential).toEqual([credential(), partnerCredential()]);
    await expect(verifyVP(envelope, partnerVerifyOptions())).resolves.toBeDefined();
  });

  it('is passed through by buildEnvelopeForAccount', async () => {
    const { holder: _h, verificationMethod: _v, ...rest } = partnerOptions();
    const envelope = await buildEnvelopeForAccount(CHAIN_ID, account, rest);
    await expect(verifyVP(envelope, partnerVerifyOptions())).resolves.toBeDefined();
  });

  it('fails without the partner context', async () => {
    await expect(
      buildEnvelope(partnerOptions({ extraCredentialContexts: undefined })),
    ).rejects.toThrow(/partner\.example\/credentials\/v1/);
  });

  it('binds a claim the partner context defines into the holder signature', async () => {
    const envelope = await buildEnvelope(partnerOptions());
    const tampered = structuredClone(envelope);
    tampered.verifiableCredential[1].credentialSubject.riskScore = 'high';

    // A secp256k1 proof over other bytes recovers some other signer.
    await expect(verifyVP(tampered, partnerVerifyOptions())).rejects.toThrow(
      /signer\/holder mismatch/,
    );
  });

  it('signs the same envelope when a supplied context is not used', async () => {
    const without = await buildEnvelope(options());
    const withUnused = await buildEnvelope(options({ extraCredentialContexts: partnerContexts() }));
    expect(withUnused).toEqual(without);
  });

  it("leaves the caller's context documents as they were", async () => {
    const contexts = partnerContexts();
    const before = structuredClone(contexts);
    await buildEnvelope(partnerOptions({ extraCredentialContexts: contexts }));

    expect(contexts).toEqual(before);
    expect(Object.isFrozen(contexts[PARTNER_CONTEXT_URL])).toBe(false);
  });

  it.each([
    ['the PaymentRequestEnvelope context', PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL],
    ['a URL under schemas.atum.xyz', 'https://schemas.atum.xyz/credentials/partner/v1'],
    ['a context the library bundles', 'https://www.w3.org/2018/credentials/v1'],
    ['a URL that is not https', 'http://partner.example/credentials/v1'],
  ])('refuses %s as a credential context', async (_label, url) => {
    const contexts = { [url]: fixture('partner-credentials-v1-context.jsonld') };
    await expect(
      buildEnvelope(partnerOptions({ extraCredentialContexts: contexts })),
    ).rejects.toThrow(/^buildEnvelope: credential context refused/);
  });

  it('refuses a context URL given where its document belongs', async () => {
    const contexts = { [PARTNER_CONTEXT_URL]: PARTNER_CONTEXT_URL };
    await expect(
      buildEnvelope(partnerOptions({ extraCredentialContexts: contexts })),
    ).rejects.toThrow(/^buildEnvelope: credential context refused/);
  });
});

// A Solana holder signs the same PaymentRequestEnvelope that quote-create and /v1/payments verify,
// with its ed25519 key.
describe('the holder checks match the envelope schemas', () => {
  it.each(['PaymentRequestEnvelope', 'AwardRequestEnvelope'])('%s', (declaration) => {
    const schema = JSON.parse(
      readFileSync(
        resolve(__dirname, `../../../../../../../declarations/${declaration}/v1/schema.json`),
        'utf8',
      ),
    ) as {
      properties: { holder: { pattern: string }; verifiableCredential: { maxItems: number } };
    };
    expect(MAX_HOLDER_VCS).toBe(schema.properties.verifiableCredential.maxItems);
    expect(HOLDER_DID.source).toBe(schema.properties.holder.pattern);
  });
});

describe('buildEnvelope — ed25519 holder', () => {
  const SOLANA_CHAIN_ID = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
  const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
  const solanaAccount = bs58.encode(keyPair.publicKey);
  const solanaHolder = didForAccount(SOLANA_CHAIN_ID, solanaAccount);

  function solanaCredential() {
    return {
      ...credential(),
      credentialSubject: { id: solanaHolder, role: 'psp' },
      proof: {
        type: 'Ed25519Signature2020',
        created: CREATED,
        verificationMethod: 'did:web:devnet.atum.network#key-1',
        proofPurpose: 'assertionMethod',
      },
    };
  }

  function solanaOptions(overrides: Record<string, unknown> = {}) {
    return options({
      holderVCs: [solanaCredential()],
      signer: ed25519SignerFromSecretKey(keyPair.secretKey),
      holder: solanaHolder,
      verificationMethod: verificationMethodForAccount(SOLANA_CHAIN_ID, solanaAccount),
      ...overrides,
    });
  }

  it('signs an envelope the verifier the gateway runs accepts', async () => {
    const envelope = await buildEnvelope(solanaOptions());

    expect(envelope.proof.type).toBe('Ed25519Signature2020');
    expect(envelope.proof.proofValue).toMatch(/^z/);
    expect(envelope.proof.jws).toBeUndefined();
    expect(JSON.stringify(envelope.type)).toContain(PAYMENT_REQUEST_ENVELOPE_TYPE);
    const verified = await verifyVP(envelope, verifyOptions({ expectedHolder: solanaHolder }));
    expect(verified.holder).toBe(solanaHolder);
    expect(verified.cryptosuite).toBe('Ed25519Signature2020');
  });

  it('signs the same bytes through a custodial-style async signer', async () => {
    const remote: Ed25519EnvelopeSigner = {
      keyType: 'ed25519',
      signMessage: async (message) => {
        await new Promise((r) => setTimeout(r, 1));
        return nacl.sign.detached(message, keyPair.secretKey);
      },
    };
    const local = await buildEnvelope(solanaOptions());
    const custodial = await buildEnvelope(solanaOptions({ signer: remote }));
    expect(custodial).toEqual(local);
  });

  it('the verifier refuses it for another holder or challenge', async () => {
    const envelope = await buildEnvelope(solanaOptions());
    const other = didForAccount(SOLANA_CHAIN_ID, bs58.encode(new Uint8Array(32).fill(9)));
    await expect(verifyVP(envelope, verifyOptions({ expectedHolder: other }))).rejects.toThrow();
    await expect(
      verifyVP(
        envelope,
        verifyOptions({ expectedHolder: solanaHolder, expectedChallenge: 'req-other' }),
      ),
    ).rejects.toThrow();
  });

  it('signs for a Stellar holder too', async () => {
    const stellarHolder = didForAccount(
      'stellar:pubnet',
      Address.account(keyPair.publicKey).toString(),
    );
    const envelope = await buildEnvelope(
      solanaOptions({
        holderVCs: [
          { ...solanaCredential(), credentialSubject: { id: stellarHolder, role: 'psp' } },
        ],
        holder: stellarHolder,
        verificationMethod: `${stellarHolder}#blockchainAccountId`,
      }),
    );
    const verified = await verifyVP(envelope, verifyOptions({ expectedHolder: stellarHolder }));
    expect(verified.holder).toBe(stellarHolder);
  });

  it.each<[string, (account: string) => string]>([
    ['no fragment', (a) => `did:pkh:${SOLANA_CHAIN_ID}:${a}`],
    ['another fragment', (a) => `did:pkh:${SOLANA_CHAIN_ID}:${a}#key-1`],
    ['an upper-case DID:PKH:SOLANA', (a) => `DID:PKH:SOLANA:${SOLANA_CHAIN_ID.split(':')[1]}:${a}`],
    [
      'the network in another case',
      (a) => `did:pkh:solana:${SOLANA_CHAIN_ID.split(':')[1].toLowerCase()}:${a}`,
    ],
  ])('signs with a verificationMethod the verifier accepts: %s', async (_label, method) => {
    const envelope = await buildEnvelope(
      solanaOptions({ verificationMethod: method(solanaAccount) }),
    );
    const verified = await verifyVP(envelope, verifyOptions({ expectedHolder: solanaHolder }));
    expect(verified.holder).toBe(solanaHolder);
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    [
      'a space in the fragment',
      { verificationMethod: `did:pkh:${SOLANA_CHAIN_ID}:${solanaAccount}#a b` },
      /^buildEnvelope: an ed25519 verificationMethod is a Solana or Stellar did:pkh/,
    ],
    [
      'a verificationMethod naming another key',
      {
        verificationMethod: verificationMethodForAccount(
          SOLANA_CHAIN_ID,
          bs58.encode(new Uint8Array(32).fill(9)),
        ),
      },
      /^buildEnvelope: verificationMethod names a key other than the holder's/,
    ],
    [
      'a verificationMethod on another network',
      { verificationMethod: `did:pkh:solana:devnet:${solanaAccount}#blockchainAccountId` },
      /^buildEnvelope: verificationMethod names solana:devnet, but the holder is on solana:/,
    ],
    [
      'a Stellar verificationMethod for a Solana holder over the same key',
      {
        verificationMethod: verificationMethodForAccount(
          'stellar:pubnet',
          Address.account(keyPair.publicKey).toString(),
        ),
      },
      /^buildEnvelope: verificationMethod names stellar:pubnet, but the holder is on solana:/,
    ],
    [
      'a holder on a chain without ed25519 accounts',
      { holder: `did:pkh:cosmos:cosmoshub-4:${solanaAccount}` },
      /^buildEnvelope: an ed25519 signer's holder is a Solana or Stellar did:pkh/,
    ],
  ])('refuses %s before signing', async (_label, override, match) => {
    const signMessage = jest.fn(() => new Uint8Array(64));
    await expect(
      buildEnvelope(solanaOptions({ signer: { keyType: 'ed25519', signMessage }, ...override })),
    ).rejects.toThrow(match);
    expect(signMessage).not.toHaveBeenCalled();
  });

  it('refuses an ed25519 signer for an EVM holder', async () => {
    await expect(
      buildEnvelope(options({ signer: ed25519SignerFromSecretKey(keyPair.secretKey) })),
    ).rejects.toThrow(/secp256k1 key, but the signer is ed25519/);
  });

  it('refuses a secp256k1 signer for a Solana holder', async () => {
    await expect(buildEnvelope(solanaOptions({ signer }))).rejects.toThrow(
      /ed25519 key: pass an ed25519 signer/,
    );
  });

  it('ed25519SignerFromSecretKey refuses a 32-byte seed', () => {
    expect(() => ed25519SignerFromSecretKey(new Uint8Array(32).fill(7))).toThrow(/64-byte/);
  });

  it("ed25519SignerFromSecretKey refuses a public half that is not its seed's", () => {
    const other = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(9)).publicKey;
    const mismatched = Uint8Array.from([...keyPair.secretKey.subarray(0, 32), ...other]);
    expect(() => ed25519SignerFromSecretKey(mismatched)).toThrow(
      /^ed25519SignerFromSecretKey: .*not the public key of its seed/,
    );
  });

  it('carries a partner credential under its supplied context', async () => {
    const partner = partnerCredential();
    const holderVCs = [
      solanaCredential(),
      { ...partner, credentialSubject: { ...partner.credentialSubject, id: solanaHolder } },
    ];
    await expect(buildEnvelope(solanaOptions({ holderVCs }))).rejects.toThrow(
      /partner\.example\/credentials\/v1/,
    );

    const envelope = await buildEnvelope(
      solanaOptions({ holderVCs, extraCredentialContexts: partnerContexts() }),
    );
    expect(envelope.proof.type).toBe('Ed25519Signature2020');
    // verifyEnvelope holds every credential to the holder, the partner's included.
    const verified = await verifyEnvelope(envelope, {
      challenge: 'req-envelope-1',
      domain: 'did:web:devnet.atum.network',
      holder: solanaHolder,
      extraCredentialContexts: partnerContexts(),
      now: new Date(Date.parse(CREATED) + 30_000),
    });
    expect(verified.holder).toBe(solanaHolder);
    expect(verified.credentials).toHaveLength(2);
  });

  // A partner context with "@propagate": false stops the credential's @context from reaching
  // its proof, and jsonld.js and json-gold disagree on what that drops: this credential names
  // the secp256k1 suite at its top level and its proof names none, so the presentation signed
  // here would fail the Go verifier's holder signature check. The context is refused instead.
  it('refuses a partner context that sets @propagate', async () => {
    const partner = partnerCredential();
    const { '@context': suite, ...proof } = partner.proof;
    const holderVCs = [
      solanaCredential(),
      {
        ...partner,
        '@context': [...partner['@context'], suite],
        credentialSubject: { ...partner.credentialSubject, id: solanaHolder },
        proof,
      },
    ];
    await expect(
      buildEnvelope(solanaOptions({ holderVCs, extraCredentialContexts: partnerContexts() })),
    ).resolves.toBeDefined();

    const document = fixture('partner-credentials-v1-context.jsonld');
    const contexts = {
      [PARTNER_CONTEXT_URL]: { '@context': { ...document['@context'], '@propagate': false } },
    };
    await expect(
      buildEnvelope(solanaOptions({ holderVCs, extraCredentialContexts: contexts })),
    ).rejects.toThrow(
      new Error(
        `buildEnvelope: credential context refused: "${PARTNER_CONTEXT_URL}" must not set @propagate`,
      ),
    );
  });

  it('ed25519SignerFromSecretKey keeps signing with the key it was given', async () => {
    const secret = Uint8Array.from(keyPair.secretKey);
    const fromCopy = ed25519SignerFromSecretKey(secret);
    const before = await buildEnvelope(solanaOptions({ signer: fromCopy }));
    secret.fill(0);
    const after = await buildEnvelope(solanaOptions({ signer: fromCopy }));
    expect(after.proof.proofValue).toBe(before.proof.proofValue);
  });
});
