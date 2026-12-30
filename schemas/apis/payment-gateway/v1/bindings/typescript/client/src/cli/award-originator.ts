/**
 * `--credential`: the originator's identity, signed with the raw key of the account it names.
 *
 * `award-quote` presents it on an award, signed with the same key as the deposit, as the quote
 * request's `source.account`. `send-payment` and `request-quote` sign the request they send as a
 * document and attach a presentation bound to it, both with the key of its `source.account`.
 */

import { readFileSync } from 'fs';
import { ethers } from 'ethers';
import { parseAssetIdentifier } from '../asset-identifier';
import { createAwardOriginator, dryRun, type AwardOriginator } from '../award-envelope';
import { secretKeyFromPrivate } from '../chain-adapters/solana';
import {
  computeRequestHash,
  signDeclaration,
  signerFromEthersWallet,
  type DeclarationRequest,
  type DeclarationSigner,
  type SignedDeclaration,
} from '../declaration-signing';
import {
  buildEnvelope,
  didForAccount,
  ed25519SignerFromSecretKey,
  MAX_HOLDER_VCS,
  verificationMethodForAccount,
  type Ed25519EnvelopeSigner,
} from '../envelope-signing';
import type { PaymentRequestEnvelope } from '../generated/types.gen';

/** What `--credential` and `--envelope-domain` name. */
export interface CliIdentity {
  credentials: unknown[];
  domain: string;
}

/**
 * The identity the flags name, or `undefined` without them. The file holds one credential or an
 * array of them.
 */
export function readCliIdentity(
  credential: string | undefined,
  envelopeDomain: string | undefined,
  readFile: (path: string) => string = (path) => readFileSync(path, 'utf8'),
): CliIdentity | undefined {
  if (credential === undefined && envelopeDomain === undefined) return undefined;
  if (credential === undefined) throw new Error('--envelope-domain needs --credential');
  if (!envelopeDomain) {
    throw new Error(
      '--credential needs --envelope-domain, the environment the presentation is for, ' +
        'e.g. did:web:devnet.atum.network',
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFile(credential));
  } catch (e) {
    throw new Error(`cannot read ${credential}: ${e instanceof Error ? e.message : String(e)}`, {
      cause: e,
    });
  }
  const credentials = Array.isArray(parsed) ? parsed : [parsed];
  if (
    credentials.length === 0 ||
    credentials.some((c) => typeof c !== 'object' || c === null || Array.isArray(c))
  ) {
    throw new Error(`${credential} must hold a credential, or an array of them`);
  }
  // The presentation carries at most this many, and refusing here is before any key is read or
  // anything is signed or sent.
  if (credentials.length > MAX_HOLDER_VCS) {
    throw new Error(
      `${credential} holds ${credentials.length} credentials; a presentation carries at most ` +
        `${MAX_HOLDER_VCS}`,
    );
  }
  return { credentials, domain: envelopeDomain };
}

/** What a command does with `--credential`, for a refusal to point at the SDK call that does it. */
const SDK_ROUTE = {
  award: 'award with the SDK: awardQuote with createAwardOriginator',
  request: 'sign with the SDK: signDeclaration and buildEnvelopeForAccount',
} as const;

/**
 * Refuses a signer the CLI cannot present with, which is known before the source chain is: the
 * presentation is signed with PRIVATE_KEY.
 */
export function assertCliProviderSignsIdentity(
  provider: string,
  use: keyof typeof SDK_ROUTE = 'award',
): void {
  if (provider !== 'raw') {
    throw new Error(
      '--credential signs the presentation with PRIVATE_KEY, so it needs --provider raw. With ' +
        `another signer, ${SDK_ROUTE[use]}`,
    );
  }
}

/** Refuses an identity this CLI cannot sign, before a key is read. */
export function assertCliCanSignIdentity(
  namespace: string,
  provider: string,
  use: keyof typeof SDK_ROUTE = 'award',
): void {
  assertCliProviderSignsIdentity(provider, use);
  if (!['eip155', 'tron', 'solana'].includes(namespace)) {
    throw new Error(
      `--credential is not available for a ${namespace} source in this CLI. To present it, ` +
        SDK_ROUTE[use],
    );
  }
}

