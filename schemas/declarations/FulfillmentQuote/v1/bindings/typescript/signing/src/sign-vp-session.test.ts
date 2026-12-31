import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { SigningKey, Wallet, getBytes, hexlify } from "ethers";
import {
  AdmissionError,
  eip712ProofOptions,
  SESSION_PRESENTATION_EIP712_DOMAIN,
  SESSION_PRESENTATION_EIP712_PRIMARY_TYPE,
  sessionPresentationTypedDigest,
  signEip712Proof,
  UnknownContextError,
} from "@atum-labs/ld-data-integrity";
import type { VerifiableCredential } from "@atum-labs/schema-declarations/FulfillmentQuoteEnvelope/v1/bindings/typescript";

import { signSessionPresentationWithTypedDataSigner, signVPWithSigner } from "./sign-vp.js";
import { verifyVP, type VerifyVPOptions } from "./verify-vp.js";
import { W3C_VC_V1_CONTEXT_URL } from "./canonicalize.js";
import { prepareVPHashes } from "./prepare-vp.js";

// The typed form of the session presentation, an EthereumEip712Signature2021 proof. Mirror of
// verify_vp_session_test.go: the form is selected by its proof type and never by trial, the
// version 1 typed form is accepted under neither type, and the holder is always the key that signed.

type Json = Record<string, unknown>;

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const wallet = new Wallet(KEY);
const EOA_HOLDER = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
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

