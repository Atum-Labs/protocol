import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import bs58 from 'bs58';
import {
  buildEnvelopeForAccount,
  computeRequestHash,
  ed25519SignerFromSecretKey,
  signDeclaration,
  signerFromEthersWallet,
  verifyDeclaration,
} from './signing';
import type { CreateQuoteRequest, PaymentRequest, SubmitPaymentRequest } from './index';
import { contractValidator, describeViolations } from './test-support/fake-gateway';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CHAIN_ID = 'eip155:8453';
const CREATED = '2026-04-01T00:00:00.000Z';

const wallet = new ethers.Wallet(PRIVATE_KEY);
const account = wallet.address.toLowerCase();
const holder = `did:pkh:${CHAIN_ID}:${account}`;

function credential() {
  return {
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v1',
    ],
    id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000acce',
    type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
    issuer: 'did:web:devnet.atum.network',
    issuanceDate: CREATED,
    credentialSubject: { id: holder, role: 'originator' },
    proof: {
      type: 'EcdsaSecp256k1RecoverySignature2020',
      created: CREATED,
      verificationMethod: `${holder}#blockchainAccountId`,
      proofPurpose: 'assertionMethod',
    },
  };
}

const request: SubmitPaymentRequest = {
  version: '1.0',
  request_id: 'req-presentation-1',
  source: {
    asset_identifier: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    account,
  },
  destination: [
    {
      asset_identifier: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      account: '0x742D35cC6634c0532925a3b844Bc9e7595F41360',
    },
  ],
  fulfillment_amount: '1000000',
  quote_deadline: '2030-01-01T00:00:00Z',
  fulfillment_deadline: '2030-01-01T01:00:00Z',
  escrow_contract_address: '0xEscrow',
  fulfillment_verifier: { account: '0xVerifier', endpoint: 'https://veri-fill.test' },
};

async function envelope() {
  return buildEnvelopeForAccount(CHAIN_ID, account, {
    holderVCs: [credential()],
    signer: signerFromEthersWallet(wallet),
    challenge: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
    domain: 'did:web:devnet.atum.network',
    created: CREATED,
  });
}

/** The contract's first violation for this body, or '' when it accepts it. */
function violation(schema: string, body: unknown): string {
  const validate = contractValidator(schema);
  return validate(body) ? '' : describeViolations(validate);
}

