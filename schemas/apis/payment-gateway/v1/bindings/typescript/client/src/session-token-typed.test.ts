import { ethers } from 'ethers';
import { requestSessionToken, signSessionPresentation, signerFromEthersWallet } from './signing';
import type { SessionFetch, SessionNonce } from './signing';
import { turnkeySessionSignerWithClient } from './signers/turnkey-impl';

// The session presentation's typed form, an EthereumEip712Signature2021 proof, for a key whose
// signing policy reads typed data. Every assertion is against the verifier the authorization
// service runs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyVP } = require('@atum-labs/ld-signing');

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CREATED = '2026-04-01T00:00:00.000Z';
const wallet = new ethers.Wallet(KEY);
const EOA = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
const NONCE: SessionNonce = {
  nonce: 'R2lwbmZ0c2Z3c2Z3c2Z3c2Z3c2Z3c2Z3c2Z3c2Z3c2Z',
  expected_domain: 'did:web:auth.example',
  expires_in: 300,
};

function credential(subject: string) {
  return {
    '@context': [
      'https://www.w3.org/2018/credentials/v1',
      'https://schemas.atum.xyz/credentials/known-to-atum/v1',
    ],
    id: 'urn:uuid:1f1c1b3a-0000-4000-8000-00000000acce',
    type: ['VerifiableCredential', 'KnownToAtumVerifiableCredential'],
    issuer: 'did:web:issuer.example',
    issuanceDate: CREATED,
    credentialSubject: { id: subject, role: 'psp' },
    proof: {
      '@context': 'https://w3id.org/security/suites/secp256k1recovery-2020/v2',
      type: 'EcdsaSecp256k1RecoverySignature2020',
      created: CREATED,
      verificationMethod: 'did:web:issuer.example#issuer-key-1',
      proofPurpose: 'assertionMethod',
    },
  };
}

function verifyAs(holder: string, extra: Record<string, unknown> = {}) {
  return {
    expectedChallenge: NONCE.nonce,
    expectedDomain: NONCE.expected_domain,
    expectedHolder: holder,
    now: new Date(Date.parse(CREATED) + 30_000),
    maxProofAgeMs: 6 * 60 * 1000,
    maxFutureSkewMs: 60 * 1000,
    requiredVCTypes: ['KnownToAtumVerifiableCredential'],
    acceptSessionPresentationTypedProof: true,
    ...extra,
  };
}

// A typed-data-only signer: what a key behind a typed-data policy exposes. No signDigest.
const typedOnly = {
  getAddress: () => wallet.address,
  signTypedData: (
    domain: ethers.TypedDataDomain,
    types: Record<string, ethers.TypedDataField[]>,
    message: Record<string, unknown>,
  ) => wallet.signTypedData(domain, types, message),
};

