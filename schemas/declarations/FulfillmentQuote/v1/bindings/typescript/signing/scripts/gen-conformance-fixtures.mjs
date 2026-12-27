#!/usr/bin/env node
// gen-conformance-fixtures generates the TS-signed halves of the cross-
// language conformance fixture set:
//
//   FQ side:
//     - secp256k1-ts-signed.json
//     - ed25519-ts-signed.json
//     - ed25519-ts-signed-text.json (textProof)
//
//   VP side:
//     - secp256k1-ts-vp.json
//     - ed25519-ts-vp.json
//     - ed25519-ts-vp-text.json, ed25519-ts-pre-vp-text.json (textProof)
//     - secp256k1-ts-vp-null-issuance-date.json  (negative: verifyVP must refuse)
//     - ed25519-ts-vp-null-issuance-date.json    (negative: verifyVP must refuse)
//     - {secp256k1,ed25519}-ts-vp-pass-through.json (a third-party VC a reserved set passes through)
//     - secp256k1-ts-vp-reserved-{iri,compact,compact-no-context,undefined,empty,nested-undefined}.json
//       (a reserved type in another spelling, a type nothing defines, no type,
//       or a nested type nothing defines: checked)
//     - secp256k1-ts-vp-reserved-{subject,issuer}-merge.json (a subject or
//       issuer object naming the credential's own id with the reserved type:
//       checked)
//     - secp256k1-ts-vp-partner-context.json (a partner credential under its own
//       context, which passes through when the verifier is given that context)
//     - secp256k1-ts-vp-partner-alias.json (a partner context term standing for
//       the reserved type's IRI: checked)
//     - secp256k1-ts-vp-partner-type-alias.json (a partner context aliasing @type,
//       with the reserved type's IRI in the aliased member: checked)
//
//   VC-proof side:
//     - secp256k1-ts-vc-proof.json
//     - ed25519-ts-vc-proof.json
//     - {secp256k1,ed25519}-ts-vc-proof-kta-v2-{quote-awarder,merchant}.json
//     - {secp256k1,ed25519}-ts-vc-proof-partner.json (a credential under a
//       partner's own context, signed with that context supplied)
//
//   Partner PaymentRequestEnvelope side:
//     - {secp256k1,ed25519}-ts-pre-vp-partner.json (a PaymentRequestEnvelope
//       carrying the pinned credential and a signed partner credential)
//
// The JWK sidecars (vc-issuer-{secp256k1,ed25519}.jwk.json) are
// single-source-of-truth and emitted only by the Go generator — both
// languages pin the same keys so re-emitting from the TS side would
// only invite drift.
//
// Pinned to the same key set + timestamp + document shape as the Go
// generator (cmd/gen-conformance-fixtures/main.go) so a verifier on
// either side can read either signer's output. The ed25519 halves
// (FQ + VP) MUST byte-match their Go counterparts — RFC 8032 is
// deterministic.
//
// Run via `npm run gen-conformance-fixtures --workspace=@atum-labs/ld-signing`
// or directly with `node scripts/gen-conformance-fixtures.mjs` from the
// package dir.

import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { Wallet } from "ethers";
import nacl from "tweetnacl";
import bs58 from "bs58";

// Import the built dist (so this script doesn't need a TS runner). The
// `prebuild` hook already runs copy-context.mjs; the parent `build`
// target ensures dist/ exists before this runs.
import {
  signQuote,
  signQuoteEd25519,
  signVP,
  signVPEd25519,
  signVPWithTypedDataSigner,
  signSessionPresentationWithTypedDataSigner,
  signVCProofSecp256k1,
  signVCProofEd25519,
} from "../dist/lib.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturesDir = resolve(__dirname, "../../../../conformance/fixtures");

// Hardhat account #0 — well-known test key, ONLY used here to pin a
// deterministic signing identity for the fixture. Not appropriate for
// any production purpose.
const HARDHAT_PRIVKEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

const PINNED_CREATED = "2026-04-01T00:00:00.000Z";

// VP-side pinned bindings. MUST exactly match the Go generator's
// constants (cmd/gen-conformance-fixtures/main.go) — drift here breaks
// the ed25519 byte-identity invariant.
const PINNED_VP_CHALLENGE = "req-fixture-1";
const PINNED_VP_DOMAIN = "did:web:settler.atum.network";
const PINNED_VC_ISSUER = "did:web:atumlabs.xyz";
const PINNED_VC_ISSUANCE_DATE = "2026-01-01T00:00:00Z";
const PINNED_VC_ID = "urn:uuid:5b5d7e0e-9d27-4f1f-a5db-3a52cfb24d2f";
const W3C_VC_V1_CONTEXT = "https://www.w3.org/2018/credentials/v1";
// known-to-atum/v1 context URL — binds the
// `KnownToAtumVerifiableCredential` type alias so jsonld.js emits the same
// canonical n-quad as Go's json-gold.
const KNOWN_TO_ATUM_V1_CONTEXT =
  "https://schemas.atum.xyz/credentials/known-to-atum/v1";