function sessionSigned(holder: string) {
  return signSessionPresentationWithTypedDataSigner(credentials(holder), wallet, signOptions(holder));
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

// The version 1 typed form, which no verifier accepts any more: an
// EcdsaSecp256k1RecoverySignature2020 proof over the EIP-712 digest of
// AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}, proofHash and docHash the
// raw form's hashes.
async function v1Signed(holder: string): Promise<Json> {
  const { hashes, assemble } = await prepareVPHashes(credentials(holder), signOptions(holder));
  const digest = sessionPresentationTypedDigest(DOMAIN, CHALLENGE, holder, hashes.proofHash, hashes.docHash);
  return assemble(vZeroOne(new SigningKey(KEY).sign(digest))) as unknown as Json;
}

// resign re-signs an edited presentation's EthereumEip712Signature2021 proof with the key, so only
// the edit is under test.
async function resign(signed: Json, edit: (vp: Json) => void): Promise<Json> {
  const vp = JSON.parse(JSON.stringify(signed)) as Json;
  edit(vp);
  const options = eip712ProofOptions(vp.proof as Json);
  delete vp.proof;
  return signEip712Proof(vp, options, SESSION_PRESENTATION_EIP712_DOMAIN, SESSION_PRESENTATION_EIP712_PRIMARY_TYPE, wallet);
}

function edit(signed: Json, f: (vp: Json, proof: Json) => void): Json {
  const vp = JSON.parse(JSON.stringify(signed)) as Json;
  f(vp, vp.proof as Json);
  return vp;
}

async function typedSigned(holder: string, domain = DOMAIN): Promise<Json> {
  return (await signSessionPresentationWithTypedDataSigner(credentials(holder), wallet, signOptions(holder, domain))) as unknown as Json;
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

const jwsSignature = (signed: Json): Uint8Array =>
  getBytes(`0x${Buffer.from(((signed.proof as Json).jws as string).split(".")[2], "base64url").toString("hex")}`);

function fqeSignOptions(holder: string) {
  return { ...signOptions(holder), declarationType: "FulfillmentQuoteEnvelope" };
}

// A FulfillmentQuoteEnvelope signed in the version 1 typed form, which no signer here produces any
// more: the version 1 session digest over the envelope's own hashes, signed raw.
async function fqeSignedInVersion1Form(holder: string) {
  const { hashes, assemble } = await prepareVPHashes(credentials(holder), fqeSignOptions(holder));
  const digest = sessionPresentationTypedDigest(DOMAIN, CHALLENGE, holder, hashes.proofHash, hashes.docHash);
  return assemble(vZeroOne(new SigningKey(KEY).sign(digest)));
}

describe("session presentation, typed form", () => {
  it("verifies where accepted and reports the form and the proof type", async () => {
    const res = await verifyVP(await typedSigned(EOA_HOLDER), verifyOptions(EOA_HOLDER));
    expect(res.proofForm).toBe("session_typed");
    expect(res.cryptosuite).toBe("EthereumEip712Signature2021");
    expect(res.signerAddress).toBe(wallet.address.toLowerCase());
  });

  it("is refused as an unsupported proof type by a verifier that doesn't accept the form", async () => {
    await expect(
      verifyVP(await typedSigned(EOA_HOLDER), verifyOptions(EOA_HOLDER, { acceptSessionPresentationTypedProof: false }))
    ).rejects.toThrow(/unsupported proof\.type "EthereumEip712Signature2021"/);
  });

  it("has the wire shape: the suite context, proofValue and eip712, no jws", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    expect(signed["@context"]).toEqual([
      W3C_VC_V1_CONTEXT_URL,
      "https://schemas.atum.network/declarations/FulfillmentQuoteEnvelope/v1/context.jsonld",
      "https://w3id.org/security/suites/eip712sig-2021/v1",
    ]);
    const proof = signed.proof as Json;
    expect(proof.type).toBe("EthereumEip712Signature2021");
    expect(proof.jws).toBeUndefined();
    expect(proof.proofValue).toMatch(/^0x[0-9a-f]{130}$/);
    const meta = proof.eip712 as Json;
    expect(meta.primaryType).toBe("VerifiablePresentation");
    expect(meta.domain).toEqual({
      name: "Atum Session",
      version: "2",
      verifyingContract: "0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA",
    });
  });

  it("leaves the raw form unchanged, with or without the typed form accepted", async () => {
    const raw = (await rawSigned(EOA_HOLDER)) as unknown as Json;
    for (const accept of [true, false]) {
      const res = await verifyVP(raw, verifyOptions(EOA_HOLDER, { acceptSessionPresentationTypedProof: accept }));
      expect(res.proofForm).toBe("raw");
      expect(res.cryptosuite).toBe("EcdsaSecp256k1RecoverySignature2020");
    }
  });

  // Nothing tries the version 1 digest any more: signed as before it is refused where the typed form
  // is accepted, and its signature carried under the new type is refused too, as is a raw one.
  it("refuses the version 1 typed form under either proof type, and a raw signature under the new one", async () => {
    const v1 = await v1Signed(EOA_HOLDER);
    await expect(verifyVP(v1, verifyOptions(EOA_HOLDER))).rejects.toThrow(/VP signer\/holder mismatch/);
    const typed = await typedSigned(EOA_HOLDER);
    for (const other of [v1, (await rawSigned(EOA_HOLDER)) as unknown as Json]) {
      const carried = edit(typed, (_, p) => {
        p.proofValue = hexlify(jwsSignature(other));
      });
      await expect(verifyVP(carried, verifyOptions(EOA_HOLDER))).rejects.toThrow(/VP signer\/holder mismatch/);
    }
  });

  // And no trial in the other direction: the EIP-712 signature in a raw-labelled proof is refused.
  it("refuses the EIP-712 signature carried under the raw proof type", async () => {
    const sig = getBytes(((await typedSigned(EOA_HOLDER)).proof as Json).proofValue as string);
    const raw = (await rawSigned(EOA_HOLDER)) as unknown as Json;
    const relabelled = edit(raw, (_, p) => {
      const header = (p.jws as string).split(".")[0];
      p.jws = `${header}..${Buffer.from(sig).toString("base64url")}`;
    });
    await expect(verifyVP(relabelled, verifyOptions(EOA_HOLDER))).rejects.toThrow(/VP signer\/holder mismatch/);
  });

  it("binds the environment and the challenge: either changed after signing no longer verifies", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    const otherEnv = edit(signed, (_, p) => {
      p.domain = "did:web:settler.other.network";
    });
    await expect(
      verifyVP(otherEnv, verifyOptions(EOA_HOLDER, { expectedDomain: "did:web:settler.other.network" }))
    ).rejects.toThrow(/VP signer\/holder mismatch/);
    const otherChallenge = edit(signed, (_, p) => {
      p.challenge = "req-fixture-2";
    });
    await expect(
      verifyVP(otherChallenge, verifyOptions(EOA_HOLDER, { expectedChallenge: "req-fixture-2" }))
    ).rejects.toThrow(/VP signer\/holder mismatch/);
  });

  it("takes the domain from the presentation: one signed for another environment verifies there", async () => {
    const other = "did:web:auth.other.example";
    const res = await verifyVP(await typedSigned(EOA_HOLDER, other), verifyOptions(EOA_HOLDER, { expectedDomain: other }));
    expect(res.proofForm).toBe("session_typed");
  });

  // The holder is always the key that signed. A presentation correctly signed in the session form,
  // naming another account as its holder, is refused at the verifier with the form accepted, as it is
  // with any option a JavaScript caller may still pass for a contract holder.
  it("refuses a well-formed session presentation that names another holder than its signer", async () => {
    const own = await typedSigned(EOA_HOLDER);
    await expect(verifyVP(own, verifyOptions(EOA_HOLDER))).resolves.toBeDefined();

    const OTHER_HOLDER = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa";
    const signed = await typedSigned(OTHER_HOLDER);
    await expect(verifyVP(signed, verifyOptions(OTHER_HOLDER))).rejects.toThrow(/VP signer\/holder mismatch/);
    const obsolete = { contractHolderSignature: () => true } as unknown as Partial<VerifyVPOptions>;
    await expect(verifyVP(signed, verifyOptions(OTHER_HOLDER, obsolete))).rejects.toThrow(/VP signer\/holder mismatch/);
  });

  it("signs every member: an edited credential fails the signature, an added member the types", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    const roleChanged = edit(signed, (vp) => {
      ((vp.verifiableCredential as Json[])[0].credentialSubject as Json).role = "settler";
    });
    await expect(verifyVP(roleChanged, verifyOptions(EOA_HOLDER))).rejects.toThrow(/VP signer\/holder mismatch/);
    const added = edit(signed, (vp) => {
      vp.id = "urn:uuid:added";
    });
    await expect(verifyVP(added, verifyOptions(EOA_HOLDER))).rejects.toThrow(
      expect.objectContaining({ code: "typesMismatch" })
    );
  });

  // The proof names the holder's key, exactly: the holder's DID and #blockchainAccountId. A genuine
  // signature whose verificationMethod names another DID, or another fragment of the holder's, is
  // refused. Mirror of TestSessionTyped_VerificationMethodIsTheHolders.
  it("refuses a verificationMethod that is not exactly the holder's #blockchainAccountId", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    for (const [name, vm] of [
      ["another DID", "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa#blockchainAccountId"],
      ["another fragment", `${EOA_HOLDER}#key-1`],
      ["an empty fragment", `${EOA_HOLDER}#`],
      ["no fragment at all", EOA_HOLDER],
    ] as const) {
      const edited = await resign(signed, (vp) => {
        (vp.proof as Json).verificationMethod = vm;
      });
      await expect(verifyVP(edited, verifyOptions(EOA_HOLDER)), name).rejects.toThrow(
        /verificationMethod\/holder mismatch/
      );
    }
  });

  // The signer refuses a verificationMethod verifyVP would refuse, before it asks the key.
  it("refuses to sign with a verificationMethod that is not exactly the holder's", async () => {
    let asked = false;
    const recording = {
      getAddress: () => wallet.address,
      signTypedData: (...args: Parameters<Wallet["signTypedData"]>) => {
        asked = true;
        return wallet.signTypedData(...args);
      },
    };
    for (const vm of [
      "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa#blockchainAccountId",
      `${EOA_HOLDER}#key-1`,
    ]) {
      await expect(
        signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), recording, {
          ...signOptions(EOA_HOLDER),
          verificationMethod: vm,
        })
      ).rejects.toThrow(/verificationMethod/);
    }
    expect(asked).toBe(false);
  });

  it("is never taken by a declared envelope, though the verifier accepts every typed form", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    const pre = await resign(signed, (vp) => {
      vp["@context"] = [W3C_VC_V1_CONTEXT_URL, PRE_CONTEXT_URL, "https://w3id.org/security/suites/eip712sig-2021/v1"];
      vp.type = ["VerifiablePresentation", "PaymentRequestEnvelope"];
    });
    await expect(verifyVP(pre, preVerifyOptions(EOA_HOLDER))).rejects.toThrow(/unsupported proof\.type/);
    const fqe = await resign(signed, (vp) => {
      vp.type = ["VerifiablePresentation", "FulfillmentQuoteEnvelope"];
    });
    await expect(
      verifyVP(fqe, verifyOptions(EOA_HOLDER, { expectedDeclarationType: "FulfillmentQuoteEnvelope" }))
    ).rejects.toThrow(/unsupported proof\.type/);
  });

  // The typed form's @context is exactly the session presentation's. Each case carries a genuine
  // signature over the edited presentation. "suite context dropped" and "reordered" pass the envelope
  // type check every proof type runs, so only the session context check refuses them; the other two
  // are refused by both checks, as the Go verifier refuses them.
  it("refuses a session presentation whose @context is not the session context", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    await expect(verifyVP(await resign(signed, () => {}), verifyOptions(EOA_HOLDER))).resolves.toBeDefined();
    const fqe = "https://schemas.atum.network/declarations/FulfillmentQuoteEnvelope/v1/context.jsonld";
    const suite = "https://w3id.org/security/suites/eip712sig-2021/v1";
    const sessionContext = /session presentation @context .* is not \[/;
    for (const [name, ctx, want] of [
      ["suite context dropped", [W3C_VC_V1_CONTEXT_URL, fqe], sessionContext],
      ["reordered", [fqe, W3C_VC_V1_CONTEXT_URL, suite], sessionContext],
      ["unknown context appended", [W3C_VC_V1_CONTEXT_URL, fqe, suite, "https://unregistered.example/ctx.jsonld"], /./],
      ["suite context only", [suite], /./],
    ] as const) {
      const edited = await resign(signed, (vp) => {
        vp["@context"] = [...ctx];
      });
      await expect(verifyVP(edited, verifyOptions(EOA_HOLDER)), name).rejects.toThrow(want);
    }
  });

  // Every @context URL a typed presentation names, its credentials' included, must be one the
  // verifier's loader resolves, as canonicalization requires of the raw form. Credential proofs are not
  // checked here, so nothing else would load the credentials' contexts. Mirror of
  // TestSessionTyped_CredentialContextsMustResolve.
  it("refuses a credential @context URL the verifier does not resolve, as the raw form does", async () => {
    const unknown = "https://unregistered.example/ctx.jsonld";
    const typed = await typedSigned(EOA_HOLDER);
    const raw = (await rawSigned(EOA_HOLDER)) as unknown as Json;
    for (const [name, change] of [
      [
        "a credential @context URL",
        (vp: Json) => {
          const vc = (vp.verifiableCredential as Json[])[0];
          vc["@context"] = [...(vc["@context"] as string[]), unknown];
        },
      ],
      [
        "a credential proof @context URL",
        (vp: Json) => {
          ((vp.verifiableCredential as Json[])[0].proof as Json)["@context"] = unknown;
        },
      ],
    ] as const) {
      const resigned = await resign(typed, (vp) => change(vp));
      const typedErr = await verifyVP(resigned, verifyOptions(EOA_HOLDER)).catch((e: unknown) => e);
      expect(typedErr, `typed, ${name}`).toBeInstanceOf(UnknownContextError);
      const rawErr = await verifyVP(edit(raw, (vp) => change(vp)), verifyOptions(EOA_HOLDER)).catch((e: unknown) => e);
      expect(rawErr, `raw, ${name}`).toBeInstanceOf(UnknownContextError);
    }
    // The same URL, supplied by the caller, resolves.
    const added = await resign(typed, (vp) => {
      const vc = (vp.verifiableCredential as Json[])[0];
      vc["@context"] = [...(vc["@context"] as string[]), unknown];
    });
    await expect(
      verifyVP(added, verifyOptions(EOA_HOLDER, { extraCredentialContexts: { [unknown]: { "@context": { "@version": 1.1 } } } }))
    ).resolves.toBeDefined();
  });

  // The typed form is admitted as the raw form is: a presentation the canonicalization admission check
  // refuses is refused. The @id and blank-node cases carry a genuine signature over the edited
  // presentation. Nesting past the admission depth budget is past the profile's struct depth limit
  // too, so no signer produces it; it carries the original signature, and admission, which runs
  // before the proof is read, refuses it. Mirror of TestSessionTyped_AdmissionAppliesToTheTypedForm.
  it("runs the admission check on the typed form", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    // 40 levels, past the admission depth budget.
    let deep: Json = { leaf: "x" };
    for (let i = 0; i < 40; i++) {
      deep = { [`n${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}`]: deep };
    }
    for (const [name, edited] of [
      ["an @id member", await resign(signed, (vp) => void (vp["@id"] = "urn:uuid:1"))],
      ["nesting past the depth budget", edit(signed, (vp) => void (vp.note = deep))],
      ["a blank-node label", await resign(signed, (vp) => void (vp.note = "_:b0"))],
    ] as const) {
      const err = await verifyVP(edited, verifyOptions(EOA_HOLDER)).catch((e: unknown) => e);
      expect(err, name).toBeInstanceOf(AdmissionError);
    }
  });

  // The signer requires the holder, the verificationMethod, the challenge and the domain, and refuses
  // an empty one, by name, before it asks the key. Mirror of
  // TestSignSessionPresentationTyped_RequiresTheSessionOptions.
  it("requires the holder, the verificationMethod, the challenge and the domain", async () => {
    let asked = false;
    const recording = {
      getAddress: () => wallet.address,
      signTypedData: (...args: Parameters<Wallet["signTypedData"]>) => {
        asked = true;
        return wallet.signTypedData(...args);
      },
    };
    for (const field of ["holder", "verificationMethod", "challenge", "domain"] as const) {
      await expect(
        signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), recording, { ...signOptions(EOA_HOLDER), [field]: "" }),
        field
      ).rejects.toThrow(`SignVPOptions.${field} is required`);
    }
    expect(asked).toBe(false);
  });

  // The signer runs the admission check verifyVP runs: a credential the check refuses, though the
  // EIP-712 type generation types it, is refused before the key is asked. Mirror of
  // TestSignSessionPresentationTyped_RunsTheAdmissionCheck.
  it("runs the admission check before the key is asked", async () => {
    let asked = false;
    const recording = {
      getAddress: () => wallet.address,
      signTypedData: (...args: Parameters<Wallet["signTypedData"]>) => {
        asked = true;
        return wallet.signTypedData(...args);
      },
    };
    for (const [name, change] of [
      ["an @id member", (subject: Json) => (subject["@id"] = "urn:uuid:1")],
      ["a blank-node label", (subject: Json) => (subject.role = "_:b0")],
    ] as const) {
      const [vc] = credentials(EOA_HOLDER);
      const edited = JSON.parse(JSON.stringify(vc)) as Json;
      change(edited.credentialSubject as Json);
      const err = await signSessionPresentationWithTypedDataSigner(
        [edited as unknown as VerifiableCredential],
        recording,
        signOptions(EOA_HOLDER)
      ).catch((e: unknown) => e);
      expect(err, name).toBeInstanceOf(AdmissionError);
    }
    expect(asked).toBe(false);
  });

  // A session presentation's @context is fixed, so the signer refuses another envelope context before
  // it asks the key, and takes FulfillmentQuoteEnvelope's when it is named.
  it("refuses to sign with another envelope context", async () => {
    let asked = false;
    const recording = {
      getAddress: () => wallet.address,
      signTypedData: (...args: Parameters<Wallet["signTypedData"]>) => {
        asked = true;
        return wallet.signTypedData(...args);
      },
    };
    await expect(
      signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), recording, {
        ...signOptions(EOA_HOLDER),
        envelopeContextUrl: PRE_CONTEXT_URL,
      })
    ).rejects.toThrow(/envelope context/);
    expect(asked).toBe(false);
    await expect(
      signSessionPresentationWithTypedDataSigner(credentials(EOA_HOLDER), wallet, {
        ...signOptions(EOA_HOLDER),
        envelopeContextUrl: "https://schemas.atum.network/declarations/FulfillmentQuoteEnvelope/v1/context.jsonld",
      })
    ).resolves.toBeDefined();
  });

  // Every credential in a typed session presentation has the same shape, since an EIP-712 array holds
  // one struct type: a set mixing shapes is refused as untypable before the key is asked. Mirror of
  // TestSessionTyped_CredentialsOfOneShape.
  it("refuses credentials of two shapes before the key is asked", async () => {
    let asked = false;
    const recording = {
      getAddress: () => wallet.address,
      signTypedData: (...args: Parameters<Wallet["signTypedData"]>) => {
        asked = true;
        return wallet.signTypedData(...args);
      },
    };
    const [kta] = credentials(EOA_HOLDER);
    const other = JSON.parse(JSON.stringify(kta)) as Json;
    (other.credentialSubject as Json).verificationLevel = "basic";
    await expect(
      signSessionPresentationWithTypedDataSigner([kta, other as unknown as VerifiableCredential], recording, signOptions(EOA_HOLDER))
    ).rejects.toThrow(expect.objectContaining({ code: "untypable" }));
    expect(asked).toBe(false);
  });

  // The credential checks run on the typed form as on the raw form. Each case carries a genuine
  // signature over the edited presentation, so only the credential check can refuse it. Mirror of
  // TestSessionTyped_CredentialChecksApply; an untrusted issuer is the issuer trust test below.
  it("runs the credential checks on the typed form", async () => {
    const signed = await typedSigned(EOA_HOLDER);
    const credential = (vp: Json) => (vp.verifiableCredential as Json[])[0];
    for (const [name, change, want] of [
      ["an expired credential", (vp: Json) => (credential(vp).expirationDate = "2026-02-01T00:00:00Z"), /verifiableCredential\[0\] expired at/],
      [
        "a credential issued to another subject",
        (vp: Json) => ((credential(vp).credentialSubject as Json).id = "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa"),
        /credentialSubject\.id .* does not equal VP holder/,
      ],
    ] as const) {
      const edited = await resign(signed, (vp) => {
        change(vp);
      });
      await expect(verifyVP(edited, verifyOptions(EOA_HOLDER)), name).rejects.toThrow(want);
    }
  });

  // A FulfillmentQuoteEnvelope neither: it takes the raw or settler form, never the session form.
  // The raw FulfillmentQuoteEnvelope and the undeclared typed presentation verify, so the refusal of
  // the typed form on the envelope is the rule's: the typed form is taken only for an undeclared
  // presentation. The version 1 typed form carried on the envelope is refused too.
  it("is never taken by a FulfillmentQuoteEnvelope, though the verifier accepts it", async () => {
    const fqeVerify = verifyOptions(EOA_HOLDER, { expectedDeclarationType: "FulfillmentQuoteEnvelope" });
    const raw = await signVPWithSigner(
      credentials(EOA_HOLDER),
      { signDigest: (digest) => vZeroOne(new SigningKey(KEY).sign(digest)) },
      fqeSignOptions(EOA_HOLDER)
    );
    await expect(verifyVP(raw as unknown as Record<string, unknown>, fqeVerify)).resolves.toBeDefined();
    const typed = await typedSigned(EOA_HOLDER);
    await expect(verifyVP(typed, verifyOptions(EOA_HOLDER))).resolves.toBeDefined();
    const typedFqe = await resign(typed, (vp) => {
      vp.type = ["VerifiablePresentation", "FulfillmentQuoteEnvelope"];
    });
    await expect(verifyVP(typedFqe, fqeVerify)).rejects.toThrow(
      /unsupported proof\.type "EthereumEip712Signature2021": accepted only for a session presentation/
    );
    const version1 = await fqeSignedInVersion1Form(EOA_HOLDER);
    await expect(verifyVP(version1 as unknown as Record<string, unknown>, fqeVerify)).rejects.toThrow(
      /VP signer\/holder mismatch/
    );
  });

  // A secp256k1 key binds only an eip155 or a tron holder. A presentation it signs for a Solana
  // account is refused, in either form. The same presentations for its own account verify, so the
  // refusal is the namespace's.
  it("refuses a secp256k1 proof for a Solana holder, in the raw form and the session form", async () => {
    const SOLANA_HOLDER = "did:pkh:solana:devnet:4zvwRjXUKGfvwnParsHAS3HuSVzV5cA4McphgmoCtajS";
    for (const sign of [rawSigned, sessionSigned]) {
      const own = await sign(EOA_HOLDER);
      await expect(verifyVP(own as unknown as Record<string, unknown>, verifyOptions(EOA_HOLDER))).resolves.toBeDefined();
      const signed = await sign(SOLANA_HOLDER);
      await expect(verifyVP(signed as unknown as Record<string, unknown>, verifyOptions(SOLANA_HOLDER))).rejects.toThrow(
        /namespace "solana" is not supported for secp256k1 VP holder binding/
      );
    }
  });

  // A session presentation's credentials pass the same issuer trust as any other presentation's.
  it("refuses a session presentation whose credential's issuer is not trusted", async () => {
    const signed = (await sessionSigned(EOA_HOLDER)) as unknown as Record<string, unknown>;
    const trusting = (issuer: string): Partial<VerifyVPOptions> => ({
      isIssuerTrusted: (did) => ({ allowed: did === issuer, enforced: true }),
    });
    const res = await verifyVP(signed, verifyOptions(EOA_HOLDER, trusting("did:web:atumlabs.xyz")));
    expect(res.proofForm).toBe("session_typed");
    await expect(verifyVP(signed, verifyOptions(EOA_HOLDER, trusting("did:web:issuer.other.example")))).rejects.toThrow(
      /issuer "did:web:atumlabs.xyz" not in trust anchors/
    );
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