describe('signSessionPresentation, typed form', () => {
  it('signs an EthereumEip712Signature2021 proof with a typed-data signer, and the verifier accepts it as that form', async () => {
    const presentation = await signSessionPresentation({
      credentials: [credential(EOA)],
      signer: typedOnly,
      nonce: NONCE,
      created: CREATED,
    });
    expect(presentation['@context']).toContain(
      'https://w3id.org/security/suites/eip712sig-2021/v1',
    );
    expect(presentation.proof.type).toBe('EthereumEip712Signature2021');
    expect(presentation.proof.jws).toBeUndefined();
    expect(presentation.proof.proofValue).toMatch(/^0x[0-9a-f]{130}$/);
    expect(presentation.proof.eip712?.primaryType).toBe('VerifiablePresentation');
    expect(presentation.proof.eip712?.domain).toEqual({
      name: 'Atum Session',
      version: '2',
      verifyingContract: '0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA',
    });
    const res = await verifyVP(presentation, verifyAs(EOA));
    expect(res.proofForm).toBe('session_typed');
    expect(res.cryptosuite).toBe('EthereumEip712Signature2021');
    // A verifier that doesn't take the typed form refuses its proof type.
    await expect(
      verifyVP(presentation, verifyAs(EOA, { acceptSessionPresentationTypedProof: false })),
    ).rejects.toThrow(/unsupported proof\.type/);
  });

  // The signer is asked to sign the presentation itself, so a policy reads the fields it pins: the
  // holder, and the proof's domain, purpose and type.
  it('asks the signer to sign the presentation itself as typed data', async () => {
    const seen: {
      domain: ethers.TypedDataDomain;
      types: Record<string, ethers.TypedDataField[]>;
      message: Record<string, unknown>;
    }[] = [];
    await signSessionPresentation({
      credentials: [credential(EOA)],
      signer: {
        getAddress: () => wallet.address,
        signTypedData: (domain, types, message) => {
          seen.push({ domain, types, message });
          return wallet.signTypedData(domain, types, message);
        },
      },
      nonce: NONCE,
      created: CREATED,
    });
    expect(seen).toHaveLength(1);
    const [{ domain, types, message }] = seen;
    expect(domain.version).toBe('2');
    expect(ethers.TypedDataEncoder.from(types).primaryType).toBe('VerifiablePresentation');
    expect(message.holder).toBe(EOA);
    expect(message.proof).toMatchObject({
      domain: NONCE.expected_domain,
      challenge: NONCE.nonce,
      proofPurpose: 'authentication',
      type: 'EthereumEip712Signature2021',
    });
    expect(message.proof).not.toHaveProperty('proofValue');
    expect(message.proof).not.toHaveProperty('eip712');
  });

  // An EIP-712 array holds one struct type, so a typed-data signer signs credentials of one shape: a
  // set mixing shapes is refused, with a stable code, before the signer is asked.
  it('refuses credentials of two shapes before the typed-data signer is asked', async () => {
    let asked = false;
    const other = credential(EOA);
    (other.credentialSubject as Record<string, unknown>).verificationLevel = 'basic';
    await expect(
      signSessionPresentation({
        credentials: [credential(EOA), other],
        signer: {
          getAddress: () => wallet.address,
          signTypedData: (domain, types, message) => {
            asked = true;
            return wallet.signTypedData(domain, types, message);
          },
        },
        nonce: NONCE,
        created: CREATED,
      }),
    ).rejects.toThrow(expect.objectContaining({ code: 'untypable' }));
    expect(asked).toBe(false);
  });

  it('keeps the raw form for a digest signer, as before', async () => {
    const presentation = await signSessionPresentation({
      credentials: [credential(EOA)],
      signer: signerFromEthersWallet(wallet),
      nonce: NONCE,
      created: CREATED,
    });
    expect((await verifyVP(presentation, verifyAs(EOA))).proofForm).toBe('raw');
  });

  // A signer that can do both keeps the raw form: the typed form is only for a signer that can't
  // sign a digest. Its signTypedData is never asked.
  it('keeps the raw form for a signer that signs both a digest and typed data', async () => {
    const digest = signerFromEthersWallet(wallet);
    const typedRequests: unknown[] = [];
    const presentation = await signSessionPresentation({
      credentials: [credential(EOA)],
      signer: {
        getAddress: () => wallet.address,
        signDigest: (d: Uint8Array) => digest.signDigest(d),
        signTypedData: (
          domain: ethers.TypedDataDomain,
          types: Record<string, ethers.TypedDataField[]>,
          message: Record<string, unknown>,
        ) => {
          typedRequests.push(message);
          return wallet.signTypedData(domain, types, message);
        },
      },
      nonce: NONCE,
      created: CREATED,
    });
    expect((await verifyVP(presentation, verifyAs(EOA))).proofForm).toBe('raw');
    expect(typedRequests).toEqual([]);
  });

  it("refuses a typed-data signer that is not the holder's account", async () => {
    await expect(
      signSessionPresentation({
        credentials: [credential('did:pkh:eip155:1:0x00000000000000000000000000000000000000aa')],
        signer: typedOnly,
        nonce: NONCE,
        created: CREATED,
      }),
    ).rejects.toThrow(/sign with the wallet the credentials name/);
  });
});

