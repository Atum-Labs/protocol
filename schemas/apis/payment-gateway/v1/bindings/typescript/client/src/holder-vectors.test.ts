// Solana and Tron holders as this SDK signs for them, frozen in
// PaymentRequest/v1/conformance/client-holder-vectors.json for the Go verifiers to check: each
// session presentation must verify as its holder's, and each payment and quote request must
// recover its holder's account on its source chain (client_holder_vectors_test.go in the
// FulfillmentQuote and PaymentRequest Go signing modules). This suite fails when the SDK signs
// anything else; REGEN_VECTORS=1 rewrites the file.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import bs58 from 'bs58';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import {
  ed25519SignerFromSecretKey,
  signDeclaration,
  signSessionPresentation,
  signerFromEthersWallet,
  verificationMethodForAccount,
  verifyDeclaration,
} from './signing';
import type { DeclarationRequest, SessionSigner } from './signing';
import type { CreateQuoteRequest, PaymentRequest } from './generated/types.gen';
import { tronBase58 } from './test-support/quotes';

const VECTORS_PATH = resolve(
  __dirname,
  '../../../../../../../declarations/PaymentRequest/v1/conformance/client-holder-vectors.json',
);
const REGEN =
  'REGEN_VECTORS=1 pnpm --filter @atum-labs/payment-gateway-client exec jest src/holder-vectors.test.ts';

// proof.created is inside every signed payload, so it is pinned.
const CREATED = '2026-04-01T00:00:00.000Z';
const NONCE = {
  nonce: 'client-holder-vectors-nonce',
  expected_domain: 'did:web:auth.example',
  expires_in: 300,
};

const tronWallet = new ethers.Wallet(ethers.id('client-holder-vectors tron'));
const solanaKeypair = nacl.sign.keyPair.fromSeed(
  ethers.getBytes(ethers.id('client-holder-vectors solana')),
);

interface Holder {
  name: 'tron' | 'solana';
  chain: string;
  account: string;
  signer: SessionSigner;
  sourceAsset: string;
}

const HOLDERS: Holder[] = [
  {
    name: 'tron',
    chain: 'tron:shasta',
    account: tronBase58(tronWallet.address),
    signer: signerFromEthersWallet(tronWallet),
    sourceAsset: 'tron:shasta/trc20:TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf',
  },
  {
    name: 'solana',
    chain: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
    account: bs58.encode(solanaKeypair.publicKey),
    signer: ed25519SignerFromSecretKey(solanaKeypair.secretKey),
    sourceAsset:
      'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  },
];

const didOf = (holder: Holder) => `did:pkh:${holder.chain}:${holder.account}`;

// A Known to Atum credential issued to the holder. Its own proof is structural: the presentation
// and its verifiers check the holder's signature over it, and this credential's issuer signature
// only when asked to, which these vectors do not.
//
// Both credentials carry a secp256k1 issuer proof, as Atum's issuer signs them. The Solana one
// travels in an ed25519 presentation, so its proof names its suite's context in its own @context,
// as the issuer writes it; the presentation signers refuse such a proof when neither it nor the
// credential names that context.
const SECP256K1_SUITE_CONTEXT = 'https://w3id.org/security/suites/secp256k1recovery-2020/v2';

function credentialFor(holder: Holder) {
  return {
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v2',
    ],
    id: `urn:uuid:00000000-0000-4000-8000-00000000${holder.name === 'tron' ? '7e01' : '501a'}`,
    type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
    issuer: 'did:web:issuer.example',
    issuanceDate: CREATED,
    credentialSubject: { id: didOf(holder), role: 'psp' },
    proof: {
      ...(holder.name === 'solana' ? { '@context': SECP256K1_SUITE_CONTEXT } : {}),
      type: 'EcdsaSecp256k1RecoverySignature2020',
      created: CREATED,
      verificationMethod: 'did:web:issuer.example#issuer-key-1',
      proofPurpose: 'assertionMethod',
    },
  };
}

// The same credential in the usual W3C shape: the suite's context named at the credential's top
// level, none on its proof. JSON-LD carries the credential's context into its proof, so Go and
// TypeScript read the proof's type alike, and the Go verifiers must accept the presentation.
function credentialNamingItsSuiteAtTheTop(holder: Holder) {
  const { '@context': context, proof, ...rest } = credentialFor(holder);
  const { '@context': _proofContext, ...bareProof } = proof as typeof proof & {
    '@context'?: string;
  };
  void _proofContext;
  return { '@context': [...context, SECP256K1_SUITE_CONTEXT], ...rest, proof: bareProof };
}

