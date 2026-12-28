import { encodeU64LE, keccak256, stringToBytes, isZeroBytes32 } from './encoding-utils';
import { EscrowDomain, escrowDomainPrefixBytes } from './escrow-domain';
import {
  InvalidEscrowDomainError,
  ZeroDepositHashError,
  ZeroQuoteHashError,
  ZeroRecipientError,
  ZeroSourceAmountError,
} from './errors';
import { Pubkey } from './pubkey';

/** The first domain version whose release binds the recipient and the amount. */
const RELEASE_BINDS_PAYOUT_VERSION = 6;

export interface EscrowReleaseParams {
  depositHash: Uint8Array;
}

/**
 * Computes the release message hash under the FROZEN pre-quote-hash layout
 * (signature_domain_version 1 and 2). See computeReleaseHashV2 for versions 3 to 5 and
 * computeReleaseHashV3 from version 6.
 *
 * Hash formula (the program's layout at domain versions 1 and 2):
 *
 *   keccak256(
 *     "escrow" || version[1] || cluster_id[32] || program_id[32] ||
 *     "release" || deposit_hash[32]
 *   )
 */
export function computeReleaseHash(
  params: EscrowReleaseParams,
  domain: EscrowDomain,
): Uint8Array {
  if (params.depositHash.length !== 32 || isZeroBytes32(params.depositHash)) {
    throw new ZeroDepositHashError();
  }

  return keccak256(
    ...escrowDomainPrefixBytes(domain),
    stringToBytes('release'),
    params.depositHash,
  );
}

/**
 * Computes the release message hash of signature_domain_version 3 to 5, which binds the offchain
 * quote hash. It refuses later versions, which also bind the payout: use computeReleaseHashV3.
 *
 * Hash formula (the program's layout at domain versions 3 to 5):
 *
 *   keccak256(
 *     "escrow" || version[1] || cluster_id[32] || program_id[32] ||
 *     "release" || deposit_hash[32] || quote_hash[32]
 *   )
 *
 * Additive: {@link computeReleaseHash} above is the frozen pre-quote-hash layout that domain versions 1
 * and 2 signed, and is unchanged.
 *
 * quote_hash is the value bound at reserve (stored on the deposit), so this does not re-validate it and
 * deliberately permits zero — mirroring the Go encoder and the on-chain program.
 */
export function computeReleaseHashV2(
  params: EscrowReleaseParams,
  quoteHash: Uint8Array,
  domain: EscrowDomain,
): Uint8Array {
  if (params.depositHash.length !== 32 || isZeroBytes32(params.depositHash)) {
    throw new ZeroDepositHashError();
  }
  if (domain.signatureDomainVersion >= RELEASE_BINDS_PAYOUT_VERSION) {
    throw new InvalidEscrowDomainError(
      `a release at signatureDomainVersion ${domain.signatureDomainVersion} binds the recipient and amount`,
    );
  }

  return keccak256(
    ...escrowDomainPrefixBytes(domain),
    stringToBytes('release'),
    params.depositHash,
    quoteHash,
  );
}

/**
 * Computes the release message hash from signature_domain_version 6, which binds the recipient and the
 * amount stored on the deposit after the quote hash.
 *
 * Hash formula (Rust source: `compute_release_hash`):
 *
 *   keccak256(
 *     "escrow" || version[1] || cluster_id[32] || program_id[32] ||
 *     "release" || deposit_hash[32] || quote_hash[32] || recipient[32] || amount[8 LE]
 *   )
 *
 * `amount` is the deposit's stored amount after the reserve, which is the charged source amount and
 * not the amount the depositor signed. It is a bigint because a u64 above 2^53 loses precision as a
 * JS number. Only a reserved deposit can be released, and a reserve refuses a zero recipient, quote
 * hash and amount, so this refuses them too. It also refuses an earlier domain version, whose program
 * would not accept this layout: use computeReleaseHashV2.
 */
export function computeReleaseHashV3(
  params: EscrowReleaseParams,
  quoteHash: Uint8Array,
  recipient: Pubkey,
  amount: bigint,
  domain: EscrowDomain,
): Uint8Array {
  if (params.depositHash.length !== 32 || isZeroBytes32(params.depositHash)) {
    throw new ZeroDepositHashError();
  }
  if (quoteHash.length !== 32 || isZeroBytes32(quoteHash)) throw new ZeroQuoteHashError();
  if (recipient.isZero()) throw new ZeroRecipientError();
  if (amount === 0n) throw new ZeroSourceAmountError();
  if (domain.signatureDomainVersion < RELEASE_BINDS_PAYOUT_VERSION) {
    throw new InvalidEscrowDomainError(
      `a release at signatureDomainVersion ${domain.signatureDomainVersion} does not bind the recipient and amount`,
    );
  }

  return keccak256(
    ...escrowDomainPrefixBytes(domain),
    stringToBytes('release'),
    params.depositHash,
    quoteHash,
    recipient.toBytes(),
    encodeU64LE(amount),
  );
}