describe('requestSessionToken, typed form', () => {
  it('sends the typed form a typed-data signer signs to the exchange', async () => {
    let sent: unknown;
    const fetch: SessionFetch = async (url, init) => {
      if (url.endsWith('/v1/auth/nonce')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify(NONCE),
        };
      }
      sent = JSON.parse(new URLSearchParams(init.body).get('subject_token') ?? 'null');
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({ access_token: 't', token_type: 'Bearer', expires_in: 900 }),
      };
    };
    await requestSessionToken({
      authUrl: 'https://auth.example',
      credentials: [credential(EOA)],
      signer: typedOnly,
      fetch,
    });
    const res = await verifyVP(sent, { ...verifyAs(EOA), now: new Date() });
    expect(res.proofForm).toBe('session_typed');
  });
});

describe('createTurnkeySessionSigner (through an injected Turnkey client)', () => {
  // A secp256k1 Turnkey fake that hashes typed data as Turnkey does for PAYLOAD_ENCODING_EIP712,
  // and refuses anything else, as a typed-data-only policy would.
  function typedOnlyTurnkey() {
    const encodings: string[] = [];
    const client = {
      listWalletAccounts: async () => [
        { addressFormat: 'ADDRESS_FORMAT_ETHEREUM', address: wallet.address },
      ],
      signRawPayload: async ({ payload, encoding }: { payload: string; encoding?: string }) => {
        encodings.push(String(encoding));
        if (encoding !== 'PAYLOAD_ENCODING_EIP712') throw new Error('policy denies raw signing');
        const td = JSON.parse(payload) as {
          domain: Record<string, unknown>;
          types: Record<string, { name: string; type: string }[]>;
          message: Record<string, unknown>;
          primaryType: string;
        };
        // What the Turnkey policy reads: the version 2 session domain, the presentation as the
        // message, and the fields its full pin selects (typed_message['holder'],
        // typed_message['proof']['domain'], ['proofPurpose'] and ['type']).
        expect(td.primaryType).toBe('VerifiablePresentation');
        expect(td.domain).toMatchObject({ name: 'Atum Session', version: '2' });
        expect(td.message.holder).toBe(EOA);
        expect(td.message.proof).toMatchObject({
          domain: NONCE.expected_domain,
          proofPurpose: 'authentication',
          type: 'EthereumEip712Signature2021',
        });
        const { EIP712Domain: _omit, ...structTypes } = td.types;
        const sig = wallet.signingKey.sign(
          ethers.TypedDataEncoder.hash(td.domain, structTypes, td.message),
        );
        return { r: sig.r, s: sig.s, v: sig.yParity.toString(16) };
      },
    };
    return { client, encodings };
  }

  it('signs the holder in through Turnkey typed data only', async () => {
    const { client, encodings } = typedOnlyTurnkey();
    const tk = await turnkeySessionSignerWithClient(client as never, {
      organizationId: 'org',
      walletId: 'wallet',
      apiPublicKey: 'pub',
      apiPrivateKey: 'priv',
      discoveryTimeoutMs: 1000,
      pinnedAddress: wallet.address,
    });
    const presentation = await signSessionPresentation({
      credentials: [credential(EOA)],
      signer: {
        getAddress: () => tk.address,
        signTypedData: (d, t, m) => tk.signTypedData(d as never, t as never, m),
      },
      nonce: NONCE,
      created: CREATED,
    });
    const res = await verifyVP(presentation, verifyAs(EOA));
    expect(res.proofForm).toBe('session_typed');
    expect(encodings).toEqual(['PAYLOAD_ENCODING_EIP712']);
  });

  it('refuses a wallet that is not the pinned account', async () => {
    const { client } = typedOnlyTurnkey();
    await expect(
      turnkeySessionSignerWithClient(client as never, {
        organizationId: 'org',
        walletId: 'wallet',
        apiPublicKey: 'pub',
        apiPrivateKey: 'priv',
        discoveryTimeoutMs: 1000,
        pinnedAddress: '0x00000000000000000000000000000000000000aa',
      }),
    ).rejects.toThrow();
  });
});
