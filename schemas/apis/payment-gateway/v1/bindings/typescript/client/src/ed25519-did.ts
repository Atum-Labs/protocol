// The Solana and Stellar did:pkh values the document verifiers resolve to an ed25519 key.

import bs58 from 'bs58';
import { Address } from '@atum-labs/stellar-escrow-encoding';

// Spelled so that every character is covered by the proof: a value that is not a well-formed IRI
// drops out of the canonical form. Case is folded in ASCII only (no `u` flag), as the Go verifier
// folds it.
const CAIP2_REFERENCE = /^[-_a-zA-Z0-9]{1,32}$/;
const FRAGMENT = /^[A-Za-z0-9._~-]*$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

function accountKey(namespace: 'solana' | 'stellar', account: string): Uint8Array | undefined {
  if (namespace === 'solana') {
    if (!BASE58.test(account)) return undefined;
    const key = bs58.decode(account);
    return key.length === 32 ? key : undefined;
  }
  if (!/^G[A-Z2-7]{55}$/.test(account)) return undefined;
  try {
    return Address.fromStrkey(account).toBytes();
  } catch {
    return undefined;
  }
}

/** What a well-formed Solana or Stellar did:pkh names. */
export interface Ed25519Did {
  /** `<namespace>:<reference>`, the namespace in lower case. */
  chain: string;
  /** The 32-byte ed25519 public key of the account. */
  key: Uint8Array;
}

/** Parses a Solana or Stellar did:pkh, with or without a fragment. */
export function parseEd25519Did(value: string): Ed25519Did | undefined {
  const hash = value.indexOf('#');
  if (hash !== -1 && !FRAGMENT.test(value.slice(hash + 1))) return undefined;
  const did = hash === -1 ? value : value.slice(0, hash);
  const parts = did.split(':');
  if (parts.length !== 5 || !/^did$/i.test(parts[0]) || !/^pkh$/i.test(parts[1])) return undefined;
  const namespace = /^solana$/i.test(parts[2])
    ? 'solana'
    : /^stellar$/i.test(parts[2])
      ? 'stellar'
      : undefined;
  if (namespace === undefined || !CAIP2_REFERENCE.test(parts[3])) return undefined;
  const key = accountKey(namespace, parts[4]);
  return key === undefined ? undefined : { chain: `${namespace}:${parts[3]}`, key };
}