function paymentRequestFor(holder: Holder): PaymentRequest {
  return {
    version: '1.0',
    request_id: `req-client-holder-${holder.name}-payment`,
    source: { account: holder.account, asset_identifier: holder.sourceAsset },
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
      message_scheme: holder.name === 'tron' ? 'TRON' : 'SOLANA',
      signed_messages: [{ message: '0xdeadbeef', message_prehash: '{}', signature: '0xfeedface' }],
    },
  } as unknown as PaymentRequest;
}

function quoteRequestFor(holder: Holder): CreateQuoteRequest {
  return {
    version: '1.0',
    request_id: `req-client-holder-${holder.name}-quote`,
    source: { account: holder.account, asset_identifier: holder.sourceAsset },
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
    quote_selector: holder.account,
  } as unknown as CreateQuoteRequest;
}

interface HolderVectors {
  description: string;
  regenerate: string;
  created: string;
  nonce: typeof NONCE;
  session_presentations: Array<{
    name: string;
    holder: string;
    presentation: unknown;
  }>;
  requests: Array<{
    name: string;
    source_chain: string;
    signer: string;
    signed: unknown;
  }>;
}

async function buildVectors(): Promise<HolderVectors> {
  const sessionPresentations: HolderVectors['session_presentations'] = [];
  const requests: HolderVectors['requests'] = [];
  for (const holder of HOLDERS) {
    sessionPresentations.push({
      name: `${holder.name} session presentation`,
      holder: didOf(holder),
      presentation: await signSessionPresentation({
        credentials: [credentialFor(holder)],
        signer: holder.signer,
        nonce: NONCE,
        created: CREATED,
      }),
    });
    const options = {
      verificationMethod: verificationMethodForAccount(holder.chain, holder.account),
      created: CREATED,
    };
    const bodies: Array<[string, DeclarationRequest]> = [
      ['payment request', paymentRequestFor(holder)],
      ['quote request', quoteRequestFor(holder)],
    ];
    for (const [kind, body] of bodies) {
      requests.push({
        name: `${holder.name} ${kind}`,
        source_chain: holder.chain,
        signer: holder.account,
        signed: await signDeclaration(body, holder.signer, options),
      });
    }
  }
  const solana = HOLDERS.find((h) => h.name === 'solana')!;
  sessionPresentations.push({
    name: 'solana session presentation, its credential naming the suite at its top level',
    holder: didOf(solana),
    presentation: await signSessionPresentation({
      credentials: [credentialNamingItsSuiteAtTheTop(solana)],
      signer: solana.signer,
      nonce: NONCE,
      created: CREATED,
    }),
  });
  return {
    description:
      'Session presentations, payment requests and quote requests that payment-gateway-client ' +
      'signs for a Tron holder (secp256k1) and a Solana holder (ed25519). Each presentation must ' +
      'verify as its holder against the nonce and domain below, the Solana one also with its ' +
      "credential's secp256k1 suite context named at the credential's top level rather than on " +
      'its proof; each request must recover its signer as that account on its source chain.',
    regenerate: REGEN,
    created: CREATED,
    nonce: NONCE,
    session_presentations: sessionPresentations,
    requests,
  };
}

describe('Solana and Tron holder vectors', () => {
  let built: HolderVectors;

  beforeAll(async () => {
    built = await buildVectors();
    if (process.env.REGEN_VECTORS === '1') {
      writeFileSync(VECTORS_PATH, JSON.stringify(built, null, 2) + '\n');
    }
  });

  it('the committed file is what the SDK signs today', () => {
    const committed = JSON.parse(readFileSync(VECTORS_PATH, 'utf8')) as HolderVectors;
    expect(committed).toEqual(built);
  });

  it('refuses a Solana presentation whose secp256k1 credential proof has its suite context nowhere', async () => {
    const solana = HOLDERS.find((h) => h.name === 'solana')!;
    const credential = credentialFor(solana) as { proof: Record<string, unknown> };
    delete credential.proof['@context'];
    await expect(
      signSessionPresentation({
        credentials: [credential as ReturnType<typeof credentialFor>],
        signer: solana.signer,
        nonce: NONCE,
        created: CREATED,
      }),
    ).rejects.toThrow(
      `its EcdsaSecp256k1RecoverySignature2020 proof must name ${SECP256K1_SUITE_CONTEXT} in its own @context or the credential's`,
    );
  });

  it('each request names its holder, and verifies here as its holder', async () => {
    for (const vector of built.requests) {
      const signed = vector.signed as Parameters<typeof verifyDeclaration>[0];
      expect(signed.proof.verificationMethod).toBe(
        `did:pkh:${vector.source_chain}:${vector.signer}#blockchainAccountId`,
      );
      const { signer } = await verifyDeclaration(signed);
      expect(signer.did).toBe(`did:pkh:${vector.source_chain}:${vector.signer}`);
    }
  });
});