// known-to-atum/v2 context URL: v1's terms plus the quoteAwarder and
// merchant roles.
const KNOWN_TO_ATUM_V2_CONTEXT =
  "https://schemas.atum.xyz/credentials/known-to-atum/v2";
// The known-to-atum v2 fixtures carry an expirationDate, 60 days after
// issuance. MUST match the Go generator's pinnedVCExpirationDate.
const PINNED_VC_EXPIRATION_DATE = "2026-03-02T00:00:00Z";
// One credential per role v2 adds, signed under both cryptosuites. MUST
// match the Go generator's knownToAtumV2Fixtures.
const KNOWN_TO_ATUM_V2_FIXTURES = [
  { name: "kta-v2-quote-awarder", role: "quoteAwarder" },
  { name: "kta-v2-merchant", role: "merchant" },
];

// PaymentRequestEnvelope (PRE) bindings for the declarationType-set
// conformance fixtures. MUST match the Go generator's preContextURL /
// preEnvelopeType AND the canonical PRE binding consts
// (PaymentRequestEnvelope/v1/bindings/{go,typescript}/version) — drift here
// breaks the PRE ed25519 byte-identity invariant.
const PRE_CONTEXT_URL =
  "https://schemas.atum.network/declarations/PaymentRequestEnvelope/v1/context.jsonld";
const PRE_ENVELOPE_TYPE = "PaymentRequestEnvelope";
// The canonical PRE declaration context, loaded from the schema source and
// overlaid per-call (extraEnvelopeContexts) so the strict no-network loader
// resolves the PRE URL. Path: fixturesDir → declarations → PaymentRequestEnvelope.
const PRE_CONTEXT = JSON.parse(
  readFileSync(
    resolve(fixturesDir, "../../../../PaymentRequestEnvelope/v1/context.jsonld"),
    "utf-8",
  ),
);

async function main() {
  mkdirSync(fixturesDir, { recursive: true });
  await genSecp256k1();
  await genSecp256k1VP("secp256k1-ts-vp.json", PINNED_VC_ISSUANCE_DATE);
  await genSecp256k1PREVP();
  for (const text of [false, true]) {
    await genEd25519(text);
    await genEd25519VP(`ed25519-ts-vp${textSuffix(text)}.json`, PINNED_VC_ISSUANCE_DATE, { textProof: text });
    await genEd25519PREVP(text);
  }
  // Negative fixtures: the same envelopes with the credential's
  // issuanceDate set to JSON null. The holder signature verifies; the
  // verifiers on both sides must refuse the credential.
  await genSecp256k1VP("secp256k1-ts-vp-null-issuance-date.json", null);
  await genEd25519VP("ed25519-ts-vp-null-issuance-date.json", null);
  // Pass-through fixtures: the pinned Known-to-Atum credential plus a
  // third-party credential from an unlisted issuer that a verifier with a
  // reserved set must pass through unchecked.
  await genSecp256k1VP("secp256k1-ts-vp-pass-through.json", PINNED_VC_ISSUANCE_DATE, {
    extraVCs: () => [pinnedThirdPartyVC("EcdsaSecp256k1RecoverySignature2020")],
  });
  await genEd25519VP("ed25519-ts-vp-pass-through.json", PINNED_VC_ISSUANCE_DATE, {
    extraVCs: () => [pinnedThirdPartyVC("Ed25519Signature2020")],
  });
  for (const sp of RESERVED_SPELLINGS) {
    await genSecp256k1VP(`secp256k1-ts-vp-reserved-${sp.name}.json`, PINNED_VC_ISSUANCE_DATE, {
      extraVCs: (holder) => [spelledVC(sp.context, sp.types, holder, sp.extra)],
    });
  }
  for (const pf of PARTNER_FIXTURES) {
    await genSecp256k1VP(`secp256k1-ts-vp-${pf.name}.json`, PINNED_VC_ISSUANCE_DATE, partnerExtras(pf));
  }
  await genSecp256k1TypedPREVP();
  await genSecp256k1TypedSessionVP(undefined, "secp256k1-typed-ts-session-vp.json");
  await genSecp256k1TypedSessionVP(SESSION_CONTRACT_HOLDER, "secp256k1-typed-ts-session-vp-contract-holder.json");
  await genVCProofSecp256k1(buildPinnedVCBody(), "secp256k1-ts-vc-proof.json");
  await genVCProofEd25519(buildPinnedVCBody(), "ed25519-ts-vc-proof.json");
  for (const f of KNOWN_TO_ATUM_V2_FIXTURES) {
    await genKnownToAtumV2VCProofs(f);
  }
  for (const suite of ["EcdsaSecp256k1RecoverySignature2020", "Ed25519Signature2020"]) {
    await genPartnerFixtures(suite);
  }
  console.log(`wrote ${written} files to ${fixturesDir}`);
}

