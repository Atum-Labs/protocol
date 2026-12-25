// What an EVM holder signs is pinned to what 6.0.0 published. test-support/evm-signing-6.0.0.json
// is the output of the published @atumlabs/payment-gateway-client 6.0.0 for the inputs below:
// the session presentation and the document proof. Adding holders on other chains must not change
// a byte an EVM holder sends, so this compares the serialized JSON, key order included.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ethers } from 'ethers';
import { signDeclaration, signSessionPresentation, signerFromEthersWallet } from './signing';
import type { PaymentRequest } from './generated/types.gen';

const PINNED = JSON.parse(
  readFileSync(resolve(__dirname, 'test-support/evm-signing-6.0.0.json'), 'utf8'),
) as { version: string; sessionPresentation: unknown; declaration: unknown };

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CREATED = '2026-04-01T00:00:00.000Z';
const wallet = new ethers.Wallet(PRIVATE_KEY);
const signer = signerFromEthersWallet(wallet);
const holder = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;

const credential = {
  '@context': [
    'https://www.w3.org/2018/credentials/v1',
    'https://schemas.atum.xyz/credentials/known-to-atum/v1',
  ],
  id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000acce',
  type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
  issuer: 'did:web:issuer.example',
  issuanceDate: CREATED,
  credentialSubject: { id: holder, role: 'psp' },
  proof: {
    type: 'EcdsaSecp256k1RecoverySignature2020',
    created: CREATED,
    verificationMethod: 'did:web:issuer.example#issuer-key-1',
    proofPurpose: 'assertionMethod',
  },
};

const request = {
  version: '1.0',
  request_id: 'req-declaration-1',
  source: {
    account: '0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266',
    asset_identifier: 'eip155:1/erc20:0xA0b86a33E6441E13acB9c4A4948ee8C4605A6a5A',
  },
  destination: [
    {
      account: '0x0000000000000000000000000000000000000002',
      asset_identifier: 'eip155:1/erc20:0xbbb',
    },
  ],
  fulfillment_amount: '1000000',
  quote_deadline: '2030-01-01T00:00:00Z',
  fulfillment_deadline: '2030-01-02T00:00:00Z',
  escrow_contract_address: '0x0000000000000000000000000000000000000003',
  fulfillment_verifier: {
    account: '0x0000000000000000000000000000000000000004',
    endpoint: 'https://veri-fill.example.com',
  },
  sender_auth: {
    message_scheme: 'EVM_PERMIT2',
    signed_messages: [
      {
        message: '0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f',
        signature: '0xabcdef1234567890',
      },
    ],
  },
} as unknown as PaymentRequest;

describe('an EVM holder signs what 6.0.0 signed', () => {
  it('pins the fixture to the 6.0.0 release', () => {
    expect(PINNED.version).toBe('6.0.0');
  });

  it('signs the same session presentation', async () => {
    const presentation = await signSessionPresentation({
      credentials: [credential],
      signer,
      nonce: {
        nonce: 'R2lwbmZ0c2Z3c2Z3c2Z3c2Z3c2Z3c2Z3c2Z3c2Z3c2Z',
        expected_domain: 'did:web:auth.example',
        expires_in: 300,
      },
      created: CREATED,
    });
    expect(JSON.stringify(presentation)).toBe(JSON.stringify(PINNED.sessionPresentation));
  });

  it('signs the same document proof', async () => {
    const signed = await signDeclaration(request, signer, { chainId: 1, created: CREATED });
    expect(JSON.stringify(signed)).toBe(JSON.stringify(PINNED.declaration));
  });
});
