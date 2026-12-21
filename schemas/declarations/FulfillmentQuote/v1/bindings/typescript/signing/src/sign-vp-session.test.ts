import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { SigningKey, Wallet, getBytes } from "ethers";
import { recoverSecp256k1Signer, sessionPresentationTypedDigest } from "@atum-labs/ld-data-integrity";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

import { signSessionPresentationWithTypedDataSigner, signVPWithSigner, signVPWithTypedDataSigner } from "./sign-vp.js";
import {
  ContractSignatureUnavailableError,
  verifyVP,
  type ContractSignatureVerifier,
  type VerifyVPOptions,
} from "./verify-vp.js";
import { W3C_VC_V1_CONTEXT_URL } from "./canonicalize.js";

// The typed form of the session presentation, and contract wallets as its holder. Mirror of
// verify_vp_session_test.go.

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const wallet = new Wallet(KEY);
const EOA_HOLDER = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
const CONTRACT = "0x000000000000000000000000000000000000c0de";
const CONTRACT_HOLDER = `did:pkh:eip155:1:${CONTRACT}`;
const CHALLENGE = "req-fixture-1";
const DOMAIN = "did:web:settler.atum.network";
const CREATED = "2026-04-01T00:00:00.000Z";

function credentials(holder: string): VerifiableCredential[] {
  return [
    {
      "@context": [W3C_VC_V1_CONTEXT_URL, "https://schemas.atum.xyz/credentials/known-to-atum/v1"],
      id: "urn:uuid:5b5d7e0e-9d27-4f1f-a5db-3a52cfb24d2f",
      type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
      issuer: "did:web:atumlabs.xyz",
      issuanceDate: "2026-01-01T00:00:00Z",
      credentialSubject: { id: holder, role: "psp" },
      proof: {
        type: "EcdsaSecp256k1RecoverySignature2020",
        created: "2026-01-01T00:00:00Z",
        verificationMethod: "did:web:atumlabs.xyz#key-1",
        proofPurpose: "assertionMethod",
      },
    } as unknown as VerifiableCredential,
  ];
}

function signOptions(holder: string, domain = DOMAIN) {
  return { holder, verificationMethod: `${holder}#blockchainAccountId`, challenge: CHALLENGE, domain, created: CREATED };
}

function verifyOptions(holder: string, extra: Partial<VerifyVPOptions> = {}): VerifyVPOptions {
  return {
    expectedChallenge: CHALLENGE,
    expectedDomain: DOMAIN,
    expectedHolder: holder,
    now: new Date("2026-04-01T00:00:30Z"),
    maxProofAgeMs: 60 * 60 * 1000,
    acceptSessionPresentationTypedProof: true,
    ...extra,
  };
}

function rawSigned(holder: string) {
  return signVPWithSigner(
    credentials(holder),
    {
      signDigest: (digest) => {
        const sig = new SigningKey(KEY).sign(digest);
        const out = new Uint8Array(65);
        out.set(getBytes(sig.r), 0);
        out.set(getBytes(sig.s), 32);
        out[64] = sig.yParity;
        return out;
      },
    },
    signOptions(holder)
  );
}

const PRE_CONTEXT_URL = "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld";
const PRE_CONTEXT = JSON.parse(
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../../PaymentRequestEnvelope/v1/context.jsonld"), "utf-8")
) as Record<string, unknown>;

function preSignOptions(holder: string) {
  return {
    ...signOptions(holder),
    declarationType: "PaymentRequestEnvelope",
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
  };
}

// A PaymentRequestEnvelope signed in the session form, which no signer here produces: the envelope's
// hashes are read off the typed signer's request, then the session digest over them is signed raw.
async function preSignedInSessionForm(holder: string) {
  let hashes: { proofHash: string; docHash: string } | undefined;
  await signVPWithTypedDataSigner(
    credentials(holder),
    {
      getAddress: () => wallet.address,
      signTypedData: async (_d, _t, message) => {
        hashes = message as typeof hashes;
        throw new Error("captured");
      },
    },
    preSignOptions(holder)
  ).catch(() => undefined);
  if (!hashes) throw new Error("the typed signer was never asked");
  const digest = sessionPresentationTypedDigest(DOMAIN, CHALLENGE, holder, getBytes(hashes.proofHash), getBytes(hashes.docHash));
  return signVPWithSigner(credentials(holder), { signDigest: () => vZeroOne(new SigningKey(KEY).sign(digest)) }, preSignOptions(holder));
}

