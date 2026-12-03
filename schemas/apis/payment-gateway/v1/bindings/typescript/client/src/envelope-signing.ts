// The originator's identity envelope: a holder-signed PaymentRequestEnvelope (PRE).
//
// This is the third of the three signatures a PaymentRequest carries, and the only one that
// says WHO the originator is. `signPaymentRequest` authorizes the transfer and
// `signDeclaration` attests the document; neither identifies anyone. A request carrying a valid
// sender_auth and no envelope authorizes a transfer by an unidentified originator.
//
// The counterpart of BuildEnvelope in the Go client, and it produces the same envelope: the
// outer holder proof comes from the shared VP signer with the PRE declaration context
// overlaid, so a PRE is distinguishable from a FulfillmentQuoteEnvelope by the declaration term bound
// into the signature rather than by a field a document can simply claim.

import nacl from 'tweetnacl';
import type { PaymentRequest } from './generated/types.gen';
import { parseEd25519Did } from './ed25519-did';
import { PAYMENT_REQUEST_ENVELOPE_CONTEXT } from './pre-context.generated';

// Loaded through require rather than a static import so no type edge to the upstream package
// is created — it declares its public types against @atum-labs/schema-declarations, whose raw
// .ts entry points break any consumer that sets a tsconfig rootDir. See declaration-signing.ts.
/* eslint-disable @typescript-eslint/no-require-imports -- the require is deliberate: a
   static import would create a type edge into @atum-labs/schema-declarations, whose raw .ts
   entry points fail the DTS build with TS6059. See the comment above. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const vpSigning: any = require('@atum-labs/ld-signing');

// Re-exported from the generated module rather than retyped here. Both values are bound into the
// holder signature, and the canonical definitions live in the PaymentRequestEnvelope binding's
// version module, which the Go half also reads. Retyping them meant that if the URL ever moved,
// Go would follow and this client would keep signing under the old terms with nothing failing.
// gen-pre-context.mjs copies them at build time and `check:pre-context` fails on drift.
import {
  PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
  PAYMENT_REQUEST_ENVELOPE_TYPE,
} from './pre-context.generated';

export {
  /** The PRE declaration context IRI. Bound into the envelope and re-resolved by the verifier. */
  PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
  /** The declaration term bound into the holder signature. */
  PAYMENT_REQUEST_ENVELOPE_TYPE,
};

/**
 * Signs a 32-byte digest with the holder's secp256k1 key.
 *
 * Takes a signer, never a private key, so a holder whose key sits in a KMS, an HSM, or a
 * custodial provider can sign without it entering this process. `signerFromEthersWallet` covers
 * a local key.
 *
 * Returns 65 bytes of `r || s || v` with **v ∈ {0, 1}**. A signature whose v is already 27 or
 * 28 is refused: applying the alignment twice recovers a different holder.
 */