async function genSecp256k1() {
  const wallet = new Wallet(HARDHAT_PRIVKEY);
  const address = wallet.address.toLowerCase();

  const doc = {
    version: "1.0",
    source_amount: "1000000",
    award_deadline: "2030-01-01T00:00:00Z",
    source: { id: "eip155:1/erc20:0xaaa", account: "eip155:1:0x1" },
    destination: { id: "eip155:1/erc20:0xbbb", account: "eip155:1:0x2" },
    settler_address: address,
    payment_request_json: '{"request_id":"req-1"}',
  };

  const signed = await signQuote(doc, HARDHAT_PRIVKEY, {
    chainId: 1,
    created: PINNED_CREATED,
  });
  writeFixture("secp256k1-ts-signed.json", signed);
}

// textSuffix names the textProof variant of an ed25519 fixture.
function textSuffix(text) {
  return text ? "-text" : "";
}

// genEd25519 signs the raw signingInput, or its text form when text is set.
async function genEd25519(text) {
  // 32 zero bytes as the seed → deterministic keypair. Matches the Go
  // generator's `var seed [32]byte`.
  const seed = new Uint8Array(32);
  const keyPair = nacl.sign.keyPair.fromSeed(seed);
  const pub = keyPair.publicKey;
  const priv = keyPair.secretKey; // 64-byte expanded form, what tweetnacl uses
  const pubBase58 = bs58.encode(pub);

  const doc = {
    version: "1.0",
    source_amount: "1000000",
    award_deadline: "2030-01-01T00:00:00Z",
    source: {
      id: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/spl:4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
      account: `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${pubBase58}`,
    },
    destination: { id: "eip155:1/erc20:0xbbb", account: "eip155:1:0x2" },
    settler_address: pubBase58,
    payment_request_json: '{"request_id":"req-sol-1"}',
  };

  const signed = await signQuoteEd25519(doc, priv, {
    verificationMethod: `did:pkh:solana:devnet:${pubBase58}#blockchainAccountId`,
    created: PINNED_CREATED,
    textProof: text,
  });

  writeFixture(`ed25519-ts-signed${textSuffix(text)}.json`, signed);
}

// genSecp256k1VP and genEd25519VP sign an envelope carrying the pinned
// Known-to-Atum credential, whose issuanceDate is `issuanceDate` (null writes
// JSON null), followed by extraVCs(holder), canonicalized with extraContexts.
// genEd25519VP signs the text form when textProof is set.
// MUST mirror the Go generator's genSecp256k1VP / genEd25519VP and vpExtras.
async function genSecp256k1VP(fileName, issuanceDate, { extraVCs = () => [], extraContexts } = {}) {
  const wallet = new Wallet(HARDHAT_PRIVKEY);
  const holder = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;

  const vcs = [...pinnedVCsFor(holder, "EcdsaSecp256k1RecoverySignature2020", issuanceDate), ...extraVCs(holder)];
  const signed = await signVP(vcs, HARDHAT_PRIVKEY, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: PINNED_VP_CHALLENGE,
    domain: PINNED_VP_DOMAIN,
    created: PINNED_CREATED,
    ...(extraContexts ? { extraEnvelopeContexts: extraContexts } : {}),
  });
  writeFixture(fileName, signed);
}

async function genEd25519VP(fileName, issuanceDate, { extraVCs = () => [], extraContexts, textProof = false } = {}) {
  const seed = new Uint8Array(32);
  const keyPair = nacl.sign.keyPair.fromSeed(seed);
  const pub = keyPair.publicKey;
  const priv = keyPair.secretKey; // 64-byte expanded form (matches Go's ed25519.NewKeyFromSeed output)
  const pubBase58 = bs58.encode(pub);
  const holder = `did:pkh:solana:devnet:${pubBase58}`;

  const vcs = [...pinnedVCsFor(holder, "Ed25519Signature2020", issuanceDate), ...extraVCs(holder)];
  const signed = await signVPEd25519(vcs, priv, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: PINNED_VP_CHALLENGE,
    domain: PINNED_VP_DOMAIN,
    created: PINNED_CREATED,
    textProof,
    ...(extraContexts ? { extraEnvelopeContexts: extraContexts } : {}),
  });
  writeFixture(fileName, signed);
}

// genSecp256k1PREVP signs a PaymentRequestEnvelope (the originator-side
// holder VP) under EcdsaSecp256k1RecoverySignature2020. Same
// shape as genSecp256k1VP but threads the declarationType-set seam —
// declarationType=PaymentRequestEnvelope, envelopeContextUrl=PRE URL, and
// extraEnvelopeContexts overlaying the canonical PRE context onto the
// strict loader. The Go verifier reads this with ExpectedDeclarationType +
// ExtraEnvelopeContexts and MUST accept it.
async function genSecp256k1PREVP() {
  const wallet = new Wallet(HARDHAT_PRIVKEY);
  const holder = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;

  const signed = await signVP(pinnedVCsFor(holder, "EcdsaSecp256k1RecoverySignature2020", PINNED_VC_ISSUANCE_DATE), HARDHAT_PRIVKEY, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: PINNED_VP_CHALLENGE,
    domain: PINNED_VP_DOMAIN,
    created: PINNED_CREATED,
    declarationType: PRE_ENVELOPE_TYPE,
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
  });
  writeFixture("secp256k1-ts-pre-vp.json", signed);
}