function preVerifyOptions(holder: string, extra: Partial<VerifyVPOptions> = {}): VerifyVPOptions {
  return verifyOptions(holder, {
    expectedDeclarationType: "PaymentRequestEnvelope",
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
    acceptPaymentRequestEnvelopeTypedProof: true,
    ...extra,
  });
}

function vZeroOne(sig: { r: string; s: string; yParity: number }): Uint8Array {
  const out = new Uint8Array(65);
  out.set(getBytes(sig.r), 0);
  out.set(getBytes(sig.s), 32);
  out[64] = sig.yParity;
  return out;
}

// A contract wallet that accepts signatures by one key, as an EIP-1271 module checking its authorised key
// does. It records every digest it is asked about.
function contract(opts: { key?: string; fail?: boolean } = {}) {
  const asked: Uint8Array[] = [];
  const key = (opts.key ?? wallet.address).toLowerCase();
  return {
    asked,
    verifier: async (chain: string, address: string, digest: Uint8Array, sig: Uint8Array) => {
      asked.push(digest);
      if (opts.fail) throw new Error("node timeout");
      if (chain !== "eip155:1" || address.toLowerCase() !== CONTRACT || sig.length !== 65) return false;
      return recoverSecp256k1Signer(digest, sig).toLowerCase() === key;
    },
  };
}

describe("session presentation, typed form", () => {
  it("verifies where accepted and reports the form", async () => {
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, signOptions(EOA_HOLDER));
    const res = await verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER));
    expect(res.proofForm).toBe("session_typed");
    expect(res.contractHolder).toBe(false);
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
  });

  it("is refused by a verifier that doesn't accept the form", async () => {
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, signOptions(EOA_HOLDER));
    await expect(
      verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER, { acceptSessionPresentationTypedProof: false }))
    ).rejects.toThrow();
  });

  it("reports the raw form", async () => {
    const res = await verifyVP((await rawSigned(EOA_HOLDER)) as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER));
    expect(res.proofForm).toBe("raw");
  });

  it("binds the environment: typed data for another domain doesn't verify here", async () => {
    // Signed as if for did:web:other, but carrying this environment's proof.domain: a signer that
    // signed typed data for another environment.
    const forOther = await signSessionPresentationWithTypedDataSigner(
      credentials(EOA_HOLDER),
      {
        getAddress: () => wallet.address,
        signTypedData: (domain, types, message) => wallet.signTypedData(domain, types, { ...message, domain: "did:web:other" }),
      },
      signOptions(EOA_HOLDER)
    ).catch((e) => e);
    // signTypedProof refuses a signature that doesn't recover over the requested data, so the
    // signer side already catches it; the verifier side is pinned in Go.
    expect(forOther).toBeInstanceOf(Error);
  });

  it("takes the domain from the presentation: one signed for another environment verifies there", async () => {
    const other = "did:web:auth.other.example";
    const c = contract();
    for (const [holder, extra] of [
      [EOA_HOLDER, {}],
      [CONTRACT_HOLDER, { contractHolderSignature: c.verifier }],
    ] as const) {
      const signed = await signSessionPresentationWithTypedDataSigner(credentials(holder), wallet, signOptions(holder, other));
      const res = await verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(holder, { ...extra, expectedDomain: other }));
      expect(res.proofForm).toBe("session_typed");
    }
    expect(c.asked).toHaveLength(1);
  });

  it("is never taken by a declared envelope, though the verifier accepts it", async () => {
    // The raw control verifies, so the refusal is the form's.
    const raw = await signVPWithSigner(
      credentials(EOA_HOLDER),
      { signDigest: (digest) => vZeroOne(new SigningKey(KEY).sign(digest)) },
      preSignOptions(EOA_HOLDER)
    );
    await expect(verifyVP(raw as unknown as Record<string, unknown>, preVerifyOptions(EOA_HOLDER))).resolves.toBeDefined();
    const signed = await preSignedInSessionForm(EOA_HOLDER);
    await expect(verifyVP(signed as unknown as Record<string, unknown>, preVerifyOptions(EOA_HOLDER))).rejects.toThrow();
  });

  it("refuses to sign a declared envelope", async () => {
    await expect(
      signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, {
        ...signOptions(EOA_HOLDER),
        declarationType: "PaymentRequestEnvelope",
      })
    ).rejects.toThrow(/declares no type/);
  });
});

