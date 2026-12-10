// The reserve a deposit's reserver signs to pay a chosen quote: the escrow's reserve witness
// {depositId, quoteHash, settler, sourceAmount}. Its input is read with the rules
// `verifyReserveAuth` reads its expectations with, so a reserve built here, signed by the reserver,
// verifies against the same values.

import { namespaceOf } from './chain-id.js';
import {
  readExpectations,
  readSolanaExpectations,
  readStellarReserveExpectations,
  reserveDigest,
  reserveTypedData,
  solanaReserveDigest,
  solanaReserveRecord,
  stellarReserveDigest,
  stellarReserveRecord,
} from './reserve-auth.js';
import type { ReserveAuth, ReserveAuthExpectations } from './reserve-auth.js';

/** What the reserve says: `verifyReserveAuth`'s expectations without the reserver. */
export type ReserveMessageInput = Omit<ReserveAuthExpectations, 'reserver'>;

/** A reserve_auth before the reserver signs it. */
export type ReserveMessage = Omit<ReserveAuth, 'signature'> & { message_prehash: string };

/**
 * Builds the reserve the deposit's reserver signs. On EVM and Tron, `message_prehash` is the reserve
 * typed data as JSON and `message` its EIP-712 (TIP-712 on Tron) digest, so any signer that signs
 * typed data after checking it hashes to `message` can sign it. Tron addresses may be base58 or
 * 41-prefixed hex; the typed data carries their 20-byte hex form. On Solana, `message` is the
 * escrow's reserve hash, which the reserver signs with ed25519 as bytes, and `message_prehash` the
 * reserve record `{deposit_hash, recipient, quote_hash, source_amount}`; the escrow's signature
 * domain comes from `svmSignatureClusterId` and `svmSignatureDomainVersion` (5 or later). On
 * Stellar, `message` is the escrow's reserve digest, which the reserver signs with ed25519 as bytes,
 * and `message_prehash` the reserve record `{deposit_id, quote_hash, settler, source_amount}`: the
 * hashes as 0x-prefixed hex, `settler` a `G...` or `C...` strkey and `source_amount` a decimal
 * string; the escrow's domain is its own contract id and the network's passphrase. Throws on
 * input that can never make a valid reserve.
 */
export function buildReserveMessage(input: ReserveMessageInput): ReserveMessage {
  const namespace = typeof input.network === 'string' ? namespaceOf(input.network) : '';
  if (namespace === 'solana') {
    const read = readSolanaExpectations(input, true);
    if ('detail' in read) throw new Error(`reserve_auth: ${read.detail}`);
    return {
      message: '0x' + Buffer.from(solanaReserveDigest(read.witness)).toString('hex'),
      message_prehash: JSON.stringify(solanaReserveRecord(read.witness)),
    };
  }
  if (namespace === 'stellar') {
    const read = readStellarReserveExpectations(input, true);
    if ('detail' in read) throw new Error(`reserve_auth: ${read.detail}`);
    return {
      message: '0x' + Buffer.from(stellarReserveDigest(read.witness)).toString('hex'),
      message_prehash: JSON.stringify(stellarReserveRecord(read.witness)),
    };
  }
  if (namespace !== 'eip155' && namespace !== 'tron') {
    throw new Error('reserve_auth: the network is not an eip155, tron, solana or stellar chain');
  }
  const read = readExpectations(namespace, input, true);
  if ('detail' in read) throw new Error(`reserve_auth: ${read.detail}`);
  return {
    message: reserveDigest(read.witness),
    message_prehash: JSON.stringify(reserveTypedData(read.witness)),
  };
}