// genSecp256k1TypedPREVP signs the same PaymentRequestEnvelope as genSecp256k1PREVP, in the typed
// form a payer's wallet produces, through ethers' Wallet.signTypedData (what eth_signTypedData_v4
// computes): an EIP-712 signature over PaymentRequestEnvelopeProof{proofHash, docHash}. The Go
// verifier MUST accept it where it accepts that form, and refuse it otherwise.
async function genSecp256k1TypedPREVP() {
  const wallet = new Wallet(HARDHAT_PRIVKEY);
  const holder = `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;

  const signed = await signVPWithTypedDataSigner(pinnedVCsFor(holder, "EcdsaSecp256k1RecoverySignature2020", PINNED_VC_ISSUANCE_DATE), wallet, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: PINNED_VP_CHALLENGE,
    domain: PINNED_VP_DOMAIN,
    created: PINNED_CREATED,
    declarationType: PRE_ENVELOPE_TYPE,
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
  });
  writeFixture("secp256k1-typed-ts-pre-vp.json", signed);
}

// SESSION_CONTRACT_HOLDER is the contract wallet the contract-holder session fixture names as its
// holder. No key derives to it: the conformance tests stand in for it with a verifier that accepts a
// signature by Hardhat #0, as an EIP-1271 wallet whose authorised key that is would.
const SESSION_CONTRACT_HOLDER = "did:pkh:eip155:1:0x000000000000000000000000000000000000c0de";

// genSecp256k1TypedSessionVP signs an undeclared session presentation in the typed form a key
// behind a typed-data policy signs, through ethers' Wallet.signTypedData: an EIP-712 signature by
// Hardhat #0 over AtumSessionPresentation{domain, challenge, holder, proofHash, docHash}. The holder
// is Hardhat #0's own account, or contractHolder when set. The Go verifier MUST accept it where it
// accepts that form (and, for the contract holder, where its contract verifier accepts Hardhat #0's
// signature), and refuse it otherwise.
async function genSecp256k1TypedSessionVP(contractHolder, fileName) {
  const wallet = new Wallet(HARDHAT_PRIVKEY);
  const holder = contractHolder ?? `did:pkh:eip155:1:${wallet.address.toLowerCase()}`;
  const signed = await signSessionPresentationWithTypedDataSigner(
    pinnedVCsFor(holder, "EcdsaSecp256k1RecoverySignature2020", PINNED_VC_ISSUANCE_DATE),
    wallet,
    {
      holder,
      verificationMethod: `${holder}#blockchainAccountId`,
      challenge: PINNED_VP_CHALLENGE,
      domain: PINNED_VP_DOMAIN,
      created: PINNED_CREATED,
    }
  );
  writeFixture(fileName, signed);
}

// genEd25519PREVP signs a PaymentRequestEnvelope under Ed25519Signature2020.
// RFC 8032 deterministic — the Go-generated counterpart MUST byte-match
// (pinned by TestConformance_Ed25519PREVPFixturesAreByteIdentical on both
// sides), which is the strongest proof the declarationType-set canonical
// form agrees across languages.
async function genEd25519PREVP(text) {
  const seed = new Uint8Array(32);
  const keyPair = nacl.sign.keyPair.fromSeed(seed);
  const pub = keyPair.publicKey;
  const priv = keyPair.secretKey; // 64-byte expanded form (matches Go's ed25519.NewKeyFromSeed output)
  const pubBase58 = bs58.encode(pub);
  const holder = `did:pkh:solana:devnet:${pubBase58}`;

  const signed = await signVPEd25519(pinnedVCsFor(holder, "Ed25519Signature2020", PINNED_VC_ISSUANCE_DATE), priv, {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: PINNED_VP_CHALLENGE,
    domain: PINNED_VP_DOMAIN,
    created: PINNED_CREATED,
    declarationType: PRE_ENVELOPE_TYPE,
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT },
    textProof: text,
  });
  writeFixture(`ed25519-ts-pre-vp${textSuffix(text)}.json`, signed);
}

