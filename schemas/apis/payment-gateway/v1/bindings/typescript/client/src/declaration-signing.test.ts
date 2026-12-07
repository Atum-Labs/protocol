import bs58 from 'bs58';
import { ethers } from 'ethers';
import nacl from 'tweetnacl';
import { Address } from '@atum-labs/stellar-escrow-encoding';
import {
  buildEnvelope,
  signDeclaration,
  verifyDeclaration,
  computeRequestHash,
  didForAccount,
  ed25519SignerFromSecretKey,
  signerFromEthersWallet,
  verificationMethodForAccount,
} from './signing';
import {
  atumIdCredentialFor,
  ENVELOPE_DOMAIN,
  verifyRequestPresentation,
} from './test-support/credentials';
import { signPaymentRequest } from './index';
import type { DeclarationSigner } from './signing';
import type { PaymentRequest, SignedMessage } from './generated/types.gen';
import { tronBase58 } from './test-support/quotes';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
// ethers owns the key; the SDK only borrows a digest-signing capability from it.
const wallet = new ethers.Wallet(PRIVATE_KEY);
const signer = signerFromEthersWallet(wallet);
// proof.created is inside the signed payload, so it is pinned rather than left to the clock.
const CREATED = '2026-04-01T00:00:00.000Z';

// The full top-level field set: computeRequestHash refuses a partial document, so a minimal
// stub would only exercise its validation.
function request(): PaymentRequest {
  return {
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
}

describe('signDeclaration', () => {
  it('attaches a Data Integrity proof naming the signing key', async () => {
    const signed = await signDeclaration(request(), signer, { chainId: 1, created: CREATED });

    expect(signed.proof).toBeDefined();
    expect(signed.proof.type).toBe('EcdsaSecp256k1RecoverySignature2020');
    expect(signed.proof.proofPurpose).toBe('assertionMethod');
    expect(signed.proof.created).toBe(CREATED);

    // The verificationMethod must name the address the key derives to. Derived here with
    // ethers rather than read back out of the proof, so the assertion compares two
    // independent computations.
    const address = new ethers.Wallet(PRIVATE_KEY).address.toLowerCase();
    expect(signed.proof.verificationMethod).toBe(`did:pkh:eip155:1:${address}#blockchainAccountId`);
  });

  it('is reproducible for the same request, key and instant', async () => {
    const a = await signDeclaration(request(), signer, { chainId: 1, created: CREATED });
    const b = await signDeclaration(request(), signer, { chainId: 1, created: CREATED });
    expect(a.proof.jws).toBe(b.proof.jws);
  });

  it('does not mutate the request it was given', async () => {
    const original = request();
    await signDeclaration(original, signer, { chainId: 1, created: CREATED });
    expect(original).not.toHaveProperty('proof');
    expect(original).not.toHaveProperty('@context');
  });

  it('round-trips through verifyDeclaration, recovering the signing address', async () => {
    const signed = await signDeclaration(request(), signer, { chainId: 1, created: CREATED });
    const result = await verifyDeclaration(signed);

    const address = new ethers.Wallet(PRIVATE_KEY).address.toLowerCase();
    expect(result.signer.kind).toBe('recovered-secp256k1');
    if (result.signer.kind !== 'recovered-secp256k1') throw new Error('unreachable');
    expect(result.signer.address).toBe(address);
    expect(result.signer.did).toBe(`did:pkh:eip155:1:${address}`);
  });

  // The upstream verifier does NOT reject a tampered document: a recovery-based suite simply
  // recovers a different address, and it returns that alongside the document's own claimed
  // DID without comparing them. This wrapper performs the binding, so the assertion below is
  // testing THIS package's check, not the library's.
  it('rejects a tampered document by throwing', async () => {
    const signed = await signDeclaration(request(), signer, { chainId: 1, created: CREATED });
    const tampered = { ...signed, request_id: 'req-someone-elses' } as typeof signed;
    await expect(verifyDeclaration(tampered)).rejects.toThrow();
  });
});

describe('computeRequestHash', () => {
  it('is stable for the same request and differs for a changed one', async () => {
    const a = await computeRequestHash(request());
    const b = await computeRequestHash(request());
    expect(a).toBe(b);

    const changed = { ...request(), request_id: 'req-declaration-2' } as PaymentRequest;
    expect(await computeRequestHash(changed)).not.toBe(a);
  });
});

// The two functions differ by one word in their names and do entirely different jobs. This is
// the guard against the conflation: neither does the other's work, so a caller that signs only
// one has authorized a transfer by an unidentified document, or attested a document that
// authorizes nothing.
describe('the document signature and the transfer authorization are not interchangeable', () => {
  function requestWithSenderAuth(): PaymentRequest {
    const base = request() as unknown as Record<string, unknown>;
    return {
      ...base,
      request_id: 'req-both-1',
      sender_auth: {
        message_scheme: 'EVM_PERMIT2',
        signed_messages: [{ message: '0xaa', signature: '' } as SignedMessage],
      },
    } as unknown as PaymentRequest;
  }

  it('signDeclaration leaves sender_auth unsigned', async () => {
    const signed = await signDeclaration(requestWithSenderAuth(), signer, {
      chainId: 1,
      created: CREATED,
    });
    expect(signed.proof).toBeDefined();
    expect(signed.sender_auth?.signed_messages?.[0]?.signature).toBe('');
  });

  it('signPaymentRequest attaches no document proof', async () => {
    const signer = {
      sign: async () => ({ signature: '0xdeadbeef' }),
    };
    const signed = await signPaymentRequest(requestWithSenderAuth(), signer);
    expect(signed.sender_auth?.signed_messages?.[0]?.signature).toBe('0xdeadbeef');
    expect(signed).not.toHaveProperty('proof');
  });
});

// The point of the signer seam: a holder whose key never enters this process can still sign.
describe('signDeclaration accepts a signer rather than a key', () => {
  it('works with a custodial-style async signer', async () => {
    const remote: DeclarationSigner = {
      getAddress: async () => wallet.address,
      signDigest: async (digest) => {
        await new Promise((r) => setTimeout(r, 1));
        const sig = wallet.signingKey.sign(digest);
        const out = new Uint8Array(65);
        out.set(ethers.getBytes(sig.r), 0);
        out.set(ethers.getBytes(sig.s), 32);
        out[64] = sig.yParity;
        return out;
      },
    };
    const signed = await signDeclaration(request(), remote, { chainId: 1, created: CREATED });
    const res = await verifyDeclaration(signed);
    expect(res.signer.kind).toBe('recovered-secp256k1');
  });

  it('produces the same proof as the ethers adapter for the same key', async () => {
    const viaAdapter = await signDeclaration(request(), signer, { chainId: 1, created: CREATED });
    const manual: DeclarationSigner = {
      getAddress: () => wallet.address,
      signDigest: (digest) => {
        const sig = wallet.signingKey.sign(digest);
        const out = new Uint8Array(65);
        out.set(ethers.getBytes(sig.r), 0);
        out.set(ethers.getBytes(sig.s), 32);
        out[64] = sig.yParity;
        return out;
      },
    };
    const viaManual = await signDeclaration(request(), manual, { chainId: 1, created: CREATED });
    expect(viaManual.proof.jws).toBe(viaAdapter.proof.jws);
  });

  it('refuses a signer that pre-applied the recovery alignment', async () => {
    const preApplied: DeclarationSigner = {
      getAddress: () => wallet.address,
      signDigest: (digest) => {
        const sig = wallet.signingKey.sign(digest);
        const out = new Uint8Array(65);
        out.set(ethers.getBytes(sig.r), 0);
        out.set(ethers.getBytes(sig.s), 32);
        out[64] = sig.yParity + 27;
        return out;
      },
    };
    await expect(
      signDeclaration(request(), preApplied, { chainId: 1, created: CREATED }),
    ).rejects.toThrow(/must not pre-apply/);
  });

  it('does not accept a hex private key where a signer belongs', async () => {
    // The old shape. It must fail loudly rather than be silently coerced, so a caller
    // upgrading gets an error instead of a mystery.
    await expect(
      signDeclaration(request(), PRIVATE_KEY as unknown as DeclarationSigner, {
        chainId: 1,
        created: CREATED,
      }),
    ).rejects.toThrow(/must implement getAddress and signDigest/);
  });
});

describe('verifyDeclaration on an Ed25519 proof', () => {
  it("takes a Solana payer's public key from the proof's DID", async () => {
    /* eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded as declaration-signing.ts loads it */
    const ldSigning = require('@atum-labs/payment-request-ld-signing');
    const key = nacl.sign.keyPair.fromSeed(
      Buffer.from(ethers.id('declaration test solana payer').slice(2), 'hex'),
    );
    const did = `did:pkh:solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${bs58.encode(key.publicKey)}`;
    const signed = await ldSigning.signPaymentRequestEd25519(request(), key.secretKey, {
      verificationMethod: `${did}#blockchainAccountId`,
      created: CREATED,
    });

    const { signer: verified } = await verifyDeclaration(signed);
    expect(verified).toEqual({
      kind: 'self-asserted-ed25519',
      publicKey: key.publicKey,
      did,
    });
  });
});

// The gateway binds the presentation's holder to the signer of the request it carries, so an
// ed25519 holder must sign both with the same key.
describe('signDeclaration with an ed25519 signer', () => {
  const key = nacl.sign.keyPair.fromSeed(
    Buffer.from(ethers.id('declaration test ed25519 holder').slice(2), 'hex'),
  );
  const ed25519Signer = ed25519SignerFromSecretKey(key.secretKey);
  const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
  const solanaAccount = bs58.encode(key.publicKey);
  const solanaMethod = verificationMethodForAccount(SOLANA, solanaAccount);

  /** The request with its source on `chainId`, paid from `account`. */
  function requestOn(chainId: string, account: string): PaymentRequest {
    const base = request();
    return {
      ...base,
      source: {
        account,
        asset_identifier: `${chainId}/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`,
      },
    } as PaymentRequest;
  }
  const solanaRequest = () => requestOn(SOLANA, solanaAccount);
  const stellarAccount = Address.account(key.publicKey).toString();

  it.each([
    ['Solana', SOLANA, solanaAccount],
    ['Stellar', 'stellar:pubnet', stellarAccount],
  ])(
    'a %s holder signs the request and its envelope as one identity',
    async (_l, chainId, account) => {
      const holder = didForAccount(chainId, account);
      const verificationMethod = verificationMethodForAccount(chainId, account);

      const signed = await signDeclaration(requestOn(chainId, account), ed25519Signer, {
        verificationMethod,
      });
      const { signer: inner } = await verifyDeclaration(signed);
      const challenge = await computeRequestHash(signed);
      const envelope = await buildEnvelope({
        holderVCs: [atumIdCredentialFor(holder)],
        signer: ed25519Signer,
        holder,
        verificationMethod,
        challenge,
        domain: ENVELOPE_DOMAIN,
      });

      expect(inner).toEqual({
        kind: 'self-asserted-ed25519',
        publicKey: key.publicKey,
        did: holder,
      });
      await expect(
        verifyRequestPresentation(envelope, { holder: inner.did, challenge }),
      ).resolves.toBeDefined();
    },
  );

  it('signs through a signer as the secret key does', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- loaded as declaration-signing.ts loads it
    const ldSigning = require('@atum-labs/payment-request-ld-signing');
    const opts = { verificationMethod: solanaMethod, created: CREATED };
    expect(await signDeclaration(solanaRequest(), ed25519Signer, opts)).toEqual(
      await ldSigning.signPaymentRequestEd25519(solanaRequest(), key.secretKey, opts),
    );
  });

  it.each([
    ['no fragment', `did:pkh:${SOLANA}:${solanaAccount}`],
    ['another well-formed fragment', `did:pkh:${SOLANA}:${solanaAccount}#key-1`],
    ['an upper-case namespace', `did:pkh:SOLANA:${SOLANA.split(':')[1]}:${solanaAccount}`],
    ['an empty fragment', `did:pkh:${SOLANA}:${solanaAccount}#`],
  ])(
    'accepts a verificationMethod with %s, as the verifier does',
    async (_label, verificationMethod) => {
      const signed = await signDeclaration(solanaRequest(), ed25519Signer, { verificationMethod });
      await expect(verifyDeclaration(signed)).resolves.toBeDefined();
    },
  );

  it.each([
    [
      'the verificationMethod',
      () => solanaRequest(),
      `did:pkh:${SOLANA.toLowerCase()}:${solanaAccount}`,
    ],
    ['the source', () => requestOn(SOLANA.toUpperCase(), solanaAccount), solanaMethod],
  ])(
    'accepts a source chain spelled in another case in %s, as the verifier does',
    async (_label, req, verificationMethod) => {
      const signed = await signDeclaration(req(), ed25519Signer, { verificationMethod });
      await expect(verifyDeclaration(signed)).resolves.toBeDefined();
    },
  );

  it('accepts an upper-case DID:PKH and STELLAR, as the verifier does', async () => {
    const signed = await signDeclaration(
      requestOn('stellar:pubnet', stellarAccount),
      ed25519Signer,
      {
        verificationMethod: `DID:PKH:STELLAR:pubnet:${stellarAccount}`,
      },
    );
    await expect(verifyDeclaration(signed)).resolves.toBeDefined();
  });

  const shape = /^signDeclaration: an ed25519 verificationMethod is a Solana or Stellar did:pkh/;
  it.each<[string, () => Promise<unknown>, RegExp]>([
    [
      'an ed25519 signer without verificationMethod',
      () => signDeclaration(solanaRequest(), ed25519Signer),
      /^signDeclaration: an ed25519 signer needs verificationMethod/,
    ],
    [
      'an ed25519 signer for an EVM verificationMethod',
      () =>
        signDeclaration(solanaRequest(), ed25519Signer, {
          verificationMethod: verificationMethodForAccount('eip155:1', wallet.address),
        }),
      /^signDeclaration: .*secp256k1 key, but the signer is ed25519/,
    ],
    [
      'an ed25519 signer for a Tron verificationMethod',
      () =>
        signDeclaration(solanaRequest(), ed25519Signer, {
          verificationMethod: verificationMethodForAccount(
            'tron:shasta',
            'TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs',
          ),
        }),
      /^signDeclaration: .*secp256k1 key, but the signer is ed25519/,
    ],
    [
      'an ed25519 signer for an upper-case EIP155 verificationMethod',
      () =>
        signDeclaration(solanaRequest(), ed25519Signer, {
          verificationMethod: `did:pkh:EIP155:1:${wallet.address}#blockchainAccountId`,
        }),
      /^signDeclaration: .*secp256k1 key, but the signer is ed25519/,
    ],
    [
      'a malformed verificationMethod',
      () =>
        signDeclaration(solanaRequest(), ed25519Signer, {
          verificationMethod: `${solanaMethod.split('#')[0]}#a b`,
        }),
      shape,
    ],
    [
      'a verificationMethod on another network than the source',
      () =>
        signDeclaration(solanaRequest(), ed25519Signer, {
          verificationMethod: verificationMethodForAccount('solana:devnet', solanaAccount),
        }),
      /^signDeclaration: verificationMethod names solana:devnet, but the request's source chain is solana:EtWT/,
    ],
    [
      'a Stellar verificationMethod on another network than the source',
      () =>
        signDeclaration(requestOn('stellar:pubnet', stellarAccount), ed25519Signer, {
          verificationMethod: verificationMethodForAccount('stellar:testnet', stellarAccount),
        }),
      /^signDeclaration: verificationMethod names stellar:testnet, but the request's source chain is stellar:pubnet/,
    ],
    [
      'chainId with an ed25519 signer',
      () =>
        signDeclaration(solanaRequest(), ed25519Signer, {
          chainId: 1,
          verificationMethod: solanaMethod,
        }),
      /^signDeclaration: chainId is for a secp256k1 signer/,
    ],
    [
      'an EVM verificationMethod with a secp256k1 signer',
      () =>
        signDeclaration(request(), signer, {
          verificationMethod: verificationMethodForAccount('eip155:1', wallet.address),
        }),
      /^signDeclaration: a secp256k1 signer's verificationMethod names a Tron account/,
    ],
  ])('refuses %s', async (_label, sign, message) => {
    await expect(sign()).rejects.toThrow(message);
  });
});

