// The PaymentRequest document signature: a W3C Data Integrity proof over the
// URDNA2015-canonicalized request, attesting that the document came from its signer.
//
// This is NOT the transfer authorization. `signPaymentRequest` fills sender_auth and is what
// lets funds move; this attests to the document. An originator generally needs both, and a
// request carrying one without the other is not equivalent to carrying both.
//
// WHY THIS FILE EXISTS RATHER THAN A DIRECT RE-EXPORT. The upstream signing package declares
// its public types against @atum-labs/schema-declarations, which exports raw .ts sources with
// no build step. Any consumer that sets a tsconfig `rootDir` — this package does, deliberately
// — fails with TS6059 the moment those sources enter the program. That boundary is why this
// package inlines schema constants instead of depending on that workspace. So the surface is
// declared here in terms of this package's own generated types, and the upstream module is
// loaded for its behaviour only.

import bs58 from 'bs58';
import { Address } from '@atum-labs/stellar-escrow-encoding';
import type { PaymentRequest } from './generated/types.gen';
import {
  assertSignerFitsHolder,
  isEd25519Signer,
  type Ed25519EnvelopeSigner,
} from './envelope-signing';

// Loaded through require rather than a static import so no type edge to the upstream package
// is created; see the note above. tsup bundles the call because @atum-labs/* is noExternal, so
// the implementation still ships inside dist.
/* eslint-disable @typescript-eslint/no-require-imports -- the require is deliberate: a
   static import would create a type edge into @atum-labs/schema-declarations, whose raw .ts
   entry points fail the DTS build with TS6059. See the comment above. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ldSigning: any = require('@atum-labs/payment-request-ld-signing');

/** Options for {@link signDeclaration}. */
export interface SignDeclarationOptions {
  /** EVM chain id used in a secp256k1 signer's verificationMethod DID. Defaults to 1. */
  chainId?: number;
  /**
   * An ed25519 signer's verification method, as `verificationMethodForAccount` returns it for a
   * Solana or Stellar account. Required with an ed25519 signer, whose key cannot be recovered from
   * its signature; a secp256k1 signer's comes from its address, so it is refused there.
   */
  verificationMethod?: string;
  /**
   * Override for proof.created, as an ISO-8601 UTC string. Defaults to now.
   *
   * The value is inside the signed payload, so pass it explicitly wherever a signature has to
   * be reproducible — conformance fixtures and tests — and leave it unset in production.
   */
  created?: string;
}

/** A W3C Data Integrity proof as it appears on a signed PaymentRequest. */
export interface DeclarationProof {
  type: string;
  created: string;
  verificationMethod: string;
  proofPurpose: string;
  jws?: string;
  proofValue?: string;
}

/** A PaymentRequest with its `@context` and `proof` attached. */
export type SignedDeclaration = PaymentRequest & {
  '@context': string[];
  proof: DeclarationProof;
};

/**
 * The identity a verified document proof yields.
 *
 * Discriminated, and deliberately so. The two cases carry different weight, and flattening
 * them into one shape is how a self-asserted key gets read as a proven one:
 *
 * - `recovered-secp256k1`: the address is recovered FROM the signature, so it is self-evident
 *   proof of which key signed.
 * - `self-asserted-ed25519`: the public key is taken from the document's own
 *   verificationMethod. A successful verify proves the signature matches that key — NOT that
 *   the key belongs to anyone in particular. Bind it to a trusted source before relying on it.
 *
 * This mirrors the sealed Signer interface in the Go verifier, which exists for the same
 * reason.
 */
export type VerifiedDeclarationSigner =
  | { kind: 'recovered-secp256k1'; address: string; did: string }
  | { kind: 'self-asserted-ed25519'; publicKey: Uint8Array; did: string };

/** What {@link verifyDeclaration} reports about a valid proof. */
export interface VerifyDeclarationResult {
  /** The verified identity. Discriminate on `kind` before reading it. */
  signer: VerifiedDeclarationSigner;
  /** The cryptosuite that produced the proof. */
  cryptosuite: string;
}

