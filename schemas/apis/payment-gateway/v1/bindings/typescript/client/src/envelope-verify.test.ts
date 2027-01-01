// verifyEnvelope and verifyVCProof, and the envelopes this SDK builds with a partner credential,
// frozen in PaymentRequestEnvelope/v1/conformance/partner-envelope-sdk-vectors.json for the Go SDK
// to check. The vector suite fails when the SDK builds anything else; REGEN_VECTORS=1 rewrites
// the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import bs58 from 'bs58';

import type {
  IssuerKeyResolver as UpstreamIssuerKeyResolver,
  VerificationMethod as UpstreamVerificationMethod,
  VerificationMethodSet as UpstreamVerificationMethodSet,
  VerifyVCProofOptions as UpstreamVerifyVCProofOptions,
  VPVCProofErrorReason as UpstreamVPVCProofErrorReason,
  verifyVCProof as upstreamVerifyVCProof,
  VPVCProofError as UpstreamVPVCProofError,
} from '@atum-labs/ld-signing';
import {
  buildEnvelopeForAccount,
  didForAccount,
  ed25519SignerFromSecretKey,
  signerFromEthersWallet,
  verifyEnvelope,
  verifyVCProof,
  VPVCProofError,
  PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
} from './signing';
import type {
  IssuerKeyResolver,
  VerificationMethod,
  VerificationMethodSet,
  VerifyEnvelopeOptions,
  VerifyVCProofOptions,
  VPVCProofErrorReason,
} from './signing';
import { PAYMENT_REQUEST_ENVELOPE_CONTEXT } from './pre-context.generated';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const ldSigning = require('@atum-labs/ld-signing');

// The mirrored types, pinned against the upstream ones in both directions: a key either side
// gains that the other lacks fails `typecheck:tests`, and so does a member whose type changed.
type MissingKeys<Upstream, Mirror> = Exclude<keyof Upstream, keyof Mirror>;
type AssertNever<T extends never> = T;
export type _NoMissingResolverKeys = AssertNever<
  MissingKeys<UpstreamIssuerKeyResolver, IssuerKeyResolver>
>;
export type _NoExtraResolverKeys = AssertNever<
  MissingKeys<IssuerKeyResolver, UpstreamIssuerKeyResolver>
>;
export type _NoMissingMethodKeys = AssertNever<
  MissingKeys<UpstreamVerificationMethod, VerificationMethod>
>;
export type _NoExtraMethodKeys = AssertNever<
  MissingKeys<VerificationMethod, UpstreamVerificationMethod>
>;
export type _NoMissingOptionKeys = AssertNever<
  MissingKeys<UpstreamVerifyVCProofOptions, VerifyVCProofOptions>
>;
export type _NoExtraOptionKeys = AssertNever<
  MissingKeys<VerifyVCProofOptions, UpstreamVerifyVCProofOptions>
>;
export type _NoMissingReasons = AssertNever<
  Exclude<UpstreamVPVCProofErrorReason, VPVCProofErrorReason>
>;
export type _NoExtraReasons = AssertNever<
  Exclude<VPVCProofErrorReason, UpstreamVPVCProofErrorReason>
>;
export const _resolverAcceptsUpstream: IssuerKeyResolver = {} as UpstreamIssuerKeyResolver;
export const _upstreamAcceptsResolver: UpstreamIssuerKeyResolver = {} as IssuerKeyResolver;
export const _methodAcceptsUpstream: VerificationMethod = {} as UpstreamVerificationMethod;
export const _upstreamAcceptsMethod: UpstreamVerificationMethod = {} as VerificationMethod;
export const _setAcceptsUpstream: VerificationMethodSet = [] as UpstreamVerificationMethodSet;
export const _upstreamAcceptsSet: UpstreamVerificationMethodSet = [] as VerificationMethodSet;
export const _optionsAcceptUpstream: VerifyVCProofOptions = {} as UpstreamVerifyVCProofOptions;
export const _upstreamAcceptsOptions: UpstreamVerifyVCProofOptions = {} as VerifyVCProofOptions;
type SameParameters<
  A extends (...args: never[]) => unknown,
  B extends (...args: never[]) => unknown,
> = [Parameters<A>, Parameters<B>] extends [Parameters<B>, Parameters<A>] ? true : never;
export const _sameVerifyVCProofParameters: SameParameters<
  typeof verifyVCProof,
  typeof upstreamVerifyVCProof
