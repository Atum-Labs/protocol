import { ethers } from 'ethers';
import { requestSessionToken, signSessionPresentation, signerFromEthersWallet } from './signing';
import type { SessionFetch, SessionNonce } from './signing';
import { turnkeySessionSignerWithClient } from './signers/turnkey-impl';

// The session presentation's typed form, for a key whose signing policy reads typed data, and
// contract wallets (EIP-1271) as the holder. Every assertion is against the verifier the
// authorization service runs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { verifyVP } = require('@atum-labs/ld-signing');

const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const CREATED = '2026-04-01T00:00:00.000Z';
const wallet = new ethers.Wallet(KEY);
const EOA = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
const CONTRACT = '0x000000000000000000000000000000000000c0de';
const CONTRACT_HOLDER = `did:pkh:eip155:1:${CONTRACT}`;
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

// A contract wallet that accepts signatures by the wallet's key, as an EIP-1271 module checking
// its authorised key does.
const contractAcceptsWallet = (
  chain: string,
  address: string,
  digest: Uint8Array,
  sig: Uint8Array,
) =>
  chain === 'eip155:1' &&
  address.toLowerCase() === CONTRACT &&
  ethers.recoverAddress(digest, ethers.Signature.from(ethers.hexlify(sig))).toLowerCase() ===
    wallet.address.toLowerCase();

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
  it('signs the typed form with a typed-data signer, and the verifier accepts it as that form', async () => {
    const presentation = await signSessionPresentation({
      credentials: [credential(EOA)],
      signer: typedOnly,
      nonce: NONCE,
      created: CREATED,
    });
    const res = await verifyVP(presentation, verifyAs(EOA));
    expect(res.proofForm).toBe('session_typed');
    expect(res.contractHolder).toBe(false);
    // A verifier that doesn't take the typed form refuses it.
    await expect(
      verifyVP(presentation, verifyAs(EOA, { acceptSessionPresentationTypedProof: false })),
    ).rejects.toThrow();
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

describe('signSessionPresentation, contract wallet holder', () => {
  it('signs for the contract with its key, and the verifier accepts it when the contract does', async () => {
    const presentation = await signSessionPresentation({
      credentials: [credential(CONTRACT_HOLDER)],
      signer: wallet,
      nonce: NONCE,
      created: CREATED,
      contractHolder: CONTRACT_HOLDER,
    });
    expect(presentation.holder).toBe(CONTRACT_HOLDER);
    const res = await verifyVP(
      presentation,
      verifyAs(CONTRACT_HOLDER, { contractHolderSignature: contractAcceptsWallet }),
    );
    expect(res.contractHolder).toBe(true);
    expect(res.holder).toBe(CONTRACT_HOLDER);
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
    // No contract verifier: refused.
    await expect(verifyVP(presentation, verifyAs(CONTRACT_HOLDER))).rejects.toThrow();
  });

  it('refuses a contractHolder that is not the account the credentials are issued to', async () => {
    await expect(
      signSessionPresentation({
        credentials: [credential(CONTRACT_HOLDER)],
        signer: wallet,
        nonce: NONCE,
        created: CREATED,
        contractHolder: 'did:pkh:eip155:1:0x00000000000000000000000000000000000000bb',
      }),
    ).rejects.toThrow(/must be the did:pkh:eip155 account the credentials are issued to/);
  });

  it('refuses a digest-only signer for a contract holder: the contract is only offered the typed digest', async () => {
    await expect(
      signSessionPresentation({
        credentials: [credential(CONTRACT_HOLDER)],
        signer: signerFromEthersWallet(wallet),
        nonce: NONCE,
        created: CREATED,
        contractHolder: CONTRACT_HOLDER,
      }),
    ).rejects.toThrow(/typed form/);
  });

  it('requestSessionToken carries contractHolder through to the exchange', async () => {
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
      credentials: [credential(CONTRACT_HOLDER)],
      signer: wallet,
      contractHolder: CONTRACT_HOLDER,
      fetch,
    });
    const res = await verifyVP(sent, {
      ...verifyAs(CONTRACT_HOLDER, { contractHolderSignature: contractAcceptsWallet }),
      now: new Date(),
    });
    expect(res.contractHolder).toBe(true);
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
        expect(td.primaryType).toBe('AtumSessionPresentation');
        const { EIP712Domain: _omit, ...structTypes } = td.types;
        const sig = wallet.signingKey.sign(
          ethers.TypedDataEncoder.hash(td.domain, structTypes, td.message),
        );
        return { r: sig.r, s: sig.s, v: sig.yParity.toString(16) };
      },
    };
    return { client, encodings };
  }

  it('signs a contract holder in through Turnkey typed data only', async () => {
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
      credentials: [credential(CONTRACT_HOLDER)],
      signer: {
        getAddress: () => tk.address,
        signTypedData: (d, t, m) => tk.signTypedData(d as never, t as never, m),
      },
      nonce: NONCE,
      created: CREATED,
      contractHolder: CONTRACT_HOLDER,
    });
    const res = await verifyVP(
      presentation,
      verifyAs(CONTRACT_HOLDER, { contractHolderSignature: contractAcceptsWallet }),
    );
    expect(res.contractHolder).toBe(true);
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