/** The raw key's signer for a holder on `namespace`: ed25519 on Solana, secp256k1 otherwise. */
function cliHolderSigner(
  namespace: string,
  privateKey: string,
): DeclarationSigner | Ed25519EnvelopeSigner {
  return namespace === 'solana'
    ? ed25519SignerFromSecretKey(secretKeyFromPrivate(privateKey.replace(/^0x/, '')))
    : signerFromEthersWallet(
        new ethers.Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`),
      );
}

/** The award originator for `account`, signing with its raw key. */
export function cliAwardOriginator(
  chainId: string,
  namespace: string,
  account: string,
  privateKey: string,
  identity: CliIdentity,
): AwardOriginator {
  return createAwardOriginator({
    holderVCs: identity.credentials,
    signer: cliHolderSigner(namespace, privateKey),
    holder: didForAccount(chainId, account),
    verificationMethod: verificationMethodForAccount(chainId, account),
    domain: identity.domain,
  });
}

/**
 * Refuses credentials the presentation cannot carry, such as one under a JSON-LD context this
 * package does not bundle, before any key is read: it canonicalizes the presentation for `account`
 * as signing does, under a placeholder challenge, and stops at the signer, a stand-in that throws
 * once it is handed the bytes to sign. The same dry run as an award originator's `check`.
 */
export async function assertCliIdentityPresentable(
  identity: CliIdentity,
  chainId: string,
  account: string,
): Promise<void> {
  // A Tron account signs as its base58 address, and the gateway compares the proof's signer with
  // source.account in that form, so a hex spelling would only fail once the key was read.
  if (chainId.split(':')[0] === 'tron' && !TRON_BASE58.test(account)) {
    throw new Error(
      `--credential needs the Tron sender as its base58 address (T...), not ${account}: the ` +
        "gateway compares the proof's signer with source.account in that form",
    );
  }
  // The verifier refuses a credential about anyone but the presentation's holder, and one whose
  // credentialSubject is not a single object with an id. Checked here so such a credential is
  // neither signed nor sent; the refusal names its index only.
  const holder = didForAccount(chainId, account);
  identity.credentials.forEach((credential, index) => {
    if (!sameHolderDID(subjectIdOf(credential), holder)) {
      throw new Error(
        `--credential: credential ${index} is not about ${holder}: a presentation carries only ` +
          'credentials whose credentialSubject is one object with that id',
      );
    }
  });
  await dryRun(
    (signer, challenge) =>
      buildEnvelope({
        holderVCs: identity.credentials,
        signer,
        holder,
        verificationMethod: verificationMethodForAccount(chainId, account),
        challenge,
        domain: identity.domain,
      }),
    chainId.split(':')[0] === 'solana',
    '--credential: the credentials cannot be presented',
  );
}

const TRON_BASE58 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

/** The `credentialSubject.id` of a credential whose subject is one object, else `undefined`. */
function subjectIdOf(credential: unknown): unknown {
  const subject = (credential as { credentialSubject?: unknown }).credentialSubject;
  return typeof subject === 'object' && subject !== null && !Array.isArray(subject)
    ? (subject as { id?: unknown }).id
    : undefined;
}

/**
 * Whether `a` names the same did:pkh holder as `b`, as the presentation verifier compares them: the
 * method, namespace and chain reference ignoring case, the address ignoring case on eip155 (EIP-55
 * mixed case is a checksum) and exactly elsewhere (base58 is case-sensitive). A malformed DID, or
 * one that is not a string, is never the holder.
 */
function sameHolderDID(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false;
  const x = didPKHSegments(a);
  const y = didPKHSegments(b);
  if (!x || !y) return false;
  for (let i = 0; i < 4; i++) if (x[i].toLowerCase() !== y[i].toLowerCase()) return false;
  return x[2].toLowerCase() === 'eip155'
    ? x[4].toLowerCase() === y[4].toLowerCase()
    : x[4] === y[4];
}

/** `did:pkh:<namespace>:<reference>:<address>` as five segments, the fragment dropped. */
function didPKHSegments(did: string): string[] | undefined {
  const bare = did.split('#')[0];
  const parts = bare.split(':');
  if (parts.length < 5) return undefined;
  return [...parts.slice(0, 4), parts.slice(4).join(':')];
}

/** A request signed as a document by its source account, carrying that account's presentation. */
export type PresentedRequest<R extends DeclarationRequest> = SignedDeclaration<R> & {
  presentation: PaymentRequestEnvelope;
};

/**
 * `send-payment --credential` and `request-quote --credential`: signs `request` as a document with
 * the raw key of its `source.account`, and attaches a presentation of the credentials signed with
 * the same key and bound to the request's `request_hash`. The gateway checks that the document's
 * signer is the presentation's holder, which is why the one key signs both. A proof or presentation
 * the request already carries is replaced.
 *
 * The key must be the source account's; the caller checks that before signing anything.
 */
export async function presentOnRequest<R extends DeclarationRequest>(
  request: R,
  privateKey: string,
  identity: CliIdentity,
): Promise<PresentedRequest<R>> {
  const { chainId, namespace } = parseAssetIdentifier(request.source.asset_identifier);
  assertCliCanSignIdentity(namespace, 'raw', 'request');
  const account = request.source.account;
  const signer = cliHolderSigner(namespace, privateKey);
  const verificationMethod = verificationMethodForAccount(chainId, account);
  const {
    proof: _proof,
    presentation: _presentation,
    ...unsigned
  } = request as R & { proof?: unknown; presentation?: unknown };
  // An EVM signer's verification method comes from its address and chain id; a Tron or Solana one
  // names the account, since the key alone doesn't say which chain's account it signs as.
  const signed = await signDeclaration(
    unsigned as R,
    signer,
    namespace === 'eip155' ? { chainId: Number(chainId.split(':')[1]) } : { verificationMethod },
  );
  const presentation = await buildEnvelope({
    holderVCs: identity.credentials,
    signer,
    holder: didForAccount(chainId, account),
    verificationMethod,
    challenge: await computeRequestHash(signed),
    domain: identity.domain,
  });
  return { ...signed, presentation } as PresentedRequest<R>;
}