// genVCProofSecp256k1 signs vcBody under
// EcdsaSecp256k1RecoverySignature2020 with the pinned Hardhat key and
// writes it to fixturesDir/fileName. Cross-language fixture: the Go
// verifier reads the file and verifies it via VerifyVCProof + a mock
// resolver returning the JWK from vc-issuer-secp256k1.jwk.json (single
// source of truth, emitted by the Go generator).
//
// Cross-language byte equality is NOT asserted for the secp256k1
// fixtures. The signature is deterministic today: ethers'
// SigningKey.sign and go-ethereum's crypto.Sign both derive the nonce
// per RFC 6979, so each file regenerates byte-identically and matches
// its Go counterpart. ECDSA promises no such equality across
// implementations, though, so each language generates its own and the
// other side verifies it and checks the recovered signer (see
// conformance/README.md, "Determinism invariants").
async function genVCProofSecp256k1(vcBody, fileName) {
  const signed = await signVCProofSecp256k1(vcBody, HARDHAT_PRIVKEY, {
    verificationMethod: `${PINNED_VC_ISSUER}#key-1`,
    proofPurpose: "assertionMethod",
    created: PINNED_VC_ISSUANCE_DATE,
  });
  writeFixture(fileName, signed);
}

// genVCProofEd25519 signs vcBody under Ed25519Signature2020 with the
// RFC 8032 zero-seed key and writes it to fixturesDir/fileName. Ed25519
// IS deterministic — the Go counterpart's proof.proofValue MUST
// byte-match.
async function genVCProofEd25519(vcBody, fileName) {
  const seed = new Uint8Array(32);
  const keyPair = nacl.sign.keyPair.fromSeed(seed);
  const priv = keyPair.secretKey;

  const signed = await signVCProofEd25519(vcBody, priv, {
    verificationMethod: `${PINNED_VC_ISSUER}#key-1`,
    proofPurpose: "assertionMethod",
    created: PINNED_VC_ISSUANCE_DATE,
  });
  writeFixture(fileName, signed);
}

// genKnownToAtumV2VCProofs mints the two signed credentials for one
// known-to-atum v2 role, one per cryptosuite, through the v1 VC-proof
// generators, so they share the pinned keys, issuer and dates. The Go
// verifier reads them; the ed25519 one MUST byte-match its Go counterpart.
async function genKnownToAtumV2VCProofs({ name, role }) {
  await genVCProofSecp256k1(
    buildKnownToAtumV2VCBody(name, role),
    `secp256k1-ts-vc-proof-${name}.json`,
  );
  await genVCProofEd25519(
    buildKnownToAtumV2VCBody(name, role),
    `ed25519-ts-vc-proof-${name}.json`,
  );
}

// buildKnownToAtumV2VCBody is the unsigned credential for a known-to-atum
// v2 role: the shape the issuer emits, with an expirationDate as every
// credential carries. MUST mirror the Go generator's
// buildKnownToAtumV2VCBody.
function buildKnownToAtumV2VCBody(name, role) {
  return {
    "@context": [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V2_CONTEXT],
    id: `urn:uuid:vc-${name}-conformance`,
    type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
    issuer: PINNED_VC_ISSUER,
    issuanceDate: PINNED_VC_ISSUANCE_DATE,
    expirationDate: PINNED_VC_EXPIRATION_DATE,
    credentialSubject: {
      id: "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
      role,
    },
  };
}

