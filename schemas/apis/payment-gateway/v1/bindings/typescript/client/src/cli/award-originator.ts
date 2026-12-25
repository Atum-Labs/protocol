/**
 * `award-quote --credential`: the originator's identity on an award, signed with the same raw key
 * as the deposit. The holder is the quote request's `source.account`.
 */

import { readFileSync } from 'fs';
import { ethers } from 'ethers';
import { createAwardOriginator, type AwardOriginator } from '../award-envelope';
import { secretKeyFromPrivate } from '../chain-adapters/solana';
import { signerFromEthersWallet } from '../declaration-signing';
import {
  didForAccount,
  ed25519SignerFromSecretKey,
  verificationMethodForAccount,
  type HolderSigner,
} from '../envelope-signing';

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
  return { credentials, domain: envelopeDomain };
}

/** Refuses an identity this CLI cannot sign, before a key is read. */
export function assertCliCanSignIdentity(namespace: string, provider: string): void {
  if (provider !== 'raw') {
    throw new Error(
      '--credential signs the presentation with PRIVATE_KEY, so it needs --provider raw. With ' +
        'another signer, award with the SDK: awardQuote with createAwardOriginator',
    );
  }
  if (!['eip155', 'tron', 'solana'].includes(namespace)) {
    throw new Error(
      `--credential is not available for a ${namespace} source in this CLI. Award with the SDK: ` +
        'awardQuote with createAwardOriginator',
    );
  }
}

/** The award originator for `account`, signing with its raw key. */
export function cliAwardOriginator(
  chainId: string,
  namespace: string,
  account: string,
  privateKey: string,
  identity: CliIdentity,
): AwardOriginator {
  const signer: HolderSigner =
    namespace === 'solana'
      ? ed25519SignerFromSecretKey(secretKeyFromPrivate(privateKey.replace(/^0x/, '')))
      : signerFromEthersWallet(
          new ethers.Wallet(privateKey.startsWith('0x') ? privateKey : `0x${privateKey}`),
        );
  return createAwardOriginator({
    holderVCs: identity.credentials,
    signer,
    holder: didForAccount(chainId, account),
    verificationMethod: verificationMethodForAccount(chainId, account),
    domain: identity.domain,
  });
}