> = true;
export const _errorAcceptsUpstream: typeof VPVCProofError = {} as typeof UpstreamVPVCProofError;
export const _sameErrorParameters: SameParameters<
  (...args: ConstructorParameters<typeof VPVCProofError>) => void,
  (...args: ConstructorParameters<typeof UpstreamVPVCProofError>) => void
> = true;

const VECTORS_PATH = resolve(
  __dirname,
  '../../../../../../../declarations/PaymentRequestEnvelope/v1/conformance/partner-envelope-sdk-vectors.json',
);
const FIXTURES = resolve(
  __dirname,
  '../../../../../../../declarations/FulfillmentQuote/v1/conformance/fixtures',
);
const fixture = (name: string) => JSON.parse(readFileSync(resolve(FIXTURES, name), 'utf8'));

const PARTNER_CONTEXT_URL = 'https://partner.example/credentials/v1';
const partnerContexts = (): Record<string, unknown> => ({
  [PARTNER_CONTEXT_URL]: fixture('partner-credentials-v1-context.jsonld'),
});
// A partner's credential about the holder, signed by the conformance issuer key.
const partnerCredential = () => fixture('secp256k1-ts-vc-proof-partner.json');
const issuerKeys: IssuerKeyResolver = {
  resolve: async () => fixture('vc-issuer-secp256k1.jwk.json').vmSet,
};

const CHAIN_ID = 'eip155:1';
const wallet = new ethers.Wallet(
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
);
const account = wallet.address.toLowerCase();
const holder = didForAccount(CHAIN_ID, account);
const otherHolder = didForAccount(CHAIN_ID, '0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
// Millisecond precision, the form the Go SDK writes, so both SDKs sign the same proof.created.
const CREATED = '2026-04-01T00:00:00.000Z';
const CHALLENGE = 'req-partner-envelope-1';
const DOMAIN = 'did:web:devnet.atum.network';

// A Solana holder, whose envelope is signed with ed25519. The Go SDK cannot build one, so the
// vectors carry it for the Go SDK to check.
const SOLANA_CHAIN_ID = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const solanaKeys = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(1));
const solanaAccount = bs58.encode(solanaKeys.publicKey);
const solanaHolder = didForAccount(SOLANA_CHAIN_ID, solanaAccount);

const at = (offsetMs: number) => new Date(Date.parse(CREATED) + offsetMs).toISOString();

// A Known to Atum credential with a structural proof: the envelope checks do not verify a
// credential's own proof, but the block must exist and match the holder's cryptosuite.
function knownToAtumCredential(subject: string, proofType = 'EcdsaSecp256k1RecoverySignature2020') {
  return {
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v1',
    ],
    id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000acce',
    type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
    issuer: 'did:web:devnet.atum.network',
    issuanceDate: CREATED,
    credentialSubject: { id: subject, role: 'originator' },
    proof: {
      type: proofType,
      created: CREATED,
      verificationMethod: 'did:web:devnet.atum.network#key-1',
      proofPurpose: 'assertionMethod',
    },
  };
}

const holderVCs = () => [knownToAtumCredential(holder), partnerCredential()];

const build = (vcs: unknown[], extra: Record<string, unknown> = {}) =>
  buildEnvelopeForAccount(CHAIN_ID, account, {
    holderVCs: vcs,
    signer: signerFromEthersWallet(wallet),
    challenge: CHALLENGE,
    domain: DOMAIN,
    created: CREATED,
    extraCredentialContexts: partnerContexts(),
    ...extra,
  });

interface CaseOptions {
  challenge: string;
  domain: string;
  holder: string;
  now: string;
  maxProofAgeMs?: number;
  /** Whether the partner context is supplied. */
  credentialContexts: boolean;
}

interface Case {
  name: string;
  why: string;
  envelope: string;
  options: CaseOptions;
  accepted: boolean;
  /** The accepted case this one differs from in one respect; the first accepted case if absent. */
  control?: string;
  /** Words each SDK's refusal contains, so a case is refused for its own reason. */
  refusedWith?: { ts: string; go: string };
}

interface Vectors {
  _comment: string;
  build: {
    chainId: string;
    account: string;
    challenge: string;
    domain: string;
    created: string;
    holderVCs: unknown[];
  };
  envelopes: Record<string, unknown>;
  cases: Case[];
}