// buildPinnedVCBody returns the unsigned VC the two VC-proof generators
// share. MUST exactly mirror the Go generator's buildPinnedVCBody —
// drift here breaks the ed25519 byte-identity invariant on the VC-proof
// halves. Includes the known-to-atum context URL so the
// `KnownToAtumVerifiableCredential` type alias binds to a stable IRI on both
// json-gold and jsonld.js.
function buildPinnedVCBody() {
  return {
    "@context": [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    id: "urn:uuid:vc-1737-conformance",
    type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
    issuer: PINNED_VC_ISSUER,
    issuanceDate: PINNED_VC_ISSUANCE_DATE,
    credentialSubject: {
      id: "did:pkh:eip155:1:0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
      role: "settler",
    },
  };
}

// pinnedVCsFor returns the canonical single-VC slice every VP fixture
// embeds. MUST exactly mirror the Go generator's pinnedVCsFor — drift
// here breaks the ed25519 byte-identity invariant on the VP halves.
// Includes the known-to-atum context URL + the
// `KnownToAtumVerifiableCredential` type alias (the alias binds to a stable IRI
// on both libraries, so json-gold + jsonld.js emit the same canonical
// n-quad). Earlier this was single-type to dodge the
// cross-language divergence; that workaround is now removed.
//
// issuanceDate is the VC's issuanceDate member: PINNED_VC_ISSUANCE_DATE for
// the fixtures that verify, null for the negative fixtures. MUST match the Go
// generator's pinnedVCsFor. The stub proof's created stays
// PINNED_VC_ISSUANCE_DATE either way.
function pinnedVCsFor(holder, cryptosuite, issuanceDate) {
  return [
    {
      "@context": [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
      id: PINNED_VC_ID,
      type: ["VerifiableCredential", "KnownToAtumVerifiableCredential"],
      issuer: PINNED_VC_ISSUER,
      issuanceDate,
      credentialSubject: {
        id: holder,
        role: "settler",
      },
      proof: {
        type: cryptosuite,
        created: PINNED_VC_ISSUANCE_DATE,
        verificationMethod: `${PINNED_VC_ISSUER}#key-1`,
        proofPurpose: "assertionMethod",
      },
    },
  ];
}

// pinnedThirdPartyVC is the third-party credential in the pass-through
// fixtures. Its issuer is on no trust list and resolves nowhere, it expired
// before the conformance clock, and its subject is another account, so it
// fails every per-VC check; its type is an absolute IRI so both JSON-LD
// libraries expand it the same way. A verifier whose reserved set excludes
// that type must pass it through unchecked. MUST exactly mirror the Go
// generator's pinnedThirdPartyVC.
function pinnedThirdPartyVC(cryptosuite) {
  return {
    "@context": [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    id: "urn:uuid:8d3f6a2c-1b4e-4f7a-9c2d-5e6f7a8b9c0d",
    type: ["VerifiableCredential", "https://example.org/credentials#PartnerAttestationCredential"],
    issuer: "did:web:unlisted-issuer.example",
    issuanceDate: "2026-01-02T00:00:00Z",
    expirationDate: "2026-02-01T00:00:00Z",
    credentialSubject: {
      id: "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa",
      role: "partner",
    },
    proof: {
      type: cryptosuite,
      created: "2026-01-02T00:00:00Z",
      verificationMethod: "did:web:unlisted-issuer.example#key-1",
      proofPurpose: "assertionMethod",
    },
  };
}

// RESERVED_SPELLINGS are the reserved-type spelling fixtures: the pinned
// Known-to-Atum credential followed by a credential from an issuer on no
// trust list whose type is the reserved type in another JSON-LD spelling, a
// short name no context defines, no type at all, or whose nested status entry
// has a type no context defines; or whose subject or issuer object names the
// credential's own id with the reserved type. Its dates are valid and, but for
// the subject-merge fixture, its subject is the holder. It must be checked
// rather than passed through. extra holds members set on the credential,
// replacing any the base shape has. MUST exactly mirror the Go generator's
// reservedSpellings.
const RESERVED_SPELLINGS = [
  {
    name: "iri",
    context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    types: ["VerifiableCredential", "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential"],
  },
  {
    name: "compact",
    context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    types: ["VerifiableCredential", "kta:KnownToAtumVerifiableCredential"],
  },
  {
    name: "compact-no-context",
    context: [W3C_VC_V1_CONTEXT],
    types: ["VerifiableCredential", "kta:KnownToAtumVerifiableCredential"],
  },
  {
    name: "undefined",
    context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    types: ["VerifiableCredential", "PartnerAttestationCredential"],
  },
  { name: "empty", context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT], types: [] },
  // Every type the credential declares resolves; its status entry's type is a
  // short name no context defines.
  {
    name: "nested-undefined",
    context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    types: ["VerifiableCredential", "https://example.org/credentials#PartnerAttestationCredential"],
    extra: { credentialStatus: { id: "https://example.org/status/1#0", type: "StatusList2021Entry" } },
  },
  // Every type the credential declares resolves and none is reserved; a
  // nested node naming the credential's own id carries the Known-to-Atum type,
  // which JSON-LD merges into the credential.
  {
    name: "subject-merge",
    context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    types: ["VerifiableCredential", "https://example.org/credentials#PartnerAttestationCredential"],
    extra: { credentialSubject: { id: "urn:uuid:3c6b9e1a-7d2f-4b8e-9a1c-2e4f6a8b0c1d", type: "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential" } },
  },
  {
    name: "issuer-merge",
    context: [W3C_VC_V1_CONTEXT, KNOWN_TO_ATUM_V1_CONTEXT],
    types: ["VerifiableCredential", "https://example.org/credentials#PartnerAttestationCredential"],
    extra: { issuer: { id: "urn:uuid:3c6b9e1a-7d2f-4b8e-9a1c-2e4f6a8b0c1d", type: "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential" } },
  },
];
const PINNED_SPELLED_VC_ID = "urn:uuid:3c6b9e1a-7d2f-4b8e-9a1c-2e4f6a8b0c1d";
const PINNED_SPELLED_VC_ISSUER = "did:web:impersonator.example";

// spelledVC is the spelled credential of a reserved-spelling fixture, with
// the extra members set last. MUST mirror the Go generator's spelledVCs.
function spelledVC(context, types, holder, extra = {}) {
  return {
    "@context": context,
    id: PINNED_SPELLED_VC_ID,
    type: types,
    issuer: PINNED_SPELLED_VC_ISSUER,
    issuanceDate: PINNED_VC_ISSUANCE_DATE,
    credentialSubject: { id: holder, role: "settler" },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: PINNED_VC_ISSUANCE_DATE,
      verificationMethod: `${PINNED_SPELLED_VC_ISSUER}#key-1`,
      proofPurpose: "assertionMethod",
    },
    ...extra,
  };
}

// The partner-context fixtures carry a credential under a partner's own
// JSON-LD context, which a verifier reads only when the caller supplies it
// (verifyVP's extraCredentialContexts). The context documents are the two
// *-context.jsonld files beside the fixtures, read by both generators and
// both conformance suites. MUST exactly mirror the Go generator.
const PARTNER_CONTEXT_URL = "https://partner.example/credentials/v1";
const PARTNER_CONTEXT_FILE = "partner-credentials-v1-context.jsonld";
const PARTNER_MEMBERSHIP_CONTEXT_URL = "https://partner.example/membership/v1";
const PARTNER_MEMBERSHIP_CONTEXT_FILE = "partner-membership-v1-context.jsonld";
const PARTNER_TYPE_ALIAS_CONTEXT_URL = "https://partner.example/type-alias/v1";
const PARTNER_TYPE_ALIAS_CONTEXT_FILE = "partner-type-alias-v1-context.jsonld";

// A partner credential under its own context, from an issuer on no trust
// list, expired before the conformance clock and about another account: a
// verifier with that context supplied passes it through.
function partnerAttestationVC() {
  return {
    "@context": [W3C_VC_V1_CONTEXT, PARTNER_CONTEXT_URL],
    id: "urn:uuid:7f1e2d3c-4b5a-4c6d-8e9f-0a1b2c3d4e5f",
    type: ["VerifiableCredential", "PartnerAttestationCredential"],
    issuer: "did:web:unlisted-issuer.example",
    issuanceDate: "2026-01-02T00:00:00Z",
    expirationDate: "2026-02-01T00:00:00Z",
    credentialSubject: {
      id: "did:pkh:eip155:1:0x00000000000000000000000000000000000000aa",
      riskScore: "low",
    },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: "2026-01-02T00:00:00Z",
      verificationMethod: "did:web:unlisted-issuer.example#key-1",
      proofPurpose: "assertionMethod",
    },
  };
}

