import nacl from 'tweetnacl';
import { Pubkey } from '@atum-labs/stellar-escrow-encoding';
import type { ChainAdapter } from './types';
import { assertKeyMatchesSender } from './types';

/**
 * Stellar. The payer authorizes each deposit offchain: an ed25519 signature by its delegate signer
 * over the escrow's deposit digest, built by the shared sender_auth SDK. The key handled here is
 * that delegate signer's, a 32-byte ed25519 seed as 64 hex digits. Stellar's own `S...` secret
 * strkey is not accepted, so a secret never passes through a string this package parses.
 *
 * `turnkeyAddressFormat` is deliberately absent (SEAM(turnkey-stellar), see signers/stellar-turnkey.ts):
 * this package has no Stellar signing path through Turnkey, so `resolveTurnkeyAddresses` must not
 * claim Stellar accounts it cannot sign for.
 */
export const stellarAdapter: ChainAdapter = {
  formatPrivateKey(key: string): string {
    return key.startsWith('0x') ? key.slice(2) : key;
  },

  // Value-free: never interpolate the key.
  validatePrivateKey(key: string): void {
    if (!/^(0x)?[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error('Invalid private key');
    }
  },

  // The pin is the address of the delegate signer's key, which is the depositor's own unless the
  // delegate is a separate key. That the depositor registered the delegate is on-chain state no
  // offline check reads. `send-payment --delegate-signer` pins nothing: it is given no address for it.
  verifyAddressMatchesKey(privateKey: string, address: string): void {
    const derived = deriveStellarAddress(privateKey);
    assertKeyMatchesSender(derived === address, address, derived);
  },
};

/** The G strkey of the ed25519 key a hex seed derives. */
function deriveStellarAddress(privateKey: string): string {
  const hex = privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey;
  const keys = nacl.sign.keyPair.fromSeed(Uint8Array.from(Buffer.from(hex, 'hex')));
  return Pubkey.fromBytes(keys.publicKey).toString();
}