const COMMENT =
  'Envelopes built by payment-gateway-client buildEnvelopeForAccount with a partner credential ' +
  'and its context, and the verdict verifyEnvelope gives each case: `build` holds the inputs, ' +
  '`envelopes` what was built from them or from a changed copy, and each case names an envelope, ' +
  'the verifyEnvelope options (with or without the partner context, ' +
  'FulfillmentQuote/v1/conformance/fixtures/partner-credentials-v1-context.jsonld) and whether it ' +
  'is accepted. ' +
  "An ed25519 (Solana) holder's envelope is included too. " +
  'Read by the Go client suite, which builds the same secp256k1 envelope and must give every ' +
  'case the same verdict. Regenerate: REGEN_VECTORS=1 pnpm --filter @atum-labs/payment-gateway-client exec ' +
  'jest src/envelope-verify.test.ts';

async function buildVectors(): Promise<Vectors> {
  const partner = await build(holderVCs());

  const claimFlipped = structuredClone(partner);
  claimFlipped.verifiableCredential[1].credentialSubject.riskScore = 'high';

  const aboutAnotherWallet = await build([knownToAtumCredential(otherHolder), partnerCredential()]);

  // A claim the partner context does not define, added after the partner signed: canonicalization
  // drops it, so both signatures still verify.
  const withUndefinedMember = partnerCredential();
  (withUndefinedMember.credentialSubject as Record<string, unknown>).riskTier = 'low';
  const undefinedMember = await build([knownToAtumCredential(holder), withUndefinedMember]);

  const { id: _id, ...withoutId } = knownToAtumCredential(holder);
  const credentialWithoutId = await build([withoutId, partnerCredential()]);
  const contextAsAString = await build([
    { ...knownToAtumCredential(holder), '@context': 'https://www.w3.org/2018/credentials/v1' },
    partnerCredential(),
  ]);

  const signOptions = {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: CHALLENGE,
    domain: DOMAIN,
    created: CREATED,
  };
  const fulfillmentQuoteEnvelope = await ldSigning.signVPWithSigner(
    holderVCs(),
    signerFromEthersWallet(wallet),
    { ...signOptions, extraEnvelopeContexts: partnerContexts() },
  );
  const typedProof = await ldSigning.signVPWithTypedDataSigner(holderVCs(), wallet, {
    ...signOptions,
    declarationType: PAYMENT_REQUEST_ENVELOPE_TYPE,
    envelopeContextUrl: PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
    extraEnvelopeContexts: {
      ...partnerContexts(),
      [PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL]: structuredClone(PAYMENT_REQUEST_ENVELOPE_CONTEXT),
    },
  });

  // The partner's credential about the Solana holder, signed by the same conformance issuer key.
  const { proof: partnerProof, ...partnerBody } = partnerCredential();
  const solanaPartnerCredential = await ldSigning.signVCProofSecp256k1(
    { ...partnerBody, credentialSubject: { ...partnerBody.credentialSubject, id: solanaHolder } },
    wallet.privateKey,
    {
      verificationMethod: partnerProof.verificationMethod,
      proofPurpose: 'assertionMethod',
      created: partnerProof.created,
      extraCredentialContexts: partnerContexts(),
    },
  );
  const ed25519Partner = await buildEnvelopeForAccount(SOLANA_CHAIN_ID, solanaAccount, {
    holderVCs: [
      knownToAtumCredential(solanaHolder, 'Ed25519Signature2020'),
      solanaPartnerCredential,
    ],
    signer: ed25519SignerFromSecretKey(solanaKeys.secretKey),
    challenge: CHALLENGE,
    domain: DOMAIN,
    created: CREATED,
    extraCredentialContexts: partnerContexts(),
  });
  const ed25519ClaimFlipped = structuredClone(ed25519Partner);
  ed25519ClaimFlipped.verifiableCredential[1].credentialSubject.riskScore = 'high';

  const base: CaseOptions = {
    challenge: CHALLENGE,
    domain: DOMAIN,
    holder,
    now: at(30_000),
    maxProofAgeMs: 300_000,
    credentialContexts: true,
  };
  const without = (key: keyof CaseOptions): CaseOptions => {
    const options = { ...base };
    delete options[key];
    return options;
  };
  const cases: Case[] = [
    {
      name: 'accepted',
      why: 'built by buildEnvelopeForAccount, checked with the same partner context',
      envelope: 'partner',
      options: base,
      accepted: true,
    },
    {
      name: 'no-partner-context',
      why: 'the partner credential cannot be canonicalized without its context',
      envelope: 'partner',
      options: { ...base, credentialContexts: false },
      accepted: false,
      refusedWith: {
        ts: 'unknown JSON-LD context: https://partner.example/credentials/v1',
        go: 'unknown JSON-LD context: https://partner.example/credentials/v1',
      },
    },
    {
      name: 'other-challenge',
      why: 'bound to another request',
      envelope: 'partner',
      options: { ...base, challenge: 'req-partner-envelope-2' },
      accepted: false,
      refusedWith: {
        ts: 'does not match ExpectedChallenge',
        go: 'does not match ExpectedChallenge',
      },
    },
    {
      name: 'other-domain',
      why: 'bound to another environment',
      envelope: 'partner',
      options: { ...base, domain: 'did:web:other.example' },
      accepted: false,
      refusedWith: { ts: 'does not match ExpectedDomain', go: 'does not match ExpectedDomain' },
    },
    {
      name: 'other-holder',
      why: 'the signature recovers a holder other than the one expected',
      envelope: 'partner',
      options: { ...base, holder: otherHolder },
      accepted: false,
      refusedWith: { ts: 'does not match ExpectedHolder', go: 'does not match ExpectedHolder' },
    },
    {
      name: 'partner-claim-flipped',
      why: 'riskScore, which the partner context defines, changed after signing',
      envelope: 'claimFlipped',
      options: base,
      accepted: false,
      refusedWith: {
        ts: 'does not match eip155 holder address',
        go: 'does not match eip155 holder address',
      },
    },
    {
      name: 'partner-member-undefined',
      why: 'riskTier, which no context defines, so no signature covers it',
      envelope: 'undefinedMember',
      options: base,
      accepted: false,
      refusedWith: { ts: 'credential member not signed', go: 'credential member not signed' },
    },
    {
      name: 'credential-about-another-wallet',
      why: 'a credential whose subject is not the holder',
      envelope: 'aboutAnotherWallet',
      options: base,
      accepted: false,
      refusedWith: {
        ts: 'credentialSubject.id "did:pkh:eip155:1:0x70997970c51812dc3a010c7d01b50e0d17dc79c8" does not equal VP holder',
        go: 'credentialSubject.id "did:pkh:eip155:1:0x70997970c51812dc3a010c7d01b50e0d17dc79c8" does not equal VP holder',
      },
    },
    {
      name: 'credential-without-id',
      why: 'a credential without the id the envelope schema requires',
      envelope: 'credentialWithoutId',
      options: base,
      accepted: false,
      refusedWith: {
        ts: 'malformed envelope: verifiableCredential[0] id is required',
        go: 'failed to parse FulfillmentQuoteEnvelope',
      },
    },
    {
      name: 'credential-context-as-a-string',
      why: 'a credential whose @context is a string, where the envelope schema requires a list',
      envelope: 'contextAsAString',
      options: base,
      accepted: false,
      refusedWith: {
        ts: 'malformed envelope: verifiableCredential[0] @context has the wrong JSON type',
        go: 'failed to parse FulfillmentQuoteEnvelope',
      },
    },
    {
      name: 'partner-credential-expired',
      why: 'now is after the partner credential expirationDate; the proof age is not checked',
      envelope: 'partner',
      options: { ...without('maxProofAgeMs'), now: '2027-06-01T00:00:00Z' },
      accepted: false,
      refusedWith: { ts: 'expired at 2027-01-01', go: 'expired at 2027-01-01' },
    },
    {
      name: 'proof-older-than-max-age',
      why: 'proof.created is ten minutes before now, max age five',
      envelope: 'partner',
      options: { ...base, now: at(600_000) },
      accepted: false,
      refusedWith: { ts: 'older than maxProofAgeMs', go: 'older than MaxProofAge' },
    },
    {
      name: 'proof-created-after-now',
      why: 'a proof created after now is refused',
      envelope: 'partner',
      options: { ...base, now: at(-1_000) },
      accepted: false,
      refusedWith: { ts: 'exceeds maxFutureSkewMs', go: 'exceeds MaxFutureSkew' },
    },
    {
      name: 'fulfillment-quote-envelope',
      why: 'the same holder and credentials, signed as a FulfillmentQuoteEnvelope',
      envelope: 'fulfillmentQuoteEnvelope',
      options: base,
      accepted: false,
      refusedWith: {
        ts: 'does not contain expectedDeclarationType',
        go: 'does not contain ExpectedDeclarationType',
      },
    },
    {
      name: 'typed-holder-proof',
      why: "the holder proof in the EIP-712 form a payer's wallet signs, which is not accepted",
      envelope: 'typedProof',
      options: base,
      accepted: false,
      refusedWith: {
        ts: 'does not match eip155 holder address',
        go: 'does not match eip155 holder address',
      },
    },
    {
      name: 'ed25519-holder-accepted',
      why: 'a Solana holder, signing with ed25519, carrying a partner credential about itself',
      envelope: 'ed25519Partner',
      options: { ...base, holder: solanaHolder },
      accepted: true,
    },
    {
      name: 'ed25519-no-partner-context',
      why: 'the partner credential cannot be canonicalized without its context',
      envelope: 'ed25519Partner',
      options: { ...base, holder: solanaHolder, credentialContexts: false },
      accepted: false,
      control: 'ed25519-holder-accepted',
      refusedWith: {
        ts: 'unknown JSON-LD context: https://partner.example/credentials/v1',
        go: 'unknown JSON-LD context: https://partner.example/credentials/v1',
      },
    },
    {
      name: 'ed25519-partner-claim-flipped',
      why: 'riskScore, which the partner context defines, changed after the holder signed',
      envelope: 'ed25519ClaimFlipped',
      options: { ...base, holder: solanaHolder },
      accepted: false,
      control: 'ed25519-holder-accepted',
      refusedWith: {
        ts: 'ed25519 signature verification failed',
        go: 'ed25519 VP signature verification failed',
      },
    },
  ];

  return {
    _comment: COMMENT,
    build: {
      chainId: CHAIN_ID,
      account,
      challenge: CHALLENGE,
      domain: DOMAIN,
      created: CREATED,
      holderVCs: holderVCs(),
    },
    envelopes: {
      partner,
      claimFlipped,
      undefinedMember,
      aboutAnotherWallet,
      credentialWithoutId,
      contextAsAString,
      fulfillmentQuoteEnvelope,
      typedProof,
      ed25519Partner,
      ed25519ClaimFlipped,
    },
    cases,
  };
}