describe('presentation on a payment request', () => {
  it('takes what buildEnvelope returns, with no cast', async () => {
    const presentation = await envelope();
    const submit: SubmitPaymentRequest = { ...request, presentation };
    const authorization: PaymentRequest = {
      ...request,
      sender_auth: {
        message_scheme: 'EVM_PERMIT2',
        signed_messages: [{ message: '0xmsg', signature: '0xsig' }],
      },
      presentation,
    };

    expect(violation('SubmitPaymentRequest', submit)).toBe('');
    expect(violation('PaymentRequest', authorization)).toBe('');
  });

  it('goes on a quote request, with no cast', async () => {
    const presentation = await envelope();
    const quote: CreateQuoteRequest = { ...request, presentation };

    expect(violation('CreateQuoteRequest', quote)).toBe('');
    expect(
      violation('CreateQuoteRequest', {
        ...quote,
        presentation: { ...presentation, verifiableCredential: [] },
      }),
    ).toContain('/presentation/verifiableCredential');
  });

  it("takes an ed25519 holder's presentation, with no cast", async () => {
    const SOLANA_CHAIN_ID = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
    const keyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32).fill(7));
    const solanaAccount = bs58.encode(keyPair.publicKey);
    const presentation = await buildEnvelopeForAccount(SOLANA_CHAIN_ID, solanaAccount, {
      holderVCs: [
        {
          ...credential(),
          credentialSubject: {
            id: `did:pkh:${SOLANA_CHAIN_ID}:${solanaAccount}`,
            role: 'originator',
          },
          proof: { ...credential().proof, type: 'Ed25519Signature2020' },
        },
      ],
      signer: ed25519SignerFromSecretKey(keyPair.secretKey),
      challenge: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
      domain: 'did:web:atum.network',
      created: CREATED,
    });
    expect(presentation.proof.proofValue).toMatch(/^z/);
    expect(presentation.proof.jws).toBeUndefined();

    const submit: SubmitPaymentRequest = { ...request, presentation };
    const quote: CreateQuoteRequest = { ...request, presentation };
    expect(violation('SubmitPaymentRequest', submit)).toBe('');
    expect(violation('CreateQuoteRequest', quote)).toBe('');
  });

  it('derives the same challenge from a submit or quote body, with or without the presentation', async () => {
    const presentation = await envelope();
    const submit: SubmitPaymentRequest = { ...request, presentation };
    const quote: CreateQuoteRequest = { ...request, presentation };
    const hash = await computeRequestHash(request);

    expect(hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await computeRequestHash(submit)).toBe(hash);
    expect(await computeRequestHash(quote)).toBe(hash);
  });

  // The gateway takes a presentation's holder from the account that signed the request's own
  // proof, on a quote request as on a payment.
  it("signs a quote or submit body as its presentation's holder, with no cast", async () => {
    const quote: CreateQuoteRequest = { ...request };
    const signedQuote = await signDeclaration(quote, signerFromEthersWallet(wallet), {
      chainId: 8453,
      created: CREATED,
    });
    const signedSubmit = await signDeclaration(request, signerFromEthersWallet(wallet), {
      chainId: 8453,
      created: CREATED,
    });
    const presentation = await envelope();
    const body: CreateQuoteRequest = { ...signedQuote, presentation };

    expect(violation('CreateQuoteRequest', body)).toBe('');
    for (const signed of [signedQuote, signedSubmit]) {
      expect((await verifyDeclaration(signed)).signer.did.toLowerCase()).toBe(presentation.holder);
    }
    expect(await computeRequestHash(signedQuote)).toBe(await computeRequestHash(request));
  });

  it('verifies a signed request once its presentation is attached', async () => {
    const signed = await signDeclaration(request, signerFromEthersWallet(wallet), {
      chainId: 8453,
      created: CREATED,
    });
    const presentation = await envelope();

    const { signer } = await verifyDeclaration({ ...signed, presentation });
    expect(signer.did.toLowerCase()).toBe(holder);
  });

  it('signs a request that already carries its presentation, and keeps it', async () => {
    const presentation = await envelope();
    const options = { chainId: 8453, created: CREATED };
    const signed = await signDeclaration(
      { ...request, presentation },
      signerFromEthersWallet(wallet),
      options,
    );

    const bare = await signDeclaration(request, signerFromEthersWallet(wallet), options);
    expect(signed).toEqual({ ...bare, presentation });
    expect((await verifyDeclaration(signed)).signer.did.toLowerCase()).toBe(holder);
  });

  it('stays optional', () => {
    expect(violation('SubmitPaymentRequest', request)).toBe('');
  });

  it('refuses more than 16 credentials', async () => {
    const presentation = await envelope();
    const body = {
      ...request,
      presentation: {
        ...presentation,
        verifiableCredential: Array.from({ length: 17 }, credential),
      },
    };
    expect(violation('SubmitPaymentRequest', body)).toContain('/presentation/verifiableCredential');
  });

  it('refuses a presentation with no credentials', async () => {
    const presentation = await envelope();
    expect(
      violation('SubmitPaymentRequest', {
        ...request,
        presentation: { ...presentation, verifiableCredential: [] },
      }),
    ).toContain('/presentation/verifiableCredential');
  });

  it('refuses an inline object in @context', async () => {
    const presentation = await envelope();
    const body = {
      ...request,
      presentation: {
        ...presentation,
        '@context': [...presentation['@context'], { ex: 'https://issuer.example.com/terms#' }],
      },
    };
    expect(violation('SubmitPaymentRequest', body)).toMatch(
      /\/presentation\/@context\/\d+ must be string/,
    );
  });

  it('refuses a proof whose purpose is not authentication', async () => {
    const presentation = await envelope();
    const body = {
      ...request,
      presentation: {
        ...presentation,
        proof: { ...presentation.proof, proofPurpose: 'assertionMethod' },
      },
    };
    expect(violation('SubmitPaymentRequest', body)).toContain('/presentation/proof/proofPurpose');
  });
});