describe("session presentation, contract wallet holder", () => {
  it("verifies when the contract accepts, asking it once about the session digest", async () => {
    const c = contract();
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    const res = await verifyVP(
      signed as unknown as Record<string, unknown>,
      verifyOptions(CONTRACT_HOLDER, { contractHolderSignature: c.verifier })
    );
    expect(res.contractHolder).toBe(true);
    expect(res.proofForm).toBe("session_typed");
    expect(res.holder).toBe(CONTRACT_HOLDER);
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
    expect(c.asked).toHaveLength(1);
  });

  it("is only ever offered the session digest: a raw-signed presentation is refused", async () => {
    const c = contract();
    const signed = await rawSigned(CONTRACT_HOLDER);
    await expect(
      verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(CONTRACT_HOLDER, { contractHolderSignature: c.verifier }))
    ).rejects.toThrow(/does not accept/);
    expect(c.asked).toHaveLength(1);
    // What it was asked about is not the digest the raw signature signs.
    const sig = getBytes(
      "0x" + Buffer.from(((signed as unknown as { proof: { jws: string } }).proof.jws.split(".")[2]), "base64url").toString("hex")
    );
    expect(recoverSecp256k1Signer(c.asked[0], sig).toLowerCase()).not.toBe(wallet.address.toLowerCase());
  });

  it("is refused without the hook", async () => {
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    await expect(verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(CONTRACT_HOLDER))).rejects.toThrow(
      /VP signer\/holder mismatch/
    );
  });

  // A hook without acceptSessionPresentationTypedProof would never be asked, so every contract holder
  // would be refused as a mismatch and the caller would find out only from refused sign-ins. verifyVP
  // refuses that configuration instead, for every presentation: an EOA's that verifies without the
  // hook too, and without asking anything.
  it("refuses a hook without the option as misconfigured, for every presentation", async () => {
    const c = contract();
    const noOption = { acceptSessionPresentationTypedProof: false, contractHolderSignature: c.verifier };
    const eoa = (await rawSigned(EOA_HOLDER)) as unknown as Record<string, unknown>;
    await expect(verifyVP(eoa, verifyOptions(EOA_HOLDER, { acceptSessionPresentationTypedProof: false }))).resolves.toBeDefined();
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    for (const [presentation, holder] of [
      [signed as unknown as Record<string, unknown>, CONTRACT_HOLDER],
      [eoa, EOA_HOLDER],
    ] as const) {
      await expect(verifyVP(presentation, verifyOptions(holder, noOption))).rejects.toThrow(
        /contractHolderSignature is set without acceptSessionPresentationTypedProof/
      );
    }
    expect(c.asked).toHaveLength(0);
  });

  // A hook that isn't a function, null or an object with a method, would throw a TypeError when
  // called, which would surface as ContractSignatureUnavailableError and read as retryable. It is a
  // configuration error, refused before anything is verified.
  it("refuses a hook that isn't a function as misconfigured, not unavailable", async () => {
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    for (const hook of [null, { verifyContractSignature: () => true }, "0xc0de"]) {
      const err = await verifyVP(
        signed as unknown as Record<string, unknown>,
        verifyOptions(CONTRACT_HOLDER, { contractHolderSignature: hook as unknown as ContractSignatureVerifier })
      ).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(ContractSignatureUnavailableError);
      expect((err as Error).message).toMatch(/contractHolderSignature must be a function/);
    }
  });

  it("never asks the contract about a declared envelope", async () => {
    const c = contract();
    const signed = await preSignedInSessionForm(CONTRACT_HOLDER);
    await expect(
      verifyVP(signed as unknown as Record<string, unknown>, preVerifyOptions(CONTRACT_HOLDER, { contractHolderSignature: c.verifier }))
    ).rejects.toThrow();
    expect(c.asked).toHaveLength(0);
  });

  it("is refused when the contract says no", async () => {
    const c = contract({ key: "0x00000000000000000000000000000000000000bb" });
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    await expect(
      verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(CONTRACT_HOLDER, { contractHolderSignature: c.verifier }))
    ).rejects.toThrow(/does not accept/);
  });

  // The hook gets a copy of the digest: the verifier recovers the signer from its own afterwards, so
  // a hook that writes over what it was given can't change the key the result reports.
  it("offers the hook copies, so it can't change the signer reported", async () => {
    const c = contract();
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    const res = await verifyVP(
      signed as unknown as Record<string, unknown>,
      verifyOptions(CONTRACT_HOLDER, {
        contractHolderSignature: async (chain, address, digest, sig) => {
          const ok = await c.verifier(chain, address, digest, sig);
          digest.fill(0);
          sig.fill(0);
          return ok;
        },
      })
    );
    expect(res.contractHolder).toBe(true);
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
  });

  // The hook is offered v as 27 or 28, whichever v the proof carries: an ecrecover-based
  // isValidSignature refuses a v of 0 or 1, though the verifier accepts the same signature with it.
  it("offers the hook v as 27 or 28, whichever v the proof carries", async () => {
    const signed = (await signSessionPresentationWithTypedDataSigner(
      credentials(CONTRACT_HOLDER),
      wallet,
      signOptions(CONTRACT_HOLDER)
    )) as unknown as { proof: { jws: string } };
    const [header, , sigPart] = signed.proof.jws.split(".");
    const sig = Buffer.from(sigPart, "base64url");
    const want = sig[64];
    expect([27, 28]).toContain(want);
    for (const v of [want, want - 27]) {
      sig[64] = v;
      const withV = { ...signed, proof: { ...signed.proof, jws: `${header}..${sig.toString("base64url")}` } };
      const seen: number[] = [];
      // Like an ecrecover-based isValidSignature, it refuses a v of 0 or 1.
      const ecrecoverWallet = (_chain: string, _address: string, digest: Uint8Array, s: Uint8Array) => {
        seen.push(s[64]);
        return (s[64] === 27 || s[64] === 28) && recoverSecp256k1Signer(digest, s).toLowerCase() === wallet.address.toLowerCase();
      };
      const res = await verifyVP(
        withV as unknown as Record<string, unknown>,
        verifyOptions(CONTRACT_HOLDER, { contractHolderSignature: ecrecoverWallet })
      );
      expect(res.contractHolder).toBe(true);
      expect(seen).toEqual([want]);
    }
  });

  it("is unavailable, not invalid, when the contract can't be asked", async () => {
    const c = contract({ fail: true });
    const signed = await signSessionPresentationWithTypedDataSigner(credentials(CONTRACT_HOLDER), wallet, signOptions(CONTRACT_HOLDER));
    await expect(
      verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(CONTRACT_HOLDER, { contractHolderSignature: c.verifier }))
    ).rejects.toBeInstanceOf(ContractSignatureUnavailableError);
  });
});