function optionsOf(c: CaseOptions): VerifyEnvelopeOptions {
  return {
    challenge: c.challenge,
    domain: c.domain,
    holder: c.holder,
    now: new Date(c.now),
    maxProofAgeMs: c.maxProofAgeMs,
    extraCredentialContexts: c.credentialContexts ? partnerContexts() : undefined,
  };
}

describe('partner-envelope-sdk-vectors', () => {
  let built: Vectors;

  beforeAll(async () => {
    built = await buildVectors();
    if (process.env.REGEN_VECTORS === '1') {
      writeFileSync(VECTORS_PATH, JSON.stringify(built, null, 2) + '\n');
    }
  });

  it('the committed file is what the SDK builds today', () => {
    expect(JSON.parse(readFileSync(VECTORS_PATH, 'utf8'))).toEqual(built);
  });

  it('every case gets its verdict', async () => {
    for (const c of built.cases) {
      const verdict = verifyEnvelope(built.envelopes[c.envelope] as object, optionsOf(c.options));
      if (c.accepted) {
        await expect(verdict).resolves.toBeDefined();
      } else {
        await expect(verdict).rejects.toThrow(c.refusedWith!.ts);
      }
    }
  });

  // Without the control, every refusal above could come from one broken input.
  it('each refused case differs from the accepted one in one respect', async () => {
    const firstAccepted = built.cases.find((c) => c.accepted)!;
    for (const c of built.cases.filter((c) => !c.accepted)) {
      const accepted = c.control ? built.cases.find((a) => a.name === c.control)! : firstAccepted;
      const sameEnvelope = c.envelope === accepted.envelope;
      const sameOptions = JSON.stringify(c.options) === JSON.stringify(accepted.options);
      expect([c.name, sameEnvelope !== sameOptions]).toEqual([c.name, true]);
    }
  });
});