// Typed with the partner membership context's term for the reserved type's
// IRI, from an issuer on no trust list, about the holder and valid by date:
// only the issuer check can refuse it.
function partnerMembershipVC(holder) {
  return {
    "@context": [W3C_VC_V1_CONTEXT, PARTNER_MEMBERSHIP_CONTEXT_URL],
    id: "urn:uuid:2b4d6f8a-1c3e-4a5b-9d7f-6e8c0a2b4d6f",
    type: ["VerifiableCredential", "PartnerMembershipCredential"],
    issuer: PINNED_SPELLED_VC_ISSUER,
    issuanceDate: PINNED_VC_ISSUANCE_DATE,
    credentialSubject: { id: holder },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: PINNED_VC_ISSUANCE_DATE,
      verificationMethod: `${PINNED_SPELLED_VC_ISSUER}#key-1`,
      proofPurpose: "assertionMethod",
    },
  };
}

// Declares only VerifiableCredential in `type`, and the Known-to-Atum type's
// IRI in a member the partner type-alias context maps to @type. From an issuer
// on no trust list, about the holder and valid by date: only the issuer check
// can refuse it.
function partnerTypeAliasVC(holder) {
  return {
    "@context": [W3C_VC_V1_CONTEXT, PARTNER_TYPE_ALIAS_CONTEXT_URL],
    id: "urn:uuid:4e6a8c0b-2d4f-4b6a-8c0e-1f3a5c7e9b2d",
    type: ["VerifiableCredential"],
    vctype: "https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential",
    issuer: PINNED_SPELLED_VC_ISSUER,
    issuanceDate: PINNED_VC_ISSUANCE_DATE,
    credentialSubject: { id: holder },
    proof: {
      type: "EcdsaSecp256k1RecoverySignature2020",
      created: PINNED_VC_ISSUANCE_DATE,
      verificationMethod: `${PINNED_SPELLED_VC_ISSUER}#key-1`,
      proofPurpose: "assertionMethod",
    },
  };
}

// PARTNER_FIXTURES are the partner-context fixtures, each written as
// secp256k1-ts-vp-<name>.json. MUST exactly mirror the Go generator's
// partnerFixtures.
const PARTNER_FIXTURES = [
  { name: "partner-context", contextUrl: PARTNER_CONTEXT_URL, contextFile: PARTNER_CONTEXT_FILE, build: partnerAttestationVC },
  {
    name: "partner-alias",
    contextUrl: PARTNER_MEMBERSHIP_CONTEXT_URL,
    contextFile: PARTNER_MEMBERSHIP_CONTEXT_FILE,
    build: partnerMembershipVC,
  },
  {
    name: "partner-type-alias",
    contextUrl: PARTNER_TYPE_ALIAS_CONTEXT_URL,
    contextFile: PARTNER_TYPE_ALIAS_CONTEXT_FILE,
    build: partnerTypeAliasVC,
  },
];