// A contract verifier is asked only about a did:pkh:eip155:<chain id>:0x<address> holder, the chain
// id a decimal with no leading zero. Any other holder, an eip155 account written another way or an
// account on another chain, gets exactly the error it gets with no contract verifier, and the
// verifier, which would accept anything, is never asked. The rows are shared with the Go suite.
describe("session presentation, which holders a contract verifier is asked about", () => {
  const table = JSON.parse(
    readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), "../../../../conformance/fixtures/contract-holder-vectors.json"),
      "utf-8"
    )
  ) as { rows: { name: string; holder: string; asked: boolean; chain?: string; refused?: string }[] };
  const refusals: Record<string, RegExp> = {
    signer_holder_mismatch: /VP signer\/holder mismatch/,
    unsupported_namespace: /is not supported for secp256k1 VP holder binding/,
  };

  it("has rows", () => {
    expect(table.rows.length).toBeGreaterThan(0);
  });

  for (const row of table.rows) {
    it(row.name, async () => {
      const signed = (await signSessionPresentationWithTypedDataSigner(
        credentials(row.holder),
        wallet,
        signOptions(row.holder)
      )) as unknown as Record<string, unknown>;
      const asked: string[] = [];
      const acceptAll = (chain: string, address: string) => {
        asked.push(`${chain} ${address}`);
        return true;
      };
      const withHook = verifyVP(signed, verifyOptions(row.holder, { contractHolderSignature: acceptAll }));
      if (row.asked) {
        const res = await withHook;
        expect(res.contractHolder).toBe(true);
        const address = row.holder.slice(`did:pkh:${row.chain}:`.length);
        expect(asked).toEqual([`${row.chain} ${address}`]);
        return;
      }
      const err = await withHook.catch((e: unknown) => e);
      const without = await verifyVP(signed, verifyOptions(row.holder)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(refusals[row.refused ?? ""] ?? /no refusal named/);
      expect((err as Error).message).toBe((without as Error).message);
      expect(asked).toEqual([]);
    });
  }
});