describe('verifyEnvelope', () => {
  const options = (overrides: Partial<VerifyEnvelopeOptions> = {}): VerifyEnvelopeOptions => ({
    challenge: CHALLENGE,
    domain: DOMAIN,
    holder,
    now: new Date(at(30_000)),
    extraCredentialContexts: partnerContexts(),
    ...overrides,
  });

  it('returns the holder, the cryptosuite and every credential', async () => {
    const envelope = await build(holderVCs());
    await expect(verifyEnvelope(envelope, options())).resolves.toEqual({
      holder,
      cryptosuite: 'EcdsaSecp256k1RecoverySignature2020',
      credentials: holderVCs(),
    });
  });

  // Only a credential under a supplied context is checked: Atum's own credentials are read as
  // before.
  it('does not check the members of a credential under bundled contexts only', async () => {
    const known = { ...knownToAtumCredential(holder), note: 'not in any context' };
    const envelope = await build([known, partnerCredential()]);
    await expect(verifyEnvelope(envelope, options())).resolves.toBeDefined();
  });

  it('takes the envelope as JSON text', async () => {
    const envelope = await build(holderVCs());
    await expect(verifyEnvelope(JSON.stringify(envelope), options())).resolves.toBeDefined();
  });

  it('checks the dates against the current time when now is absent', async () => {
    const created = new Date(Date.now() - 1_000).toISOString();
    // Known-to-Atum only: the partner fixture credential carries a fixed expirationDate.
    const envelope = await build([knownToAtumCredential(holder)], {
      created,
      challenge: 'req-now',
    });
    await expect(
      verifyEnvelope(envelope, options({ challenge: 'req-now', now: undefined })),
    ).resolves.toBeDefined();
  });

  it.each([
    ['an invalid Date', new Date(NaN)],
    ['null', null],
    ['an ISO string', '2026-04-01T00:00:30Z'],
  ])('refuses now as %s', async (_label, now) => {
    const envelope = await build(holderVCs());
    await expect(
      verifyEnvelope(envelope, options({ now: now as unknown as Date })),
    ).rejects.toThrow(/options\.now is required and must be a valid Date/);
  });

  it.each([['challenge'], ['domain'], ['holder']] as const)('requires %s', async (key) => {
    const envelope = await build(holderVCs());
    await expect(verifyEnvelope(envelope, options({ [key]: '' }))).rejects.toThrow(
      `verifyEnvelope: ${key} is required`,
    );
  });

  it.each([
    ['the PaymentRequestEnvelope context', PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL],
    ['a URL under schemas.atum.xyz', 'https://schemas.atum.xyz/credentials/partner/v1'],
    ['a context this library bundles', 'https://www.w3.org/2018/credentials/v1'],
    ['a URL that is not https', 'http://partner.example/credentials/v1'],
  ])('refuses %s as a credential context', async (_label, url) => {
    const envelope = await build(holderVCs());
    const document = partnerContexts()[PARTNER_CONTEXT_URL];
    await expect(
      verifyEnvelope(envelope, options({ extraCredentialContexts: { [url]: document } })),
    ).rejects.toThrow(/^verifyEnvelope: credential context refused/);
  });

  it("leaves the caller's context documents as they were", async () => {
    const envelope = await build(holderVCs());
    const contexts = partnerContexts();
    const before = structuredClone(contexts);
    await verifyEnvelope(envelope, options({ extraCredentialContexts: contexts }));

    expect(contexts).toEqual(before);
    expect(Object.isFrozen(contexts[PARTNER_CONTEXT_URL])).toBe(false);
  });
});

