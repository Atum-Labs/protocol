import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ethers } from 'ethers';
import {
  buildEnvelopeForAccount,
  computeRequestHash,
  signDeclaration,
  signerFromEthersWallet,
} from './signing';
import type { PaymentRequest, PreparePresentationResponse } from './generated/types.gen';
import { FIXTURE_DEPOSITOR_KEY } from './test-support/server-prepare-fixtures';

// Proofs the Go library prepared, written by its tests.
const GO_VECTOR = resolve(
  __dirname,
  '../../../../../../../declarations/PaymentRequestEnvelope/v1/bindings/go/signing/testdata/prepared-proofs.json',
);
interface GoVector {
  chain_id: string;
  holder_account: string;
  domain: string;
  payment_request: PaymentRequest;
  verifiable_credentials: Record<string, unknown>[];
  vp_signing: PreparePresentationResponse['vp_signing'];
}

// The docs tell callers of this library to build both proofs with it instead of asking a gateway to
// prepare them, so it must build the same ones.
describe('the identity proofs built here and those the Go library prepares', () => {
  const v: GoVector = JSON.parse(readFileSync(GO_VECTOR, 'utf8'));
  const { created } = v.vp_signing;
  const wallet = signerFromEthersWallet(new ethers.Wallet(FIXTURE_DEPOSITOR_KEY));
  let digests: string[];
  const signer = {
    getAddress: () => wallet.getAddress(),
    signDigest: (digest: Uint8Array) => {
      digests.push(ethers.hexlify(digest));
      return wallet.signDigest(digest);
    },
  };

  beforeEach(() => {
    digests = [];
  });

  it('are the same request proof', async () => {
    const signed = await signDeclaration(v.payment_request, signer, {
      chainId: Number(v.chain_id.split(':')[1]),
      created,
    });

    expect(digests).toEqual([v.vp_signing.payment_request.signing_input]);
    const { jws, ...proof } = signed.proof;
    // This library spells the address with its checksum, which the digest does not cover.
    expect({ ...proof, verificationMethod: proof.verificationMethod.toLowerCase() }).toEqual({
      ...v.vp_signing.payment_request.unsigned_proof,
      verificationMethod: v.vp_signing.verification_method.toLowerCase(),
    });
    expect(jws!.startsWith(v.vp_signing.jws_prefix!)).toBe(true);
  });

  it('are the same presentation', async () => {
    const { proof, ...presentation } = await buildEnvelopeForAccount(v.chain_id, v.holder_account, {
      holderVCs: v.verifiable_credentials,
      signer,
      challenge: await computeRequestHash(v.payment_request),
      domain: v.domain,
      created,
    });

    expect(digests).toEqual([v.vp_signing.presentation.signing_input]);
    const { jws: _jws, ...unsigned } = proof;
    expect({ ...presentation, proof: unsigned }).toEqual(
      v.vp_signing.presentation.unsigned_presentation,
    );
  });
});
