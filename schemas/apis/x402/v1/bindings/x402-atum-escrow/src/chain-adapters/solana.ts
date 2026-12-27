/**
 * Solana source address/asset helpers. The Ed25519 escrow-deposit crypto (build the
 * domain-separated deposit hash, sign it, verify against the disclosed delegate_signer)
 * now lives in the shared `@atum-labs/payment-request-sender-auth` SDK; this adapter only
 * resolves the two chain-form values the SDK does not: the payer's `source.account`
 * (the signer's base58 public key) and the CAIP-19 (`spl`) asset identifier.
 */

import { asEd25519Signer, type AuthSigner, type ChainAdapter } from './types';

export const solanaAdapter: ChainAdapter = {
  async getAddress(signer: AuthSigner): Promise<string> {
    return asEd25519Signer(signer, 'solana', 'SolanaSigner').publicKey;
  },

  assetIdentifier(network: string, asset: string): string {
    // Keep `spl`: settlers list Solana assets under it, and when Solana is the destination, the payer
    // signs this exact string into the commitment.
    return `${network}/spl:${asset}`;
  },

  // Solana addresses are base58 in both the witness and the request body — no conversion.
  normalizeRoleAddress(addr: string): string {
    return addr;
  },
};
