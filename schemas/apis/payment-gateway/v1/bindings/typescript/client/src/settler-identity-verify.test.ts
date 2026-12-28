import { ethers } from 'ethers';

import type { AwardedQuote, Quote } from './generated/types.gen';
import { SETTLER_PRESENTATION_DOMAINS, verifySettlerIdentity } from './signing';

/* eslint-disable @typescript-eslint/no-require-imports -- the upstream package is loaded the way
   settler-identity-verify.ts loads it */
const ldSigning = require('@atum-labs/ld-signing');

const settler = new ethers.Wallet(ethers.id('settler-identity test settler'));
const HOLDER = `did:pkh:eip155:42161:${settler.address.toLowerCase()}`;
const QUOTE_ID = '0x9a3b6c1f0d2e4a5b8c7d6e5f4a3b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b';
const CREATED = '2035-01-15T10:00:00Z';
const DOMAIN = SETTLER_PRESENTATION_DOMAINS.testnet;

const KNOWN_TO_ATUM = {
  '@context': [
    'https://www.w3.org/2018/credentials/v1',
    'https://schemas.atum.xyz/credentials/known-to-atum/v1',
  ],
  id: 'urn:uuid:3c2b1a09-8f7e-4d6c-9b5a-4f3e2d1c0b9a',
  type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
  issuer: 'did:web:issuer.example',
  issuanceDate: '2035-01-01T00:00:00Z',
  credentialSubject: { id: HOLDER, role: 'settler' },
  proof: {
    type: 'EcdsaSecp256k1RecoverySignature2020',
    created: '2035-01-01T00:00:00Z',
    verificationMethod: 'did:web:issuer.example#key-1',
    proofPurpose: 'assertionMethod',
    jws: 'eyJhbGciOiJFUzI1NksiLCJiNjQiOmZhbHNlLCJjcml0IjpbImI2NCJdfQ..c3R1Yg',
  },
};

// Another issuer's credential, of a type no loaded context defines, so it is passed through.
const OTHER = {
  '@context': ['https://www.w3.org/2018/credentials/v1'],
  id: 'urn:uuid:5e4d3c2b-1a09-4f8e-9d7c-6b5a4f3e2d1c',
  type: [
    'VerifiableCredential',
    'https://partner.example/credentials#PartnerAttestationCredential',
  ],
  issuer: 'did:web:partner.example',
  issuanceDate: '2035-01-01T00:00:00Z',
  credentialSubject: { id: HOLDER },
  proof: {
    type: 'EcdsaSecp256k1RecoverySignature2020',
    created: '2035-01-01T00:00:00Z',
    verificationMethod: 'did:web:partner.example#key-1',
    proofPurpose: 'assertionMethod',
    jws: 'eyJhbGciOiJFUzI1NksiLCJiNjQiOmZhbHNlLCJjcml0IjpbImI2NCJdfQ..c3R1Yg',
  },
};

async function presentation(
  challenge = QUOTE_ID,
  domain = DOMAIN,
  credentials: unknown[] = [KNOWN_TO_ATUM, OTHER],
) {
  return (await ldSigning.signVP(credentials, settler.privateKey, {
    holder: HOLDER,
    verificationMethod: `${HOLDER}#blockchainAccountId`,
    challenge,
    domain,
    created: CREATED,
    declarationType: 'FulfillmentQuoteEnvelope',
  })) as Record<string, unknown>;
}

async function status(overrides: { challenge?: string; did?: string } = {}) {
  return {
    quote_id: QUOTE_ID,
    settler_identity: {
      did: overrides.did ?? HOLDER,
      roles: ['settler'],
      presentation: await presentation(overrides.challenge),
    },
  };
}

// signQuote names chain 1 in the quote's DID, while the holder names the source chain: the same
// account either way.
const QUOTE = {
  version: '1.0',
  source_amount: '1000000',
  award_deadline: '2035-01-15T11:00:00Z',
  source: {
    id: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
    account: '0x742d35CC6634c0532925a3B8d8c5e48C4e6B4A72',
  },
  destination: {
    id: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
    account: '0x0707070707070707070707070707070707070707',
  },
  payment_request_json: '{"request_id":"qr-1"}',
};

async function signedQuote(signer: ethers.Wallet = settler, terms: Partial<typeof QUOTE> = {}) {
  const fulfillmentQuote = (await ldSigning.signQuote(
    { ...QUOTE, ...terms, settler_address: signer.address },
    signer.privateKey,
    { created: '2035-01-15T10:00:00Z' },
  )) as Record<string, unknown>;
  const quoteId = (await ldSigning.computeQuoteHash(fulfillmentQuote)) as string;
  return { quoteId, fulfillmentQuote };
}

