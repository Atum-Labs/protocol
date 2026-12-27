# FulfillmentQuote/v1 cross-language conformance

This directory pins the Go ↔ TypeScript interoperability contract for
the FulfillmentQuote LD signing/verification libraries:

- `signing/go` (signer + verifier, Go)
- `signing/typescript` (signer + verifier, TS)

The contract is: **a quote (or VP envelope) signed in one language MUST
verify in the other**, byte-for-byte, under both supported cryptosuites
(`EcdsaSecp256k1RecoverySignature2020` and `Ed25519Signature2020`).

`fixtures/` holds committed JSON files — one signed payload per
(cryptosuite × signing language × declaration), plus the VC-proof
fixtures and JWK sidecars — generated against a fixed key set and a fixed
`created` timestamp so the cross-verification test is deterministic and
bisectable.

## FulfillmentQuote fixtures

| File | Cryptosuite | Signed by |
|---|---|---|
| `secp256k1-go-signed.json` | `EcdsaSecp256k1RecoverySignature2020` | Go (`Sign`) |
| `secp256k1-ts-signed.json` | `EcdsaSecp256k1RecoverySignature2020` | TS (`signQuote`) |
| `ed25519-go-signed.json` | `Ed25519Signature2020` | Go (`SignEd25519`) |
| `ed25519-ts-signed.json` | `Ed25519Signature2020` | TS (`signQuoteEd25519`) |

## FulfillmentQuoteEnvelope fixtures

| File | Cryptosuite | Signed by |
|---|---|---|
| `secp256k1-go-vp.json` | `EcdsaSecp256k1RecoverySignature2020` | Go (`SignVP`) |
| `secp256k1-ts-vp.json` | `EcdsaSecp256k1RecoverySignature2020` | TS (`signVP`) |
| `ed25519-go-vp.json` | `Ed25519Signature2020` | Go (`SignVPEd25519`) |
| `ed25519-ts-vp.json` | `Ed25519Signature2020` | TS (`signVPEd25519`) |

## Refused FulfillmentQuoteEnvelope fixtures

The envelopes above with the embedded credential's `issuanceDate` set to JSON
`null`. The holder signature verifies, and both verifiers must refuse the
credential: Go with `ErrVPVCMissingIssuanceDate`, TypeScript with its
missing-or-non-string `issuanceDate` error. JSON-LD drops a null member, so the
canonical form, and with it the signature, is the same as for a credential with
no `issuanceDate` at all; the verifiers refuse on the wire value. Each suite
also asserts the member is present and null, so a generator that dropped it
fails rather than testing an absent `issuanceDate` instead. The ed25519 pair is
byte-identical like the others.

| File | Cryptosuite | Signed by |
|---|---|---|
| `secp256k1-go-vp-null-issuance-date.json` | `EcdsaSecp256k1RecoverySignature2020` | Go (`SignVP`) |
| `secp256k1-ts-vp-null-issuance-date.json` | `EcdsaSecp256k1RecoverySignature2020` | TS (`signVP`) |
| `ed25519-go-vp-null-issuance-date.json` | `Ed25519Signature2020` | Go (`SignVPEd25519`) |
| `ed25519-ts-vp-null-issuance-date.json` | `Ed25519Signature2020` | TS (`signVPEd25519`) |

## Pass-through FulfillmentQuoteEnvelope fixtures

The envelopes above with a second, third-party credential after the pinned one.
Its issuer is on no trust list and resolves nowhere, it expired before the
conformance clock, and its subject is another account, so it fails every per-VC
check; its type is an absolute IRI, so both JSON-LD libraries expand it the same
way. With the pinned credential's type required (and so reserved) and issuer
trust strict on the pinned issuer, both verifiers accept every fixture and return
the third-party credential, unchecked, in their pass-through claims. With no
reserved set both refuse it: every credential walks every check. The ed25519 pair
is byte-identical like the others.

| File | Cryptosuite | Signed by |
|---|---|---|
| `secp256k1-go-vp-pass-through.json` | `EcdsaSecp256k1RecoverySignature2020` | Go (`SignVP`) |
| `secp256k1-ts-vp-pass-through.json` | `EcdsaSecp256k1RecoverySignature2020` | TS (`signVP`) |
| `ed25519-go-vp-pass-through.json` | `Ed25519Signature2020` | Go (`SignVPEd25519`) |
| `ed25519-ts-vp-pass-through.json` | `Ed25519Signature2020` | TS (`signVPEd25519`) |