export interface EnvelopeSigner {
  signDigest(digest: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

/**
 * Signs the holder proof with the holder's ed25519 key, as a Solana or Stellar account holds.
 *
 * `signMessage` is handed the exact bytes the proof covers and returns the 64-byte ed25519
 * signature over them. Like {@link EnvelopeSigner}, it is a signer and never a key, so a key in a
 * KMS, an HSM or a wallet signs without entering this process. `ed25519SignerFromSecretKey`
 * covers a local key.
 */
export interface Ed25519EnvelopeSigner {
  readonly keyType: 'ed25519';
  signMessage(message: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

/** The holder's signer: {@link EnvelopeSigner} for a secp256k1 key, {@link Ed25519EnvelopeSigner} for ed25519. */
export type HolderSigner = EnvelopeSigner | Ed25519EnvelopeSigner;

/**
 * An {@link Ed25519EnvelopeSigner} over a local key: the 64-byte ed25519 secret key, as a Solana
 * `Keypair.secretKey` holds it. A 32-byte seed is refused.
 */
export function ed25519SignerFromSecretKey(secretKey: Uint8Array): Ed25519EnvelopeSigner {
  if (!(secretKey instanceof Uint8Array) || secretKey.length !== 64) {
    throw new Error(
      'ed25519SignerFromSecretKey: secretKey must be the 64-byte ed25519 secret key (a Solana ' +
        'Keypair.secretKey), not a 32-byte seed',
    );
  }
  // Copied, so a caller that later zeroes or reuses its buffer does not change what this signs.
  const key = Uint8Array.from(secretKey);
  try {
    vpSigning.assertEd25519PublicHalf(key);
  } catch (e) {
    throw new Error(`ed25519SignerFromSecretKey: ${(e as Error).message}`, { cause: e });
  }
  return { keyType: 'ed25519', signMessage: (message) => nacl.sign.detached(message, key) };
}

/**
 * A holder-signed PaymentRequestEnvelope.
 *
 * Typed rather than returned as `unknown`: a caller that has to cast cannot be told by the
 * compiler when a field it reads stops existing, and the fields below are the ones the gateway
 * checks — so getting them wrong is a rejected payment, not a type error at the call site.
 */
export interface SignedPaymentRequestEnvelope {
  '@context': string[];
  type: string[];
  holder: string;
  verifiableCredential: unknown[];
  proof: {
    type: string;
    created: string;
    verificationMethod: string;
    proofPurpose: string;
    /** Binds the envelope to one request; the gateway recomputes it. */
    challenge: string;
    /** Binds the envelope to one environment. */
    domain: string;
    /** Present for secp256k1 proofs. */
    jws?: string;
    /** Present for ed25519 proofs. */
    proofValue?: string;
  };
}

/** Inputs to {@link buildEnvelope}. Every field is required unless noted. */
export interface BuildEnvelopeOptions {
  /**
   * The originator's issuer-signed credentials, each a fully-formed W3C VC with its own
   * `@context` and `proof`.
   *
   * MUST be non-empty: the envelope schema requires at least one and the verifier rejects an
   * empty bag. An originator that holds no credential about itself cannot build one yet.
   */
  holderVCs: unknown[];

  /**
   * Signs the holder proof: an {@link EnvelopeSigner} for a secp256k1 holder (EVM, Tron), an
   * {@link Ed25519EnvelopeSigner} for an ed25519 holder (Solana, Stellar).
   */
  signer: HolderSigner;

  /** The holder's did:pkh identifier, e.g. `did:pkh:eip155:1:0xabc…`. */
  holder: string;

  /** The DID URL naming the holder's signing key, usually `holder + '#blockchainAccountId'`. */
  verificationMethod: string;

  /**
   * The cross-request replay binding: the payment's `request_hash`, which the gateway recomputes over the inner request. Use `computeRequestHash` to derive it.
   */
  challenge: string;

  /**
   * The cross-environment replay binding: the network-wide, env-suffixed did:web identifier
   * (e.g. `did:web:devnet.atum.network`). NOT service-bound — the envelope has several
   * consumers.
   */
  domain: string;

  /**
   * Anchors `proof.created`, as an ISO-8601 UTC string. Defaults to now.
   *
   * It is inside the signed payload, so pass it explicitly wherever a signature must be
   * reproducible.
   */
  created?: string;

  /**
   * The JSON-LD contexts of credentials in `holderVCs` that this library does not bundle, such as
   * a partner's own credential: context URL → the parsed context document, e.g.
   * `{ 'https://partner.example/credentials/v1': { '@context': { … } } }`. Optional; without
   * it, a credential under such a context fails with an unknown JSON-LD context error.
   *
   * The signature covers only the terms a context defines, and `verifyEnvelope` and
   * `verifyVCProof` refuse a credential with a member it does not cover. Each URL must be a plain `https://`
   * URL (printable ASCII, no user part, fragment, backslash or percent-encoded host) outside
   * `schemas.atum.xyz` and `schemas.atum.network`, and not a context this library already
   * bundles; each document must be an object with an `@context` member that only adds the
   * partner's own terms, none mapped into the W3C credentials, security or RDF namespaces or
   * under Atum's hosts (see docs/signing.md, "Partner credentials"). Anything else is refused
   * before signing.
   */
  extraCredentialContexts?: Record<string, unknown>;
}

/** Builds the did:pkh identifier for a wallet account on a CAIP-2 chain. */
export function didForAccount(chainId: string, account: string): string {
  return `did:pkh:${chainId}:${account}`;
}

/** Builds the DID URL naming a wallet account's signing key. */
export function verificationMethodForAccount(chainId: string, account: string): string {
  return `${didForAccount(chainId, account)}#blockchainAccountId`;
}

/**
 * Wraps the originator's credentials in a holder-signed PaymentRequestEnvelope and returns the
 * envelope JSON.
 *
 * It does NOT sign the inner PaymentRequest. That is a separate artifact — see
 * `signDeclaration` — and the verifier checks the two independently, asserting the inner signer
 * is this envelope's holder. Sign both with the same key, or the gateway rejects the pair.
 */
export async function buildEnvelope(
  options: BuildEnvelopeOptions,
): Promise<SignedPaymentRequestEnvelope> {
  const ed25519 = assertHolderOptions('buildEnvelope', options);
  if (!options.challenge) {
    throw new Error('buildEnvelope: challenge is required (the request_hash replay binding)');
  }
  vpSigning.checkCredentialContexts(options.extraCredentialContexts, 'buildEnvelope');
  return signHolderEnvelope(PAYMENT_REQUEST_ENVELOPE, options, ed25519);
}

/** The declaration an envelope is signed under: what tells a PRE from an AwardRequestEnvelope. */
export interface EnvelopeDeclaration {
  type: string;
  contextUrl: string;
  context: Record<string, unknown>;
}

const PAYMENT_REQUEST_ENVELOPE: EnvelopeDeclaration = {
  type: PAYMENT_REQUEST_ENVELOPE_TYPE,
  contextUrl: PAYMENT_REQUEST_ENVELOPE_CONTEXT_URL,
  context: PAYMENT_REQUEST_ENVELOPE_CONTEXT,
};

// The PaymentRequestEnvelope and AwardRequestEnvelope schemas' verifiableCredential maxItems and
// holder pattern.
export const MAX_HOLDER_VCS = 16;
export const HOLDER_DID = /^did:pkh:[a-z][a-z0-9]*:[a-zA-Z0-9._:%-]+$/;

/**
 * Checks every holder input but the challenge, and returns whether the signer is ed25519.
 * `label` names the caller in the errors.
 */
export function assertHolderOptions(
  label: string,
  options: Omit<BuildEnvelopeOptions, 'challenge'>,
): boolean {
  const { holderVCs, signer, holder, verificationMethod, domain } = options;
  if (!Array.isArray(holderVCs) || holderVCs.length === 0) {
    throw new Error(
      `${label}: holderVCs must contain at least one credential; the envelope schema ` +
        'requires one and the verifier rejects an empty bag',
    );
  }
  if (holderVCs.length > MAX_HOLDER_VCS) {
    throw new Error(
      `${label}: holderVCs holds ${holderVCs.length} credentials; the envelope schema allows at ` +
        `most ${MAX_HOLDER_VCS}`,
    );
  }
  if (holderVCs.some((vc) => typeof vc !== 'object' || vc === null || Array.isArray(vc))) {
    throw new Error(`${label}: every credential in holderVCs must be a JSON object`);
  }
  const ed25519 = isEd25519Signer(signer);
  if (!ed25519 && (!signer || typeof (signer as EnvelopeSigner).signDigest !== 'function')) {
    throw new Error(
      `${label}: signer must implement signDigest, or be an ed25519 signer with signMessage`,
    );
  }
  if (!holder) throw new Error(`${label}: holder is required`);
  if (!HOLDER_DID.test(holder)) {
    throw new Error(`${label}: holder must be a did:pkh, as didForAccount returns it`);
  }
  assertSignerFitsHolder(label, ed25519, holder);
  if (!verificationMethod) throw new Error(`${label}: verificationMethod is required`);
  if (ed25519) assertEd25519VerificationMethod(label, holder, verificationMethod);
  if (!domain) {
    throw new Error(`${label}: domain is required (the environment replay binding)`);
  }
  return ed25519;
}

/**
 * The verifier reads an ed25519 signer's key from `verificationMethod` and requires it to be the
 * holder's key, on the holder's chain compared case-insensitively. A value it cannot read, or one
 * naming another key or chain, fails here before signing.
 */
function assertEd25519VerificationMethod(
  label: string,
  holder: string,
  verificationMethod: string,
): void {
  const held = parseEd25519Did(holder);
  if (held === undefined) {
    throw new Error(`${label}: an ed25519 signer's holder is a Solana or Stellar did:pkh`);
  }
  const method = parseEd25519Did(verificationMethod);
  if (method === undefined) {
    throw new Error(
      `${label}: an ed25519 verificationMethod is a Solana or Stellar did:pkh, as ` +
        'verificationMethodForAccount returns it',
    );
  }
  if (method.chain.toLowerCase() !== held.chain.toLowerCase()) {
    throw new Error(
      `${label}: verificationMethod names ${method.chain}, but the holder is on ${held.chain}`,
    );
  }
  if (!nacl.verify(held.key, method.key)) {
    throw new Error(`${label}: verificationMethod names a key other than the holder's`);
  }
}

/** Signs the holder proof under `declaration`; the options are checked by the caller. */
export async function signHolderEnvelope(
  declaration: EnvelopeDeclaration,
  options: BuildEnvelopeOptions,
  ed25519: boolean,
): Promise<SignedPaymentRequestEnvelope> {
  const {
    holderVCs,
    signer,
    holder,
    verificationMethod,
    challenge,
    domain,
    created,
    extraCredentialContexts,
  } = options;
  const sign = ed25519 ? vpSigning.signVPEd25519WithSigner : vpSigning.signVPWithSigner;
  return sign(holderVCs, signer, {
    holder,
    verificationMethod,
    challenge,
    domain,
    created,
    // These three are what make the result a PRE or an AwardRequestEnvelope rather than a
    // FulfillmentQuoteEnvelope. The declaration type is bound into the holder signature, and the
    // overlay is what lets the signer resolve the declaration context offline — it is
    // deliberately absent from the shared loader, so omitting it fails rather than silently
    // signing under the wrong terms.
    declarationType: declaration.type,
    envelopeContextUrl: declaration.contextUrl,
    extraEnvelopeContexts: {
      // Cloned: the loader freezes what it is given, and these are the caller's objects.
      ...(extraCredentialContexts && structuredClone(extraCredentialContexts)),
      // Cloned, not passed by reference. The generated context is module state shared by
      // every call, so handing the live object to the signer means anything that mutates it
      // — a caller, or a library reaching into it — changes what this package signs for the
      // rest of the process. That failure is silent: the document still looks right and only
      // the signature differs, so it surfaces as envelopes rejected by a gateway that did
      // not see the mutation. The Go half returns a copy from ParsedContext for the same
      // reason, and a test pins both.
      [declaration.contextUrl]: structuredClone(declaration.context),
    },
  });
}

export function isEd25519Signer(signer: unknown): signer is Ed25519EnvelopeSigner {
  if (typeof signer !== 'object' || signer === null) return false;
  const candidate = signer as Partial<Ed25519EnvelopeSigner>;
  return candidate.keyType === 'ed25519' && typeof candidate.signMessage === 'function';
}

const ED25519_NAMESPACES = new Set(['solana', 'stellar']);
const SECP256K1_NAMESPACES = new Set(['eip155', 'tron']);

/**
 * Refuses a signer whose key type the holder's chain does not use: the verifier would refuse the
 * envelope, so it fails here before anything is signed.
 */
export function assertSignerFitsHolder(label: string, ed25519: boolean, holder: string): void {
  const namespace = /^did:pkh:([^:]+):/i.exec(holder)?.[1]?.toLowerCase();
  if (namespace === undefined) return;
  if (ed25519 && SECP256K1_NAMESPACES.has(namespace)) {
    throw new Error(
      `${label}: holder ${holder} signs with a secp256k1 key, but the signer is ed25519`,
    );
  }
  if (!ed25519 && ED25519_NAMESPACES.has(namespace)) {
    throw new Error(`${label}: holder ${holder} signs with an ed25519 key: pass an ed25519 signer`);
  }
}

/**
 * Convenience over {@link buildEnvelope} for the common case: derive the holder DID and
 * verification method from the wallet's chain and address.
 */
export async function buildEnvelopeForAccount(
  chainId: string,
  account: string,
  options: Omit<BuildEnvelopeOptions, 'holder' | 'verificationMethod'>,
): Promise<SignedPaymentRequestEnvelope> {
  return buildEnvelope({
    ...options,
    holder: didForAccount(chainId, account),
    verificationMethod: verificationMethodForAccount(chainId, account),
  });
}

// Re-exported so a caller can type the request it is building an envelope for.
export type { PaymentRequest };