// A response carrying its quote, with the settler's presentation bound to
// quoteId (the quote's hash unless told otherwise).
async function completedWithQuote(quote: {
  quoteId: string;
  fulfillmentQuote: Record<string, unknown>;
}) {
  return {
    quote_id: quote.quoteId,
    fulfillment_quote: quote.fulfillmentQuote,
    settler_identity: {
      did: HOLDER,
      roles: ['settler'],
      presentation: await presentation(quote.quoteId),
    },
  };
}

describe('verifySettlerIdentity', () => {
  it("verifies the winning settler's presentation and hands back both credentials", async () => {
    const got = await verifySettlerIdentity(await status(), { expectedDomain: DOMAIN });

    expect(got.valid).toBe(true);
    expect(got.did).toBe(HOLDER);
    expect(got.quoteChecked).toBe(false);
    expect(got.knownToAtumCredentials).toHaveLength(1);
    expect(got.otherCredentials).toEqual([OTHER]);
    expect(got.credentialsNotAboutSettler).toEqual([]);
  });

  const ANOTHER = `did:pkh:eip155:42161:${ethers.Wallet.createRandom().address.toLowerCase()}`;
  const about = (credentialSubject: unknown) => ({
    ...OTHER,
    id: 'urn:uuid:7a6b5c4d-3e2f-4a1b-8c9d-0e1f2a3b4c5d',
    credentialSubject,
    proof: { ...OTHER.proof, created: '2035-01-02T00:00:00Z' },
  });

  it.each([
    ['another account', about({ id: ANOTHER })],
    ['nobody by id', about({})],
    ['a did that is not an account', about({ id: 'did:web:settler.example' })],
  ])('lists another credential about %s as not about the settler', async (_name, credential) => {
    const response = {
      quote_id: QUOTE_ID,
      settler_identity: {
        did: HOLDER,
        presentation: await presentation(QUOTE_ID, DOMAIN, [KNOWN_TO_ATUM, OTHER, credential]),
      },
    };

    const got = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });

    expect(got.reason).toBeUndefined();
    expect(got.valid).toBe(true);
    expect(got.otherCredentials).toEqual([OTHER, credential]);
    expect(got.credentialsNotAboutSettler).toEqual([credential]);
  });

  it.each([
    ['on another chain', about({ id: `did:pkh:eip155:1:${settler.address.toLowerCase()}` })],
    ['in checksum case', about({ id: `did:pkh:eip155:42161:${settler.address}` })],
  ])("takes another credential naming the settler's account %s as its own", async (_name, own) => {
    const response = {
      quote_id: QUOTE_ID,
      settler_identity: {
        did: HOLDER,
        presentation: await presentation(QUOTE_ID, DOMAIN, [KNOWN_TO_ATUM, own]),
      },
    };

    const got = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });

    expect(got.reason).toBeUndefined();
    expect(got.otherCredentials).toEqual([own]);
    expect(got.credentialsNotAboutSettler).toEqual([]);
  });

  it('refuses a credential that lists the settler among several subjects', async () => {
    const response = {
      quote_id: QUOTE_ID,
      settler_identity: {
        did: HOLDER,
        presentation: await presentation(QUOTE_ID, DOMAIN, [
          KNOWN_TO_ATUM,
          about([{ id: HOLDER }, { id: ANOTHER }]),
        ]),
      },
    };

    const got = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });

    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/credentialSubject/);
  });

  it.each([
    [60, true],
    [61, false],
  ])('with the presentation dated %i seconds after now, valid is %p', async (seconds, valid) => {
    const got = await verifySettlerIdentity(await status(), {
      expectedDomain: DOMAIN,
      now: new Date(Date.parse(CREATED) - seconds * 1000),
    });

    expect(got.valid).toBe(valid);
    if (!valid) expect(got.reason).toMatch(/proof\.created/);
  });

  it('checks the quote the response carries was signed by the presentation holder', async () => {
    const got = await verifySettlerIdentity(await completedWithQuote(await signedQuote()), {
      expectedDomain: DOMAIN,
    });

    expect(got.valid).toBe(true);
    expect(got.did).toBe(HOLDER);
    expect(got.quoteChecked).toBe(true);
  });

  it("refuses one quote's settler_identity on another quote of the same settler", async () => {
    const first = await completedWithQuote(await signedQuote());
    const second = await signedQuote(settler, { source_amount: '2000000' });
    // Literals, so neither type compiles without settler_identity.
    const quote: Quote = {
      quote_id: first.quote_id,
      fulfillment_quote: first.fulfillment_quote,
      settler_identity: first.settler_identity,
    };
    const swapped: AwardedQuote = {
      quote_id: second.quoteId,
      fulfillment_quote: second.fulfillmentQuote,
      settler_identity: first.settler_identity,
      awarded_payment_id: null,
    };

    expect((await verifySettlerIdentity(quote, { expectedDomain: DOMAIN })).valid).toBe(true);
    const got = await verifySettlerIdentity(swapped, { expectedDomain: DOMAIN });

    expect(second.quoteId).not.toBe(first.quote_id);
    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/challenge/);
  });

  it('refuses a quote signed by a key other than the presentation holder', async () => {
    const other = new ethers.Wallet(ethers.id('settler-identity test other settler'));
    const got = await verifySettlerIdentity(await completedWithQuote(await signedQuote(other)), {
      expectedDomain: DOMAIN,
    });

    expect(got.valid).toBe(false);
    expect(got.reason).toContain(`did:pkh:eip155:1:${other.address.toLowerCase()}`);
    expect(got.reason).toMatch(/is not the presentation holder/);
  });

  it("refuses a quote_id that is not the quote's hash", async () => {
    const { fulfillmentQuote } = await signedQuote();
    const got = await verifySettlerIdentity(
      await completedWithQuote({ quoteId: QUOTE_ID, fulfillmentQuote }),
      { expectedDomain: DOMAIN },
    );

    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/^the quote does not check: /);
    expect(got.reason).toMatch(/quote_id is not the quote's hash/);
  });

  it('refuses a presentation bound to another quote', async () => {
    const got = await verifySettlerIdentity(await status({ challenge: '0xother' }), {
      expectedDomain: DOMAIN,
    });

    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/challenge/);
  });

  it("refuses a presentation for another network's settler domain", async () => {
    const got = await verifySettlerIdentity(await status(), {
      expectedDomain: SETTLER_PRESENTATION_DOMAINS.mainnet,
    });

    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/domain/);
  });

  it('refuses a did that is not the presentation holder', async () => {
    const other = `did:pkh:eip155:42161:${ethers.Wallet.createRandom().address.toLowerCase()}`;
    const got = await verifySettlerIdentity(await status({ did: other }), {
      expectedDomain: DOMAIN,
    });

    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/holder/);
  });

  it("refuses another credential with a member no context defines, which the signature can't cover", async () => {
    const withClaim = { ...OTHER, credentialSubject: { id: HOLDER, legalName: 'Settler Ltd' } };
    const response = {
      quote_id: QUOTE_ID,
      settler_identity: {
        did: HOLDER,
        presentation: await presentation(QUOTE_ID, DOMAIN, [KNOWN_TO_ATUM, withClaim]),
      },
    };

    const got = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });

    expect(got.valid).toBe(false);
    expect(got.reason).toMatch(/no context defines/);
    expect(got.reason).toContain('/verifiableCredential/1/credentialSubject/legalName');
    expect(got.reason).not.toContain('Settler Ltd');
  });

  it('refuses another credential changed after signing', async () => {
    const response = await status();
    const presented = response.settler_identity.presentation as { verifiableCredential: unknown[] };
    presented.verifiableCredential[1] = { ...OTHER, issuer: 'did:web:someone-else.example' };

    const got = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });

    expect(got.valid).toBe(false);
  });

  it("checks the credentials' dates as of the presentation, unless told the time", async () => {
    const expiring = { ...KNOWN_TO_ATUM, expirationDate: '2035-01-15T12:00:00Z' };
    const response = {
      quote_id: QUOTE_ID,
      settler_identity: {
        did: HOLDER,
        presentation: await presentation(QUOTE_ID, DOMAIN, [expiring, OTHER]),
      },
    };

    const asPresented = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });
    const afterExpiry = await verifySettlerIdentity(response, {
      expectedDomain: DOMAIN,
      now: new Date('2035-01-16T00:00:00Z'),
    });

    expect(asPresented.valid).toBe(true);
    expect(afterExpiry.valid).toBe(false);
  });

  it.each([null, 'a presentation', 7])(
    'answers invalid when settler_identity names no presentation (%p)',
    async (bad) => {
      const response = {
        quote_id: QUOTE_ID,
        settler_identity: { did: HOLDER, presentation: bad as unknown as Record<string, unknown> },
      };

      const got = await verifySettlerIdentity(response, { expectedDomain: DOMAIN });

      expect(got).toEqual({ valid: false, reason: 'the settler_identity names no presentation' });
    },
  );

  it('answers invalid when the response names no settler', async () => {
    const got = await verifySettlerIdentity({ quote_id: QUOTE_ID }, { expectedDomain: DOMAIN });

    expect(got).toEqual({ valid: false, reason: 'the response names no settler_identity' });
  });
});