describe('signDeclaration for a Tron account', () => {
  const TRON = 'tron:shasta';
  const tronAccount = tronBase58(wallet.address);
  const tronMethod = verificationMethodForAccount(TRON, tronAccount);
  const tronRequest = (chainId = TRON, account = tronAccount): PaymentRequest =>
    ({
      ...request(),
      source: { account, asset_identifier: `${chainId}/trc20:TXYZopYRdj2D9XRtbG411XZZ3kM5VkAeBf` },
    }) as PaymentRequest;

  it('names the Tron account, and verifies as the key it recovers', async () => {
    const signed = await signDeclaration(tronRequest(), signer, {
      verificationMethod: tronMethod,
      created: CREATED,
    });
    expect(signed.proof.type).toBe('EcdsaSecp256k1RecoverySignature2020');
    expect(signed.proof.verificationMethod).toBe(tronMethod);
    await expect(verifyDeclaration(signed)).resolves.toEqual({
      cryptosuite: 'EcdsaSecp256k1RecoverySignature2020',
      signer: {
        kind: 'recovered-secp256k1',
        address: wallet.address.toLowerCase(),
        did: `did:pkh:${TRON}:${tronAccount}`,
      },
    });
  });

  // The verifiers read a did:pkh prefix in any case, so a method written did:pkh:TRON signs and
  // verifies as the same account.
  it('takes a Tron verificationMethod whose prefix is written in another case', async () => {
    const method = tronMethod.replace('did:pkh:tron:', 'did:pkh:TRON:');
    const signed = await signDeclaration(tronRequest(), signer, {
      verificationMethod: method,
      created: CREATED,
    });
    expect(signed.proof.verificationMethod).toBe(method);
    await expect(verifyDeclaration(signed)).resolves.toMatchObject({
      signer: { address: wallet.address.toLowerCase() },
    });
  });

  it('refuses a document whose Tron account was changed after signing', async () => {
    const signed = await signDeclaration(tronRequest(), signer, {
      verificationMethod: tronMethod,
      created: CREATED,
    });
    const other = tronBase58(new ethers.Wallet(ethers.id('another tron key')).address);
    await expect(
      verifyDeclaration({
        ...signed,
        proof: { ...signed.proof, verificationMethod: verificationMethodForAccount(TRON, other) },
      }),
    ).rejects.toThrow(/has been altered since it was signed/);
  });

  it.each<[string, () => Promise<unknown>, RegExp]>([
    [
      'a Tron account that is not the signer',
      () =>
        signDeclaration(tronRequest(), signer, {
          verificationMethod: verificationMethodForAccount(
            TRON,
            tronBase58(new ethers.Wallet(ethers.id('another tron key')).address),
          ),
        }),
      /does not name the signer's account/,
    ],
    [
      'the Tron account written as a hex address',
      () =>
        signDeclaration(tronRequest(), signer, {
          verificationMethod: verificationMethodForAccount(TRON, wallet.address),
        }),
      /does not name the signer's account/,
    ],
    [
      'chainId beside a Tron verificationMethod',
      () => signDeclaration(tronRequest(), signer, { chainId: 1, verificationMethod: tronMethod }),
      /^signDeclaration: chainId names an EVM account/,
    ],
    [
      'a Tron verificationMethod on another network than the source',
      () =>
        signDeclaration(tronRequest('tron:mainnet'), signer, { verificationMethod: tronMethod }),
      /^signDeclaration: verificationMethod names tron:shasta, but the request's source chain is tron:mainnet/,
    ],
  ])('refuses %s', async (_label, sign, message) => {
    await expect(sign()).rejects.toThrow(message);
  });
});