// Defence in depth. The upstream verifier now performs this binding itself — it used to
// return the recovered address and the document's CLAIMED DID side by side without comparing
// them, so a tampered document verified "successfully" while the DID still named the honest
// signer. The check is kept here because this is the published surface: it costs a string
// comparison, and it means the SDK fails closed even against an older bundled copy of the
// library. Whichever runs first, the outcome is the same.
function assertRecoveredMatchesClaim(recovered: string, did: string): void {
  const claimed = did.slice(did.lastIndexOf(':') + 1).toLowerCase();
  if (!claimed || claimed !== recovered.toLowerCase()) {
    throw new Error(
      `verifyDeclaration: the signature recovers ${recovered}, but the document claims ` +
        `${claimed || '(no address)'}. The document has been altered since it was signed.`,
    );
  }
}

/**
 * Signs a 32-byte digest with the holder's secp256k1 key.
 *
 * This surface takes a signer rather than a private key, deliberately. A hex key forces raw key
 * material into a JavaScript string that cannot be zeroized, is copied on assignment, and lands
 * in heap snapshots and any log line that stringifies the surrounding object — and it locks out
 * every custodian, since a holder whose key sits in a KMS, an HSM, or a provider like Turnkey
 * has no key to hand over. Implement this over the provider's own digest-signing call, or use
 * {@link signerFromEthersWallet} for a local key.
 *
 * Same shape as the SenderSigner seam this package already uses for the transfer authorization,
 * and as the Go client's Secp256k1Signer.
 */
export interface DeclarationSigner {
  /** The 0x address this signer's key derives to; it becomes the did:pkh verificationMethod. */
  getAddress(): Promise<string> | string;
  /**
   * Signs a 32-byte digest, returning 65 bytes of `r || s || v` with **v ∈ {0, 1}**.
   *
   * v is the raw recovery id. The alignment the W3C suite expects is applied once downstream,
   * and a signature whose v is already 27 or 28 is REFUSED — applying it twice recovers a
   * different address, i.e. a proof that verifies as somebody else.
   */
  signDigest(digest: Uint8Array): Promise<Uint8Array> | Uint8Array;
}

/**
 * Adapts an ethers `Wallet` to {@link DeclarationSigner}, for the local-key case.
 *
 * ethers owns the key material; this borrows only the digest-signing capability. It signs a RAW
 * digest, not `signMessage`: the proof is over a canonicalized document hash, so the EIP-191
 * prefix would produce a signature that does not verify as a Data Integrity proof.
 */
export const signerFromEthersWallet: (wallet: unknown) => DeclarationSigner =
  ldSigning.signerFromEthersWallet;

// An ed25519 verificationMethod the document verifiers resolve to a key, spelled so that every
// character is covered by the proof: a value that is not a well-formed IRI drops out of the
// canonical form, and the signer's network could then be rewritten after signing. Case is folded
// in ASCII only (no `u` flag), as the Go verifier folds it.
const CAIP2_REFERENCE = /^[-_a-zA-Z0-9]{1,32}$/;
const FRAGMENT = /^[A-Za-z0-9._~-]*$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

function isEd25519Account(namespace: 'solana' | 'stellar', account: string): boolean {
  if (namespace === 'solana') {
    return BASE58.test(account) && bs58.decode(account).length === 32;
  }
  if (!/^G[A-Z2-7]{55}$/.test(account)) return false;
  try {
    Address.fromStrkey(account);
    return true;
  } catch {
    return false;
  }
}

/** The `<namespace>:<reference>` chain a well-formed ed25519 verificationMethod names. */
function ed25519VerificationMethodChain(verificationMethod: string): string | undefined {
  const hash = verificationMethod.indexOf('#');
  if (hash !== -1 && !FRAGMENT.test(verificationMethod.slice(hash + 1))) return undefined;
  const did = hash === -1 ? verificationMethod : verificationMethod.slice(0, hash);
  const parts = did.split(':');
  if (parts.length !== 5 || !/^did$/i.test(parts[0]) || !/^pkh$/i.test(parts[1])) return undefined;
  const namespace = /^solana$/i.test(parts[2])
    ? 'solana'
    : /^stellar$/i.test(parts[2])
      ? 'stellar'
      : undefined;
  if (
    namespace === undefined ||
    !CAIP2_REFERENCE.test(parts[3]) ||
    !isEd25519Account(namespace, parts[4])
  ) {
    return undefined;
  }
  return `${namespace}:${parts[3]}`;
}