describe('verifyVCProof', () => {
  it("throws the bundled verifier's error", () => {
    expect(VPVCProofError).toBe(ldSigning.VPVCProofError);
  });

  it("verifies a partner credential against its issuer's key with the partner context", async () => {
    await expect(
      verifyVCProof(partnerCredential(), issuerKeys, {
        extraCredentialContexts: partnerContexts(),
      }),
    ).resolves.toBeUndefined();
  });

  it('verifies an issuer written as an object with an id: the same issuer, under the same signature', async () => {
    const vc = { ...partnerCredential(), issuer: { id: partnerCredential().issuer } };
    await expect(
      verifyVCProof(vc, issuerKeys, { extraCredentialContexts: partnerContexts() }),
    ).resolves.toBeUndefined();
  });

  // A credential with an empty issuer, signed with a key its resolver answers for under a relative
  // id: the key check would read "<issuer>#" as "#".
  it('refuses an empty issuer', async () => {
    const relativeKey = '#key-1';
    const { proof: _proof, ...body } = partnerCredential();
    const vc = await ldSigning.signVCProofSecp256k1({ ...body, issuer: '' }, wallet.privateKey, {
      verificationMethod: relativeKey,
      proofPurpose: 'assertionMethod',
      created: '2026-01-01T00:00:00Z',
      extraCredentialContexts: partnerContexts(),
    });
    const [key] = await issuerKeys.resolve('did:web:atumlabs.xyz');
    const resolver: IssuerKeyResolver = { resolve: async () => [{ ...key, id: relativeKey }] };
    const refusal = verifyVCProof(vc, resolver, { extraCredentialContexts: partnerContexts() });
    await expect(refusal).rejects.toMatchObject({ reason: 'malformedQuote' });
  });

  it('refuses a claim the partner context defines, changed after signing', async () => {
    const vc = partnerCredential();
    vc.credentialSubject.riskScore = 'high';
    const refusal = verifyVCProof(vc, issuerKeys, { extraCredentialContexts: partnerContexts() });
    await expect(refusal).rejects.toBeInstanceOf(VPVCProofError);
    await expect(refusal).rejects.toMatchObject({ reason: 'signatureInvalid' });
  });

  it('refuses a member the partner context does not define, added after signing', async () => {
    const vc = partnerCredential();
    (vc.credentialSubject as Record<string, unknown>).riskTier = 'low';
    await expect(
      verifyVCProof(vc, issuerKeys, { extraCredentialContexts: partnerContexts() }),
    ).rejects.toThrow(
      'verifyVCProof: credential member not signed: a member no context defines, which no signature covers',
    );
  });

  it('refuses a credential without the id the envelope schema requires', async () => {
    const { id: _id, ...withoutId } = partnerCredential();
    const refusal = verifyVCProof(withoutId, issuerKeys, {
      extraCredentialContexts: partnerContexts(),
    });
    await expect(refusal).rejects.toBeInstanceOf(VPVCProofError);
    await expect(refusal).rejects.toThrow(/malformed credential: id is required/);
  });

  it('refuses a credential context under schemas.atum.xyz', async () => {
    const refusal = verifyVCProof(partnerCredential(), issuerKeys, {
      extraCredentialContexts: {
        'https://schemas.atum.xyz/credentials/partner/v1': partnerContexts()[PARTNER_CONTEXT_URL],
      },
    });
    await expect(refusal).rejects.toMatchObject({ reason: 'malformedQuote' });
  });

  // The issuer's key, also pinned under another issuer's DID: a resolver that answers with its
  // pinned keys whoever is asked would let that other issuer's proof stand for this issuer. One DID
  // starts with the issuer's own, so only the "#" after it tells them apart.
  it.each(['did:web:other-issuer.example#key-1', 'did:web:atumlabs.xyz.evil.example#key-1'])(
    'refuses a key of another issuer: %s',
    async (otherKey) => {
      const { proof: _proof, ...body } = partnerCredential();
      const vc = await ldSigning.signVCProofSecp256k1(body, wallet.privateKey, {
        verificationMethod: otherKey,
        proofPurpose: 'assertionMethod',
        created: '2026-01-01T00:00:00Z',
        extraCredentialContexts: partnerContexts(),
      });
      const [key] = await issuerKeys.resolve('did:web:atumlabs.xyz');
      const resolver: IssuerKeyResolver = { resolve: async () => [{ ...key, id: otherKey }, key] };
      const refusal = verifyVCProof(vc, resolver, { extraCredentialContexts: partnerContexts() });
      await expect(refusal).rejects.toMatchObject({ reason: 'issuerKeyMismatch' });
      await expect(refusal).rejects.toThrow(/is not a key of issuer/);
    },
  );

  it.each([holder, holder.replace(/^did:pkh:/, 'DID:PKH:')])(
    'refuses a credential issued by a did:pkh account: %s',
    async (issuer) => {
      const vc = {
        ...partnerCredential(),
        issuer,
        proof: {
          ...partnerCredential().proof,
          verificationMethod: `${issuer}#blockchainAccountId`,
        },
      };
      const refusal = verifyVCProof(vc, issuerKeys, { extraCredentialContexts: partnerContexts() });
      await expect(refusal).rejects.toMatchObject({ reason: 'issuerNotHolder' });
    },
  );
});