## Reserved-spelling FulfillmentQuoteEnvelope fixtures

The pinned credential followed by a credential from an issuer on no trust list
(`did:web:impersonator.example`), about the holder and valid by date, whose type
is the reserved type in another JSON-LD spelling, a short name no context
defines, or nothing at all, or whose status entry has a type no context defines.
A verifier must check it, not pass it through: with Known-to-Atum required and
issuer trust strict on the pinned issuer both verifiers refuse it on its issuer,
and trusting that issuer too makes it verify with both credentials checked. The
two merge fixtures declare only unreserved types, and give a subject or an
issuer object the credential's own id and the Known-to-Atum type; JSON-LD merges
nodes that share an @id, so the credential has that type. Both verifiers check
it and refuse it at `verifiableCredential[1]`, on its subject (the credential's
id, not the holder) or its issuer (the credential's id, on no trust list). A
type no context defines, on the credential or nested in it, canonicalizes
differently in json-gold and jsonld.js, so the other language's `undefined` and
`nested-undefined` fixtures are refused on their holder signature instead; they
are refused either way.

| File | The second credential's type | Signed by |
|---|---|---|
| `secp256k1-{go,ts}-vp-reserved-iri.json` | the full IRI, `https://schemas.atum.xyz/credentials/known-to-atum/v1#KnownToAtumVerifiableCredential` | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-compact.json` | `kta:KnownToAtumVerifiableCredential`, with the known-to-atum context | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-compact-no-context.json` | `kta:KnownToAtumVerifiableCredential`, without it | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-undefined.json` | `PartnerAttestationCredential`, which no loaded context defines | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-empty.json` | none: `type` is an empty array | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-nested-undefined.json` | an absolute IRI, with a `credentialStatus` entry typed `StatusList2021Entry`, which no loaded context defines | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-subject-merge.json` | an absolute IRI, with a `credentialSubject` whose `id` is the credential's own and whose type is the Known-to-Atum type's IRI | Go, TS |
| `secp256k1-{go,ts}-vp-reserved-issuer-merge.json` | an absolute IRI, with an `issuer` object whose `id` is the credential's own and whose type is the Known-to-Atum type's IRI | Go, TS |

## Partner-context FulfillmentQuoteEnvelope fixtures

The pinned credential followed by a credential under a partner's own JSON-LD
context, which a verifier reads only when its caller supplies that context
(`ExtraCredentialContexts` in Go, `extraCredentialContexts` in TypeScript). The
context documents are `partner-credentials-v1-context.jsonld`
(`https://partner.example/credentials/v1`),
`partner-membership-v1-context.jsonld` (`https://partner.example/membership/v1`)
and `partner-type-alias-v1-context.jsonld`
(`https://partner.example/type-alias/v1`, which maps the term `vctype` to
`@type`), read by both generators and both conformance suites.

| File | The second credential | Both verifiers |
|---|---|---|
| `secp256k1-{go,ts}-vp-partner-context.json` | a `PartnerAttestationCredential` from an unlisted issuer, expired, about another account | pass it through, byte-identical, with the context supplied; refuse the presentation without it |
| `secp256k1-{go,ts}-vp-partner-alias.json` | a `PartnerMembershipCredential`, a partner term for the Known-to-Atum type's IRI, from an unlisted issuer about the holder | refuse its context before verifying: the term maps under Atum's schemas host |
| `secp256k1-{go,ts}-vp-partner-type-alias.json` | a credential whose `type` declares only `VerifiableCredential` and whose `vctype` holds the Known-to-Atum type's IRI, from an unlisted issuer about the holder | refuse it on its issuer: JSON-LD gives it the Known-to-Atum type, so it is reserved |

## Partner credential fixtures

A credential under a partner's own context
(`https://partner.example/credentials/v1`, read from
`partner-credentials-v1-context.jsonld`), signed by the pinned issuer keys
with that context supplied (`SignVCProof{Secp256k1,Ed25519}WithOptions` in Go,
`signVCProof{Secp256k1,Ed25519}` with `extraCredentialContexts` in
TypeScript). Its subject is the holder, it is valid at the conformance clock,
and its `riskScore` is a term the partner context defines, so the signature
covers it. Each language verifies the other's with `VerifyVCProof` /
`verifyVCProof` and the context supplied, refuses it without the context, and
refuses it on its signature once `riskScore` changes. The ed25519 pairs are
byte-identical; the secp256k1 pairs are pinned by cross-language verification
(see "Determinism invariants").

| File | What it is | Signed by |
|---|---|---|
| `{secp256k1,ed25519}-{go,ts}-vc-proof-partner.json` | the partner credential alone | Go, TS |
| `{secp256k1,ed25519}-{go,ts}-pre-vp-partner.json` | a PaymentRequestEnvelope carrying the pinned credential and the partner credential, signed with the PRE and partner contexts supplied | Go, TS |

The envelopes verify with the PaymentRequestEnvelope settings, the partner
context in `ExtraCredentialContexts` / `extraCredentialContexts` and no
reserved set, so both credentials are checked; they are refused without the
partner context and for any other challenge.

## Supplied credential contexts

`credential-context-refusals.json` lists context URLs and whether
`VerifyVCProof` / `verifyVCProof` and the VC signers refuse them when a caller
supplies them as a credential context.
`CheckCredentialContexts` (Go) and `checkCredentialContexts` (TypeScript) must
both give every row its verdict. A supplied context URL is accepted only when:

- it is printable ASCII, starts with `https://`, names a host, and has no user
  part, fragment, backslash or percent-encoded host;
- its host is not `schemas.atum.xyz`, `schemas.atum.network` or a subdomain of
  either, in any letter case, with or without a trailing dot or a port;
- it is not a context the verifier already bundles.

Its document must be the parsed context, an object with an `@context` member.

`credential-context-document-refusals.json` lists context documents, each as
JSON text, and whether the same checks refuse them. A document is accepted only
when its `@context` (an object, a URL or a list of them, scoped contexts
included) sets no keyword but `@version`, `@protected`, `@language` and
`@direction` (`@propagate` is refused, `true` or `false`), and every term:

- has a name that is not empty and has no colon;
- maps to an IRI, written in full or as a compact IRI whose prefix is a prefix
  term of the same context object (one mapped to an IRI ending in `:`, `/`, `?`,
  `#`, `[`, `]` or `@`, or defined with `"@prefix": true`), that is outside the W3C credentials, security and RDF
  namespaces (in any letter case) and outside Atum's schemas hosts, or aliases
  `@id` or `@type`;
- as an expanded definition, has `@id` or `@reverse` and sets nothing but
  `@id`, `@reverse`, `@type` (an IRI or `@id`), `@container` (`@set`, `@list`
  or `@language`), a scoped `@context`, `@protected` and `@prefix` (booleans),
  `@language` and `@direction`.

So a supplied context adds a partner's terms and never renames a W3C or Atum
term.

`credential-member-refusals.json` lists changes to the credential in
`secp256k1-ts-vc-proof-partner.json` and the reason `CheckCredentialMembersSigned` /
`checkCredentialMembersSigned` refuse the result, checked under
`partner-credentials-v1-context.jsonld`. A credential whose `@context` names a
supplied context is refused when canonicalization would drop one of its members,
so that no signature covers it: a null or an empty list (reported first), a
member no context defines or named like a keyword, or an id or type that is not
an absolute IRI. Its `proof` member is not read, and a credential that names no
supplied context is not checked. The payment gateway client's `verifyEnvelope` and
`verifyVCProof` run it on every credential they accept.

## Presentation shapes

`envelope-decode-refusals.json` lists changes to
`secp256k1-ts-pre-vp-partner.json`, whether `VerifyVP` / `verifyVP` refuse
the result while reading it, before any signature or policy check, and whether
they accept it. A credential row's `refused` holds for that credential checked on
its own too. Both verifiers read a presentation as the envelope schema's types:

- every member the schema requires is present under its exact name: on the
  presentation `@context`, `holder`, `proof`, `type` and
  `verifiableCredential`; on its proof `challenge`, `created`, `domain`,
  `proofPurpose`, `type` and `verificationMethod`; on each credential
  `@context`, `credentialSubject`, `id`, `issuanceDate`, `issuer`, `proof` and
  `type`;
- a member has the JSON type the schema gives it, found under any letter case;
  `null` leaves a string, list, object or date member empty;
- a date (`issuanceDate`, `expirationDate`, the proof's `created`) is an RFC
  3339 date-time as Go's `time.Time` reads it: a one- or two-digit hour, a
  period or comma before the fraction, and a zone offset of at most 24 hours
  and 60 minutes. `2026-04-01` and `2026-04-01T00:00:00` are refused;
- `holder` is a `did:pkh` identifier, `version` (when present) is `1.<minor>`,
  the proof's `challenge` and `domain` are not empty, and there are 1 to 16
  credentials.

A date written with a JSON escape, such as `\u002d` for `-`, is the one
difference: Go refuses it and the TypeScript verifier reads the unescaped date.

## Which credentials can ride along

A verifier with a reserved set passes a credential through to the counterparties
only when all of these hold:

- **Its type isn't reserved in any spelling.** No type is a reserved name or ends
  in one after its last `#`, `/` or `:`, and none expands to the IRI a reserved
  name stands for, under Atum's bundled contexts or a context the verifier's
  caller supplies. No node in it carries such an IRI either: JSON-LD merges
  every node that shares an @id, so a subject or issuer object naming the
  credential's own id gives the credential its types.
- **Its `type` names every type it has, and isn't empty.** The verifier reads the
  whole credential with JSON-LD, so a member a context maps to `@type` gives it a
  type too; a credential with more types than its `type` member declares is
  checked.
- **Every type in it resolves to an absolute IRI.** That is the credential's own
  types and the type of every node nested in it: its subject, its status entry,
  its proof and anything else. Each is written out as an absolute IRI, or is a
  term a context the verifier knows defines. A short name no context defines is
  checked like a reserved type, and it doesn't verify across the two languages
  either. A proof's type resolves through the cryptosuite context the
  presentation names, so a credential whose proof uses another suite is checked.
- **Every `@context` it names is one the verifier knows.** That is a bundled
  context (W3C credentials v1, known-to-atum v1 and v2, kyc v1, sender-compliance
  v1) or one the verifier's caller supplies as content it holds and pins. The
  loader never fetches a context: any other URL makes the whole presentation fail
  canonicalization. Contexts are named by URL only; an inline context object is
  refused. A supplied context can't replace a bundled one, and can't redefine one
  of Atum's protected terms.
- **It is a credential Go decodes.** A JSON object with `@context` (a list of
  URLs), `id` (a string), `type` (a list of strings), `issuer`, `issuanceDate` (an
  RFC 3339 date-time), `credentialSubject` and `proof` (objects), and, when
  present, an RFC 3339 `expirationDate` and an object `credentialStatus`. A date
  is read as Go's decoder reads it, which also takes a comma before the fraction
  of a second. Null is
  accepted for any of these but `type`, as Go's decoder accepts it; a credential
  whose `type` is null has no types and is checked. Go refuses the whole
  presentation over any other credential, so TypeScript checks it instead of
  passing it through.

Passing through means nothing about the credential was verified beyond the
holder's signature over the presentation, and that signature covers only the
terms a loaded context defines: a member no context defines can change after
signing without breaking it.

## PaymentRequestEnvelope fixtures

The same VP signer/verifier, exercised through the **envelope-context-overlay
seam** so a PaymentRequestEnvelope (PRE) — the originator-side holder VP —
signs/verifies under the PRE declaration `@context` with
`type: ["VerifiablePresentation", "PaymentRequestEnvelope"]` rather than the
FQE default. The generators thread `EnvelopeContextURL` + `ExtraEnvelopeContexts`
(the canonical PRE context overlaid onto the strict no-network loader) and
`DeclarationType`; the verifiers pass the matching `ExpectedDeclarationType` so
the `PaymentRequestEnvelope` `rdf:type` n-quad (covered by the holder signature)
is asserted. A negative case on each side confirms a valid PRE is rejected under
the wrong `ExpectedDeclarationType`.

| File | Cryptosuite | Signed by |
|---|---|---|
| `secp256k1-go-pre-vp.json` | `EcdsaSecp256k1RecoverySignature2020` | Go (`SignVP` + PRE seam) |
| `secp256k1-ts-pre-vp.json` | `EcdsaSecp256k1RecoverySignature2020` | TS (`signVP` + PRE seam) |
| `ed25519-go-pre-vp.json` | `Ed25519Signature2020` | Go (`SignVPEd25519` + PRE seam) |
| `ed25519-ts-pre-vp.json` | `Ed25519Signature2020` | TS (`signVPEd25519` + PRE seam) |

## Typed (wallet-signed) fixtures

A payer's wallet cannot sign the raw 32-byte digest an `EcdsaSecp256k1RecoverySignature2020` proof
signs; it signs EIP-712 typed data (`eth_signTypedData_v4`). So the two proofs a payer makes, the
inner PaymentRequest proof and the PaymentRequestEnvelope holder proof, also come in a typed form:
the same proof options and the same detached JWS framing, with the signature over the EIP-712
digest of `{proofHash, docHash}` instead of over `keccak256(proofHash || docHash)`. Both commit the
same two Data Integrity hashes, so the typed form binds exactly what the raw form binds.

Domain `{name: "Atum Payment Request", version: "1", verifyingContract: 0x520A20100F01165e806D6d239d9D287a109Ce456}`
(no chainId; the sentinel is the last 20 bytes of `keccak256("atum.payment-request.v1")`), with
`PaymentRequestProof(bytes32 proofHash,bytes32 docHash)` for the inner request and
`PaymentRequestEnvelopeProof(bytes32 proofHash,bytes32 docHash)` for the envelope. A verifier tells
the forms apart by which digest recovers the signer the proof names: the inner request's
`verificationMethod`, the envelope's `holder`.

Both typed forms are accepted only where the verifier opts in, and both are off by default
(`AcceptPaymentRequestTypedProof` / `acceptPaymentRequestTypedProof` for the inner request,
`AcceptPaymentRequestEnvelopeTypedProof` / `acceptPaymentRequestEnvelopeTypedProof` for the
envelope). A wallet shows the typed data as two opaque hashes, so a page that asks a payer to sign
it obtains a valid proof over whatever document it hashed: only a verifier of the originator's own
payment request opts in. The envelope's form is taken only for an envelope that declares
`PaymentRequestEnvelope`, and such an envelope never takes the settler identity form
(`SettlerProof`), which every other envelope still may. That rule covers the envelope's holder proof
only. Holder-issued credentials inside it are verified by `VerifyVCProof`, in the raw form or as
`SettlerProof`, as before.

| File | Declaration | Signed by |
|---|---|---|
| `PaymentRequest/v1/conformance/fixtures/secp256k1-typed-go-signed.json` | PaymentRequest | Go (`SignPaymentRequestTypedWithSignerAndCreatedString`) |
| `PaymentRequest/v1/conformance/fixtures/secp256k1-typed-ts-signed.json` | PaymentRequest | TS (`signPaymentRequestWithTypedDataSigner`, ethers `Wallet.signTypedData`) |
| `secp256k1-typed-go-pre-vp.json` | PaymentRequestEnvelope | Go (`SignVPTypedWithSignerAndCreatedString`) |
| `secp256k1-typed-ts-pre-vp.json` | PaymentRequestEnvelope | TS (`signVPWithTypedDataSigner`, ethers `Wallet.signTypedData`) |

Each language verifies the other's. The EIP-712 encoding is hand-written in Go and ethers'
`TypedDataEncoder` in TS, and both pin the same digest vectors (`payment_request_proof_test.go`,
`payment-request-proof.test.ts`).

## Typed session presentation fixtures

The session presentation is the undeclared VerifiablePresentation an authorization service
exchanges for a session token. Its typed form is the same `EcdsaSecp256k1RecoverySignature2020`
proof, signed over the EIP-712 digest of `AtumSessionPresentation{domain, challenge, holder,
proofHash, docHash}` under the chainless "Atum Session" domain (verifying contract
`0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA`, the last 20 bytes of keccak256("atum.session.v1")).
proofHash and docHash are the hashes the raw form signs; domain, challenge and holder repeat, in
plaintext, values those hashes already bind, so a key's signing policy can pin the environment and
the holder. A verifier rebuilds them from the presentation it verifies.

The form is accepted only where the verifier opts in (`AcceptSessionPresentationTypedProof` /
`acceptSessionPresentationTypedProof`), and only for an undeclared presentation: never for a
PaymentRequestEnvelope or a FulfillmentQuoteEnvelope.

A contract wallet can be the holder. When no form's signer is the holder, a verifier that supplies
`ContractHolderSignature` / `contractHolderSignature` asks whether the contract the holder names
accepts the signature (EIP-1271), offering it the session typed digest and nothing else, and the
signature with its `v` as 27 or 28, also where the proof carries 0 or 1. It asks last, once the
presentation's credentials have passed issuer trust, their own proofs and the required types, so a
presentation with no trusted credential never costs the verifier a contract call. The
contract-holder fixtures name `did:pkh:eip155:1:0x000000000000000000000000000000000000c0de`, which
no key derives to; the tests stand in for it with a verifier that accepts a signature by Hardhat #0.

Only a `did:pkh:eip155:<chain id>:0x<40 hex digits>` holder, its chain id a decimal with no leading
zero, is asked about: the shape a typed-data policy names a holder in. Any other holder, an eip155
account written another way (`eip155:01`, `eip155:0x10b9`, an address without `0x` or with `0X`) or
an account on another chain, is refused with exactly the error it gets with no contract verifier,
and the contract is never asked. `contract-holder-vectors.json` lists these holders, which both
suites sign for and verify with a contract verifier that accepts every signature. A contract
verifier supplied without the session form accepted would never be asked, so both verifiers refuse
that configuration for every presentation.

| File | Holder | Signed by |
|---|---|---|
| `secp256k1-typed-go-session-vp.json` | Hardhat #0 | Go (`SignSessionPresentationTypedWithCreatedString`) |
| `secp256k1-typed-ts-session-vp.json` | Hardhat #0 | TS (`signSessionPresentationWithTypedDataSigner`, ethers `Wallet.signTypedData`) |
| `secp256k1-typed-go-session-vp-contract-holder.json` | contract wallet | Go, Hardhat #0 signing for it |
| `secp256k1-typed-ts-session-vp-contract-holder.json` | contract wallet | TS, Hardhat #0 signing for it |

Each language verifies the other's, and both pin the same digest vectors
(`session_presentation_proof_test.go`, `session-presentation-proof.test.ts`).

## Known-to-atum v2 credential fixtures

Credentials issued under `https://schemas.atum.xyz/credentials/known-to-atum/v2`,
one per role that v2 adds to v1. The v1 context does not define these roles, so
under v1 a credential's signature does not cover them. Each is signed by the
pinned issuer keys in both languages, and each language verifies the other's.
Both suites also check that the role is in the signed bytes: the credential
with its role changed, or naming the v1 context instead, must fail on the
signature.

| File | Role | Cryptosuite | Signed by |
|---|---|---|---|
| `secp256k1-{go,ts}-vc-proof-kta-v2-quote-awarder.json` | `quoteAwarder` | `EcdsaSecp256k1RecoverySignature2020` | Go / TS (`SignVCProofSecp256k1WithCreatedString` / `signVCProofSecp256k1`) |
| `ed25519-{go,ts}-vc-proof-kta-v2-quote-awarder.json` | `quoteAwarder` | `Ed25519Signature2020` | Go / TS (`SignVCProofEd25519WithCreatedString` / `signVCProofEd25519`) |
| `secp256k1-{go,ts}-vc-proof-kta-v2-merchant.json` | `merchant` | `EcdsaSecp256k1RecoverySignature2020` | Go / TS |
| `ed25519-{go,ts}-vc-proof-kta-v2-merchant.json` | `merchant` | `Ed25519Signature2020` | Go / TS |

They carry an `expirationDate` of `2026-03-02T00:00:00Z`. The VC-proof check
covers the signature and not the dates, so they keep verifying after it passes.

## Determinism invariants

The conformance contract pins the secp256k1 fixtures by **cross-language
cryptographic verification + recovered signer**, NOT by byte-identity: ECDSA
gives no cross-implementation byte-equality guarantee (it hinges on the `k`
nonce, an implementation choice), so the suite verifies each side's
`EcdsaSecp256k1RecoverySignature2020` fixture on the other side and checks the
recovered address rather than diffing bytes. (In practice both libraries today
use RFC-6979 deterministic nonces — go-ethereum's `crypto.Sign` and ethers'
`SigningKey.sign` — so the committed go/ts secp256k1 pairs *happen* to be
byte-identical; the tests deliberately do not depend on that.)

The ed25519 quote and VP fixtures sign the raw SigningInput, what the signers
sign by default. The `ed25519-*-text.json` fixtures (`ed25519-{go,ts}-signed-text.json`,
`-pre-vp-text.json`, `-vp-text.json`) sign `Ed25519ProofMessage(SigningInput)`
(`"atum ld-proof v1 "` + base64url of the 64-byte SigningInput, pinned by
`common/ld-data-integrity/conformance/ed25519-proof-message.json`), what the
signers sign with the text proof option; the verifiers accept both. The
`ed25519-*-vc-proof.json` fixtures sign the raw SigningInput.

The ed25519 signatures are deterministic per RFC 8032, so each
Go-signed / TS-signed pair MUST be byte-identical (modulo JSON key
ordering, which both serializers produce alphabetically). Both the Go
and TS conformance suites check this byte-equality directly as a
load-bearing determinism pin — drift means the canonicalization,
hash composition, proof-block assembly, or (VP-side) `keepVerifiableCredential`
strip behavior has silently disagreed across languages.

## VP fixture single-type caveat

The VP fixtures' embedded VC declares `type: ["VerifiableCredential"]`
only — NOT the realistic `["VerifiableCredential", "KnownToAtumVC"]`.
Reason: with `safe: false`, Go's json-gold and TS's jsonld.js diverge
on unmapped `@type` IRIs (json-gold emits a relative-IRI N-quad; jsonld.js
drops the term silently), which breaks the byte-identity invariant. The
fixture's job is to pin canonical round-trip and nothing else. The
multi-type form can be restored once `KnownToAtumVC` is bound to a real
IRI so both libraries expand it identically.

## Content-addressed `quote_hash` golden

`quote-hash-golden.json` pins the content-addressed `quote_hash` —
`"0x" + hex(keccak256(SigningInput))` — for each signed FulfillmentQuote
fixture. The Go `ComputeQuoteHash` and the TS `computeQuoteHash` each assert
their output equals this committed map (`TestConformance_QuoteHashMatchesGolden`
/ `"content-addressed quote_hash parity"`). Both matching one committed file is
what pins Go↔TS `quote_hash` parity, without a cross-process test.

The normalizing `keccak256` makes `quote_hash` a **uniform 32-byte (66-char)**
value for every cryptosuite — secp256k1's `SigningInput` is already 32 bytes,
ed25519's is a 64-byte `sha256` concat, and hashing both yields one width that
matches `payment_id` (also a 32-byte digest on all chains). It is a full digest,
not a truncation.

`quote_hash` is derived from the canonical signing input and **ignores the
non-deterministic JWS / `proofValue`**, so the `-go-signed` and `-ts-signed`
fixtures of a given cryptosuite share content + proof metadata and resolve to
the **same** hash.

## Regenerating

After any change to the signing or canonicalization implementation on
either side, regenerate both halves:

```
# Go side
make -C schemas/declarations/FulfillmentQuote/v1/signing/go gen-conformance-fixtures

# TS side
npm run gen-conformance-fixtures --workspace=@atum-labs/ld-signing
```

Then re-run the conformance tests on both sides:

```
make -C schemas/declarations/FulfillmentQuote/v1/signing/go test
npm test --workspace=@atum-labs/ld-signing
```

If a deliberate change shifts the signing input, `quote-hash-golden.json`
goes stale and the parity tests fail. Rebaseline it by recomputing
`ComputeQuoteHash` / `computeQuoteHash` over the regenerated fixtures and
committing the new values (the diff is small and reviewable).

## Pinned inputs

The generators use a fixed set so two runs produce the same fixtures (both
libraries' RFC-6979 nonces make the secp256k1 ones repeat too; see
"Determinism invariants" above):

- **secp256k1 private key**: `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80` — Hardhat account #0 (`0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`).
- **ed25519 seed**: 32 bytes of `0x00` — RFC 8032 test-vector key.
- **`created`**: `2026-04-01T00:00:00.000Z`.
- **Asset identifiers**: `eip155:1/erc20:0xaaa` / `0xbbb` — shorter than a 20-byte address, so the payment-gateway client's parser refuses them, while the committed signatures cover these exact bytes. Copyable examples live in each declaration's `example.json`.
- **Document**: the fixture in `signing/go/sign_test.go` (`signFixtureDoc`) and `signing/typescript/src/verify.test.ts` (`fixtureQuote`), with `settler_address` set to the signer's public-key-derived identity.