/**
 * Signs a PaymentRequest document, returning a copy with `@context` and `proof` attached.
 *
 * The proof covers the URDNA2015-canonicalized document, so it is stable across key reordering
 * and whitespace. Signing artifacts and the deprecated credential carriers are excluded from
 * that hash by the signing library, and the verifier strips the identical set.
 *
 * One consequence worth knowing: canonicalization drops terms the declaration `@context` does
 * not define, so a field this package's types do not model travels inside the signed document
 * without being covered by the proof. Making a new field tamper-evident means adding it to the
 * context, not just to the payload.
 *
 * A Solana or Stellar holder signs with an ed25519 signer (`ed25519SignerFromSecretKey`, or any
 * `Ed25519EnvelopeSigner`) and passes `verificationMethod`; the same signer then signs the
 * identity envelope, whose holder must be this document's signer.
 */
export async function signDeclaration(
  request: PaymentRequest,
  signer: DeclarationSigner | Ed25519EnvelopeSigner,
  options: SignDeclarationOptions = {},
): Promise<SignedDeclaration> {
  const { verificationMethod, ...rest } = options;
  if (isEd25519Signer(signer)) {
    if (!verificationMethod) {
      throw new Error(
        'signDeclaration: an ed25519 signer needs verificationMethod, e.g. ' +
          'verificationMethodForAccount(chainId, account)',
      );
    }
    assertSignerFitsHolder('signDeclaration', true, verificationMethod.split('#')[0]);
    const chain = ed25519VerificationMethodChain(verificationMethod);
    if (chain === undefined) {
      throw new Error(
        'signDeclaration: an ed25519 verificationMethod is a Solana or Stellar did:pkh, as ' +
          'verificationMethodForAccount returns it',
      );
    }
    if (rest.chainId !== undefined) {
      throw new Error(
        'signDeclaration: chainId is for a secp256k1 signer; an ed25519 signer is named by ' +
          'verificationMethod',
      );
    }
    // The gateway reads the document's signer on the request's source chain, compared as the
    // verifiers compare chains: case-insensitively.
    const source = request.source?.asset_identifier?.split('/')[0];
    if (source !== undefined && source.toLowerCase() !== chain.toLowerCase()) {
      throw new Error(
        `signDeclaration: verificationMethod names ${chain}, but the request's source chain is ` +
          source,
      );
    }
    return ldSigning.signPaymentRequestEd25519WithSigner(request, signer, {
      verificationMethod,
      created: rest.created,
    }) as Promise<SignedDeclaration>;
  }
  if (verificationMethod !== undefined) {
    throw new Error(
      "signDeclaration: verificationMethod is for an ed25519 signer; a secp256k1 signer's " +
        'comes from its address',
    );
  }
  return ldSigning.signPaymentRequestWithSigner(
    request,
    signer,
    rest,
  ) as Promise<SignedDeclaration>;
}

/**
 * Verifies a signed PaymentRequest document and recovers its signer.
 *
 * THROWS if the proof is missing, malformed, does not verify, or — for a recovery-based
 * suite — recovers a signer other than the one the document claims. Callers branch on the
 * exception, not on a return value.
 *
 * This checks the document proof only. It says nothing about whether sender_auth authorizes a
 * transfer, nor whether the originator's identity is established.
 */
export async function verifyDeclaration(
  signed: SignedDeclaration,
): Promise<VerifyDeclarationResult> {
  const raw = (await ldSigning.verifyPaymentRequest(signed)) as {
    cryptosuite: string;
    signerDID: string;
    signerAddress: string;
    ed25519PublicKey: Uint8Array | null;
  };

  if (raw.ed25519PublicKey) {
    return {
      cryptosuite: raw.cryptosuite,
      signer: {
        kind: 'self-asserted-ed25519',
        publicKey: raw.ed25519PublicKey,
        did: raw.signerDID,
      },
    };
  }

  assertRecoveredMatchesClaim(raw.signerAddress, raw.signerDID);
  return {
    cryptosuite: raw.cryptosuite,
    signer: {
      kind: 'recovered-secp256k1',
      address: raw.signerAddress,
      did: raw.signerDID,
    },
  };
}

/**
 * Computes the canonical content hash of a PaymentRequest.
 *
 * This is the value an identity envelope binds as its `challenge`, so a caller assembling one
 * needs the same hash the gateway will recompute.
 */
export async function computeRequestHash(request: PaymentRequest): Promise<string> {
  return ldSigning.computeRequestHash(request) as Promise<string>;
}