// partnerExtras adds the fixture's credential to the envelope, canonicalized
// with the partner context read from its contextFile. MUST mirror the Go
// generator's partnerExtras.
function partnerExtras({ contextUrl, contextFile, build }) {
  const partnerCtx = JSON.parse(readFileSync(resolve(fixturesDir, contextFile), "utf-8"));
  return { extraVCs: (holder) => [build(holder)], extraContexts: { [contextUrl]: partnerCtx } };
}

// The partner fixtures: a credential under a partner's own context, signed by
// the pinned issuer key with that context supplied, alone and inside a
// PaymentRequestEnvelope. Its subject is the holder and it is valid at the
// conformance clock, so a verifier with no reserved set checks it and accepts
// it. riskScore is a term the partner context defines, so the signatures
// cover it. MUST exactly mirror the Go generator's genPartnerFixtures.
const PINNED_PARTNER_VC_ID = "urn:uuid:vc-partner-conformance";
const PINNED_PARTNER_VC_EXPIRATION_DATE = "2027-01-01T00:00:00Z";

function buildPartnerVCBody(subject) {
  return {
    "@context": [W3C_VC_V1_CONTEXT, PARTNER_CONTEXT_URL],
    id: PINNED_PARTNER_VC_ID,
    type: ["VerifiableCredential", "PartnerAttestationCredential"],
    issuer: PINNED_VC_ISSUER,
    issuanceDate: PINNED_VC_ISSUANCE_DATE,
    expirationDate: PINNED_PARTNER_VC_EXPIRATION_DATE,
    credentialSubject: { id: subject, riskScore: "low" },
  };
}

// genPartnerFixtures writes <suite>-ts-vc-proof-partner.json, the credential
// about the secp256k1 holder, and <suite>-ts-pre-vp-partner.json, the suite's
// holder presenting a credential about itself.
async function genPartnerFixtures(suite) {
  const partnerCtx = JSON.parse(readFileSync(resolve(fixturesDir, PARTNER_CONTEXT_FILE), "utf-8"));
  const contexts = { [PARTNER_CONTEXT_URL]: partnerCtx };
  const secpHolder = `did:pkh:eip155:1:${new Wallet(HARDHAT_PRIVKEY).address.toLowerCase()}`;
  const edKeyPair = nacl.sign.keyPair.fromSeed(new Uint8Array(32));
  const edHolder = `did:pkh:solana:devnet:${bs58.encode(edKeyPair.publicKey)}`;
  const secp = suite === "EcdsaSecp256k1RecoverySignature2020";
  const opts = {
    verificationMethod: `${PINNED_VC_ISSUER}#key-1`,
    proofPurpose: "assertionMethod",
    created: PINNED_VC_ISSUANCE_DATE,
    extraCredentialContexts: contexts,
  };
  const signVC = (subject) =>
    secp
      ? signVCProofSecp256k1(buildPartnerVCBody(subject), HARDHAT_PRIVKEY, opts)
      : signVCProofEd25519(buildPartnerVCBody(subject), edKeyPair.secretKey, opts);
  const prefix = secp ? "secp256k1" : "ed25519";
  const holder = secp ? secpHolder : edHolder;

  writeFixture(`${prefix}-ts-vc-proof-partner.json`, await signVC(secpHolder));

  const vcs = [...pinnedVCsFor(holder, suite, PINNED_VC_ISSUANCE_DATE), await signVC(holder)];
  const vpOpts = {
    holder,
    verificationMethod: `${holder}#blockchainAccountId`,
    challenge: PINNED_VP_CHALLENGE,
    domain: PINNED_VP_DOMAIN,
    created: PINNED_CREATED,
    declarationType: PRE_ENVELOPE_TYPE,
    envelopeContextUrl: PRE_CONTEXT_URL,
    extraEnvelopeContexts: { [PRE_CONTEXT_URL]: PRE_CONTEXT, [PARTNER_CONTEXT_URL]: partnerCtx },
  };
  const signed = secp
    ? await signVP(vcs, HARDHAT_PRIVKEY, vpOpts)
    : await signVPEd25519(vcs, edKeyPair.secretKey, vpOpts);
  writeFixture(`${prefix}-ts-pre-vp-partner.json`, signed);
}

// written counts the files the run writes. Every write goes through
// writeFixture, so the summary line counts what the run actually wrote.
let written = 0;

function writeFixture(fileName, value) {
  writeFileSync(resolve(fixturesDir, fileName), JSON.stringify(sortKeysRecursively(value)) + "\n");
  written++;
}

// sortKeysRecursively normalizes the JSON object so the on-disk output
// has deterministic key order. Go's json.Marshal sorts map keys
// alphabetically; JS object iteration preserves insertion order. Forcing
// alphabetical sort here makes the TS-signed fixture diff-friendly
// against the Go-signed one (for the ed25519 case where the signed
// bytes ARE supposed to match).
function sortKeysRecursively(value) {
  if (Array.isArray(value)) return value.map(sortKeysRecursively);
  if (value && typeof value === "object") {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = sortKeysRecursively(value[key]);
    }
    return sorted;
  }
  return value;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
