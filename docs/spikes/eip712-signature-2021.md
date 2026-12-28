# Spike: the session presentation as an EthereumEip712Signature2021 proof

Status: spike. The Go and TypeScript code is test-only, and the Turnkey policy builder is a draft.
Nothing here changes what any verifier accepts today.

Scope: the session presentation, the VerifiablePresentation a holder signs to get a session token
from the authorization service. The PaymentRequest forms and the settler identity form are out of
scope.

The spike answers five questions, one per section:

1. Which revision of the spec we follow, and the exact proof shape.
2. Cross-language vectors: one presentation, signed and verified in Go and in TypeScript.
3. Whether `@context`, nested structs and a struct array work in go-ethereum, ethers and
   eth-sig-util.
4. The size of the typed-data payload.
5. Whether a Turnkey policy can select nested message fields and arrays.

## 1. Spec pin and proof shape

**Pinned revision.** W3C CCG, "Ethereum EIP712 Signature 2021", CG-DRAFT:

- Source: <https://github.com/w3c-ccg/ethereum-eip712-signature-2021-spec/blob/35c7c6574ce5f75f469f2c5f212f16121fcad530/index.html>
- Commit `35c7c6574ce5f75f469f2c5f212f16121fcad530` (2022-11-08). This is the head of `main`: the
  repository has no later commit and is not archived. `index.html` at that commit has sha256
  `b6ee4fb90f8bf0c3a4d476160addac0498f7843b59ecf75ecc45afff6089bcb8`.
- Editor's draft: <https://w3id.org/security/suites/eip712sig-2021>, which redirects to
  <https://w3c-ccg.github.io/ethereum-eip712-signature-2021-spec/>.
- Suite context: `https://w3id.org/security/suites/eip712sig-2021/v1`. It is `contexts/v1/index.json`
  at the pinned commit, sha256 `c00366a334cbc2bacbdec3f18d51306af6c0f6a24c34bc6b66b2705544077ae0`.
  The copy the w3id URL serves was byte-identical when checked for this spike.

The spec calls itself experimental and "not fit for production deployment". We follow it where it
defines an answer. Where it is silent or contradicts itself, we pin a rule, listed below.

**Proof shape (session form).**

| Member | Value |
|---|---|
| `type` | `"EthereumEip712Signature2021"` |
| `created` | ISO 8601 date string |
| `verificationMethod` | `did:pkh:eip155:<chain>:<address>#blockchainAccountId`, the holder's DID URL |
| `proofPurpose` | `"authentication"` |
| `challenge`, `domain` | the nonce the presentation answers, and the authorization service's expected domain |
| `proofValue` | `0x` + 130 lowercase hex: the 65-byte `r ‖ s ‖ v` output of `eth_signTypedData_v4`, with `v` 27 or 28 (as in the spec's vectors) and `s` low |
| `eip712` | `{ domain, types, primaryType }` |

`eip712.domain` is `{ name: "Atum Session", version: "2", verifyingContract:
"0x98Cb538818A5cc04C5a14B66d3DeB9d768221EdA" }`. There is no `chainId`, so the digest is the same on
every chain. The verifying contract is the same codeless sentinel as the v1 typed session form: the
last 20 bytes of `keccak256("atum.session.v1")`. Only the version changes, and that changes the
domain separator, so a v1 typed signature can never verify as this form. `eip712.primaryType` is
`"VerifiablePresentation"`.

**What is signed.** The message is the presentation itself, with `proof` set to the proof options.
The proof options are the proof minus `proofValue` and minus `eip712`. The spec says so in its
canonicalization-hash section: "the proof object in the message in the TypedData structure does not
include the eip712 property". It also requires `types` to "contain a property proof of type Proof".
The digest is `keccak256(0x1901 ‖ domainSeparator ‖ hashStruct(primaryType, message))`, which is
what `eth_signTypedData_v4` signs.

**Rules we pin where the spec is silent or contradicts itself.**

1. **`eip712.types` is an embedded object, never a URI.** The spec allows either. We never fetch
   types.
2. **`eip712.types` does not name `EIP712Domain`.** The spec's prose says `types` "MUST be a JSON
   array with at least two entries", with `EIP712Domain` first. Every one of its own examples is an
   object with no `EIP712Domain` entry. We follow the examples. The domain type follows from the
   domain's three fields (`string name, string version, address verifyingContract`). ethers needs
   this anyway: `getPayload` refuses a type set that contains `EIP712Domain`.
3. **Arrays of objects.** The spec's types-generation algorithm cannot type them. It says: "The
   current algorithm definition does not support auto generating types for arrays of structs." A
   presentation's `verifiableCredential` is exactly that. Our rule: such an array becomes `<Name>[]`,
   where `<Name>` is the CapitalCased property name, and every element must generate exactly the
   same struct types.
4. **Type-name collisions.** The spec names a nested struct after its CapitalCased property, and
   raises an error when a type name repeats. A presentation whose credential carries its own issuer
   `proof` therefore generates `Proof` twice, once for the holder proof and once for the issuer
   proof. **Under the spec's algorithm, a session presentation cannot be typed at all.** Our
   extension: inside an element of an array of objects, a nested struct is named
   `<ParentType><CapitalCasedProperty>`, which gives `VerifiableCredentialProof` and
   `VerifiableCredentialCredentialSubject`. Outside such arrays the names are the spec's. The spec's
   own `testNestedDocument` example still generates exactly the types the spec prints, in both
   languages. A repeated type name is still refused.
5. **Field names** must match `^@?[A-Za-z][A-Za-z0-9_]*$`. The spec sets no limit. A key such as
   `"a,string b"` would make `encodeType` ambiguous, and a quote would break a policy selector. The
   restriction also makes RFC 8785's UTF-16 code-unit order equal to byte order, so Go and
   TypeScript sort fields identically.
6. **Numbers, `null`, empty arrays, mixed arrays and arrays of arrays are refused.** A session
   presentation carries none of them. The spec maps numbers to `uint256`. The PaymentRequest form
   will need its own pinned rule.
7. **`canonicalizationHash` is omitted.** The spec says implementations SHOULD use it with JSON-LD
   documents, to secure the RDF reading of the document. We omit it for three reasons. Our
   verifiers pin every context locally and never fetch one. Each credential keeps its own URDNA2015
   issuer proof. Including the hash would put an opaque digest back in front of the signer.
8. **Only `eip712` is accepted, never the older `eip712Domain`.** The suite context still defines
   both. Inside the `EthereumEip712Signature2021` scoped context it also defines `domain` but **not
   `challenge`**. The EIP-712 signature involves no JSON-LD processing, so this does not affect it.
   But JSON-LD expansion of the presentation would drop `proof.challenge`, so no JSON-LD step may
   rely on it.

**Generated types for the session presentation** (the `encodeType` of the primary type):

```
VerifiablePresentation(string[] @context,string holder,Proof proof,string[] type,VerifiableCredential[] verifiableCredential)
Proof(string challenge,string created,string domain,string proofPurpose,string type,string verificationMethod)
VerifiableCredential(string[] @context,VerifiableCredentialCredentialSubject credentialSubject,string expirationDate,string id,string issuanceDate,string issuer,VerifiableCredentialProof proof,string[] type)
VerifiableCredentialCredentialSubject(string id,string role)
VerifiableCredentialProof(string @context,string created,string jws,string proofPurpose,string type,string verificationMethod)
```

(One line per struct here. The real `encodeType` string concatenates them with no separator.)

**Embedded types are never trusted.** EIP-712 encodes only the fields that `types` names. A sender
who drops a field from `types` leaves that field unsigned, and the proof still verifies under the
narrowed types. ethers `verifyTypedData` and eth-sig-util `recoverTypedSignature` both accept such a
proof when handed its embedded types; the tests below demonstrate it. Our verifiers do two things:

- rebuild `types` from the document with the generator above, and require `eip712.types` to equal
  the rebuilt set exactly;
- hash with the rebuilt set, never the embedded one.

A third-party verifier that trusts embedded types is exposed to this attack. That is its risk, not
ours, but integrators should be told.

## 2. Vectors (Go and TypeScript)

Files:

- `schemas/declarations/common/ld-data-integrity/conformance/eip712-session-vectors.json`. Go writes
  it: the inputs, every intermediate value, the signed presentation and two refusal cases.
- `schemas/declarations/common/ld-data-integrity/conformance/eip712-session-vp-ts.json`. TypeScript
  writes it: the same presentation, signed with ethers.
- `schemas/declarations/common/ld-data-integrity/go/eip712_signature_2021_spike_test.go`
- `schemas/declarations/common/ld-data-integrity/typescript/src/eip712-signature-2021.spike.test.ts`

**Inputs.** One presentation holding one Known-to-Atum v2 credential (role `merchant`), with
`credentialSubject.id` equal to the holder. A throwaway issuer key issued the credential in the test,
under EcdsaSecp256k1RecoverySignature2020, exactly as an issuer signs one. The Go test checks that
its issuer proof recovers that key. Both keys are `keccak256(utf8(label))` of a fixed label, are
generated inside the tests, and hold nothing.

- Holder address: `0xE587dD3D268BF8D0059F60263872d536C64566d7`
- Issuer address: `0x09Cff8191AcdFC1b4133535cD5F4d7bC37831d5e`

**Results.** Go (go-ethereum `apitypes`), TypeScript (ethers `TypedDataEncoder`) and eth-sig-util
(signTypedData V4) produce identical values:

| Value | |
|---|---|
| domain separator | `0x78ec9a48bbfd458d949329a09369a96fd24a1cba3eb9b6574397d06bf6b350cf` |
| struct hash | `0x006fdc1a2b6799602d1720f5575ca90104cf976d0571363d76bcdd02ea08418f` |
| digest | `0x8d0d3464fdfabbca92f0695d8c9ed206f5bb117ff31b4d91c56123214aefc631` |
| proofValue | `0x1133cb65bce96e432d0c7d37e4268a3f10c4c495e640db269da49d7853fccdf4163413b87fce0ca5175d1fffc58bae38d15655355a8f0dba6777a7b2a3489f321c` |

The ECDSA signature is deterministic (RFC 6979) in all three, so Go and TypeScript write the same
bytes. Each language verifies its own presentation and the other's, and requires the two to be
equal.

**Strict verification, as tested in both languages.** The verifier pins:

- the proof members;
- the domain and the primary type;
- `types` as an object;
- `v` and the signature format;
- the signer, which must be the verification method's account and the holder.

It rebuilds the types and requires an exact match. These cases are refused:

- **Narrowed types.** Two refusal vectors:
  - `Proof` without `domain`. A proof that does not bind the environment.
  - `VerifiablePresentation` without `verifiableCredential`. A proof that does not bind the
    credential.

  Each one carries a genuine signature over its narrowed digest: ethers and eth-sig-util recover the
  holder from it when trusting the embedded types. Our verifier refuses each with a type mismatch.
- **An added document field** the types do not name. A renamed field. An extra unused type.
- **The domain:** domain version `1`, a domain with a `chainId`, another verifying contract.
- **The primary type:** `AtumSessionPresentation`.
- **The proof members:** types given as a URI, a `jws` on the new type, a missing `eip712`.
- **The signature:** a changed challenge, so the signer no longer matches. `v = 1`.
- **Values the generator refuses:** `null`, numbers, empty arrays, mixed arrays, arrays of arrays,
  struct arrays of differing shapes, an object-valued `@` keyword, a field name with a comma, and
  colliding type names.

**Commands.**

```sh
# Go (offline)
cd schemas/declarations/common/ld-data-integrity/go
go test -count=1 -run 'TestEIP712SessionSpike' -v .

# TypeScript
cd schemas/declarations/common/ld-data-integrity/typescript
pnpm test        # or: npx vitest run src/eip712-signature-2021.spike.test.ts

# Regenerate: Go first (writes the vectors), then TypeScript (writes the ts file)
REGEN_EIP712_SESSION_SPIKE=1 go test -run TestEIP712SessionSpike_Vectors .
REGEN_EIP712_SESSION_SPIKE=1 npx vitest run src/eip712-signature-2021.spike.test.ts
```

**Mutation checks.** Each guard was removed, or a vector altered, and the named test was watched
fail. The file was then restored and its checksum compared.

| Mutation | Result |
|---|---|
| TS: trust the embedded types (no equality check, hash with the embedded set) | Both narrowed-types tests and "an added field" **fail: the proof is accepted**. The attack works against a trusting verifier. |
| Go: drop the type-equality check, still hashing with the rebuilt set | The narrowed cases are still refused, but as a signer mismatch. "A renamed field" and "an extra type" are **accepted**. The check is load-bearing for those. |
| Go: trust the embedded types | The narrowed cases are refused only by go-ethereum's own extra-data check (see section 3). "An extra type" is **accepted**. |
| Go: use the spec's naming inside arrays | The vectors test fails: `type name "Proof" generated twice`. |
| Go: drop the domain pin | Domain version 1, chainId and verifying-contract cases are accepted. |
| Go: drop the primary-type pin | The primary-type case is accepted. |
| TS: reverse the field order | Types, cross-verification and spec-example tests fail. |
| Vector: flip one hex digit of the TS proofValue | Go and TS cross-verification fail: recovery fails. |
| Vector: change the Go digest | The Go vectors test and the TS recompute test fail. |

## 3. Toolchains

| Toolchain | `@context` as a field name | Nested structs and the struct array | Identical digest |
|---|---|---|---|
| go-ethereum v1.17.5 `signer/core/apitypes` | works | works | yes |
| ethers v6.17.0 `TypedDataEncoder` | works | works | yes |
| `@metamask/eth-sig-util` 11.0.0, signTypedData V4 | works | works | yes, and the same signature |

None of the three validates field names. go-ethereum checks only that a reference *type* name
matches `^[A-Za-z](\w*)(\[\d*\])*$`. eth-sig-util's `TYPED_MESSAGE_SCHEMA` accepts any string name.
ethers checks only for duplicate names. Each library hashes `string[] @context` as an ordinary field.

Differences that matter:

- **go-ethereum refuses undeclared message keys. ethers, eth-sig-util and Turnkey ignore them.**
  `EncodeData` refuses a message with more keys than its type declares, at every level: "there is
  extra data provided in the message (5 < 6)". The others drop undeclared keys; `getPayload` even
  strips them from the payload. So a narrowed type set fails in `apitypes` but hashes everywhere
  else. The strict type check, not a library quirk, has to be the guard. A Go test pins this
  behavior.
- **ethers refuses a type set with an unused type** ("ambiguous primary types or unused types"),
  and refuses `EIP712Domain` in `getPayload`. A narrowing attacker therefore prunes the unused types;
  the refusal vectors do.
- **Dependency weight.** `apitypes` imports `core/types` and `crypto/kzg4844`. With only the spike's
  test file importing it, the ld-data-integrity `go.mod` gains gnark-crypto, go-eth-kzg, c-kzg-4844,
  blst, bitset and x/sync as indirect requirements. The seven modules that depend on the lib still
  build and vet in read-only mode. The Go SDK module already carries these dependencies; the lib and
  the per-declaration signing modules did not.

**eth-sig-util** is not a dependency of this repository, and adding it would bring about 70
packages. The check ran from an isolated directory outside the repository: `npm install
--ignore-scripts @metamask/eth-sig-util@11.0.0`. It read the two vector files and checked eleven
values, all of which passed:

- `encodeType`, the domain separator, the struct hash and the digest;
- that `signTypedData` V4 reproduces `proofValue`;
- recovery of the Go-signed and the TypeScript-signed presentations;
- the narrowed digests, and that a recovery trusting the embedded types accepts them.

**Not tested here:** the MetaMask extension's confirmation screen, meaning how it displays
`@context` and a one-element struct array. That needs a manual check with the extension. The
intended signer is a key behind a Turnkey policy, not a browser wallet, so this does not block.

**The fallback is not needed.** No toolchain breaks on `@context` or on nesting, so renaming
`@context` would buy nothing. It would also break interoperability with the spec's own examples and
with generic verifiers. The only remaining reason to write our own `hashStruct` is the dependency
weight above. The generator admits only `string`, `string[]`, `bool`, structs and struct arrays, so
a restricted encoder is about 100 lines, with `apitypes`, ethers and eth-sig-util kept as test
oracles through these vectors.

## 4. Payload size

| What | Bytes |
|---|---|
| Turnkey payload: `JSON.stringify(TypedDataEncoder.getPayload(domain, types, message))`, which the Turnkey signer sends as `PAYLOAD_ENCODING_EIP712` | **2,975** |
| Signed presentation (compact JSON) | 2,992 |
| of which: the presentation without `eip712` | 1,632 |
| of which: the `eip712` block (types: 1,189) | 1,350 |
| the credential alone | 852 |

Turnkey's documented limits (policy language, "Limits"):

- "A single API request, including a policy you create, is limited to 4 MB."
- Stored data per organization, which counts policies but not payloads, is limited to 2 MB.

No typed-data or raw-payload limit is documented: the sign-raw-payload reference gives none. The
payload is about 1/1,400 of the request limit.

## 5. Turnkey policy

**Sources** (Turnkey docs, fetched for this spike):

- Policy language, EIP-712 section and "Limits": <https://docs.turnkey.com/features/policies/language>
- Ethereum policy examples, "Inspect nested fields in EIP-712 message payloads":
  <https://docs.turnkey.com/features/policies/examples/ethereum>
- EIP-712 encoded signing: <https://docs.turnkey.com/features/networks/ethereum>
- Sign raw payload: <https://docs.turnkey.com/api-reference/activities/sign-raw-payload>

**Answer: yes, as documented.** `eth.eip_712.typed_message` "supports nested field access using
bracket notation and array iteration operators". The documented syntax:

- nested struct fields: `eth.eip_712.typed_message['outerField']['innerField']`
- array element fields: `['arrayField'][0]['innerField']`
- array iteration: `['arrayField'].all(item, <condition>)`
- array length: `['arrayField'].count()`

The policy language adds:

- `typed_message` "works at any depth, including nested structs and dynamic and fixed-size arrays".
- The older `eth.eip_712.message`, which the v1 builder uses, is "retained for existing policies and
  likely to be deprecated".
- `string` values compare exactly.
- "Only declared fields are visible. Extra keys in the payload that the type does not declare are
  ignored, as the signer ignores them."
- "A declared field that is missing from the payload, or a value the signer rejects, makes
  evaluation fail with an error."

An evaluation error skips the policy. Inside an ALLOW, that denies.

The plan's selector is therefore written `eth.eip_712.typed_message['proof']['domain']`. A chainless
domain already signs through Turnkey today: the settler identity typed data uses one, under a policy
that pins its sentinel verifying contract.

**Not live-verified.** This spike cannot verify three things:

- that Turnkey's EIP-712 parser accepts `@context` field names and the struct array in this payload;
- that the nested selectors evaluate as documented;
- that a narrowed type set is denied.

The v1 builder's own comment says its message selectors are not live-verified either. The live run
below settles all three.

**Draft builder:** `buildAllowSessionPresentationEip712Policy` in
`key-management/providers/turnkey/typescript/src/admin/policies.ts`. The sender config enables it as
`senderExtras.sessionPresentationEip712: { expectedDomain, holders, pin }`. Both forms of the
condition:

(a) **Full pin** (`pin: full`, the default):

```
activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' &&
activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' &&
activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' &&
eth.eip_712.domain.verifying_contract == '0x98cb538818a5cc04c5a14b66d3deb9d768221eda' &&
eth.eip_712.domain.name == 'Atum Session' &&
eth.eip_712.domain.version == '2' &&
eth.eip_712.primary_type == 'VerifiablePresentation' &&
eth.eip_712.typed_message['holder'] in ['<holder DID>', ...] &&
eth.eip_712.typed_message['proof']['domain'] == '<expected domain>' &&
eth.eip_712.typed_message['proof']['proofPurpose'] == 'authentication' &&
eth.eip_712.typed_message['proof']['type'] == 'EthereumEip712Signature2021'
```

(b) **Fallback** (`pin: fallback`): the top level only. It pins the holder, the domain name and
version, the verifying contract and the primary type. The environment is pinned only by the
authorization service's expected-domain check, which the signed `proof.domain` feeds.

```
activity.type == 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2' &&
activity.params.encoding == 'PAYLOAD_ENCODING_EIP712' &&
activity.params.hash_function == 'HASH_FUNCTION_NOT_APPLICABLE' &&
eth.eip_712.domain.verifying_contract == '0x98cb538818a5cc04c5a14b66d3deb9d768221eda' &&
eth.eip_712.domain.name == 'Atum Session' &&
eth.eip_712.domain.version == '2' &&
eth.eip_712.primary_type == 'VerifiablePresentation' &&
eth.eip_712.typed_message['holder'] in ['<holder DID>', ...]
```

In both forms, a narrowed type set that drops a pinned field leaves the field out of the payload, so
the selector errors and the sign-in is denied. In (b), a narrowed set may drop `proof.domain` and
still be signed. The authorization service then refuses the presentation, because its verifier
rebuilds the types.

Unit tests in `src/admin/sender-policies.test.ts` check the following:

- both conditions, pinned exactly;
- every literal and every `typed_message[...]` path, resolved against the payload ethers builds from
  the shared vector;
- that a narrowed payload lacks the pinned field;
- argument validation;
- the sender-set wiring.

Mutation checks:

- Changing `['proof']['domain']` to `['domain']` fails two tests ("expected undefined to be
  'did:web:auth.example'").
- Pinning the nested fields in the fallback fails the fallback test.

**`turnkey:test-policies` rows** (`scripts/test-policies.ts`, enabled by the same config block).
The payload is the shared vector, with the configured holder and environment.

| Row | `pin: full` | `pin: fallback` |
|---|---|---|
| positive control, per holder | ALLOW | ALLOW |
| another primary type | DENY | DENY |
| another domain name | DENY | DENY |
| domain version 1 | DENY | DENY |
| another verifying contract (the settler identity sentinel) | DENY | DENY |
| another holder | DENY | DENY |
| types narrowed: no `holder` | DENY | DENY |
| another environment (`proof.domain`) | DENY | ALLOW |
| proof purpose `assertionMethod` | DENY | ALLOW |
| types narrowed: no `proof.domain` | DENY | ALLOW |
| v1 typed form (`AtumSessionPresentation`), when the v1 block is not also configured | DENY | DENY |
| the same preimage signed raw with `HASH_FUNCTION_KECCAK256` | DENY | DENY |
| batch `signRawPayloads` of two presentations | DENY | DENY |

**Dry run (offline, no credentials).** The sender example config, plus the block below:

```sh
cd key-management/providers/turnkey/typescript
pnpm turnkey:test-policies -- --config <sender config with the block> \
  --sub-org 00000000-0000-0000-0000-000000000000 \
  --evm-address 0x000000000000000000000000000000000000dEaD --dry-run
```

This lists 46 cases for each pin, including the rows above with the expectations shown. A dry run
only prints the matrix. It sends nothing and does not build payloads; the unit tests build them.

### Live run (operator)

The live run needs a **non-production** sender sub-org and its **non-root** agent key. A root key
bypasses every policy. Run from `key-management/providers/turnkey/typescript`.

1. Add the block to the sub-org's sender config. List the holder DIDs exactly as the credentials'
   subject names them, and leave the v1 `sessionPresentation` block out:

   ```yaml
   senderExtras:
     # ...the sub-org's existing sender extras...
     sessionPresentationEip712:
       expectedDomain: '<the environment's expected domain>'
       holders:
         - 'did:pkh:eip155:<chain>:0x<holder address>'
       pin: full
   ```

2. Apply with the sub-org root key (`TURNKEY_SUBORG_ROOT_API_PUBLIC_KEY` /
   `TURNKEY_SUBORG_ROOT_API_PRIVATE_KEY`). Dry-run first:

   ```sh
   pnpm turnkey:apply-policies -- --config ./sender-eip712.yaml --suborg-file ./<name>.suborg.json --dry-run
   pnpm turnkey:apply-policies -- --config ./sender-eip712.yaml --suborg-file ./<name>.suborg.json
   ```

3. Test with the agent key (`TURNKEY_SUBORG_USER_API_PUBLIC_KEY` /
   `TURNKEY_SUBORG_USER_API_PRIVATE_KEY`):

   ```sh
   pnpm turnkey:test-policies -- --config ./sender-eip712.yaml --suborg-file ./<name>.suborg.json
   ```

Read the result as follows:

| `pin: full` result | Meaning | Next |
|---|---|---|
| The positive control ALLOWs, and every DENY row denies | Turnkey parses the payload and the nested selectors work | Ship (a) |
| The positive control DENIES. Rerun with `pin: fallback`, and its positive control ALLOWs | The payload parses, but the nested selectors do not evaluate | Ship (b): the decided fallback |
| The positive control DENIES under both pins | Turnkey does not accept the payload itself (`@context` names or the struct array) | Stop. Neither pin works, and the field layout needs rethinking |
| A nested DENY row ALLOWs under `pin: full` | A nested selector matched when it should not | Stop and investigate. Do not ship (a) |

## 6. What this means for the implementation

- **The decided fallback (b) is not needed on the evidence here.** Turnkey documents exactly the
  nested and array selection (a) needs. The fallback stays drafted until the live run confirms (a).
- **The type generator needs a pinned extension.** The spec's algorithm cannot type a presentation:
  it has no rule for arrays of structs, and the holder proof and issuer proof collide on `Proof`. The
  extension in section 1 is small and is tested in both languages.
- **Decide go-ethereum `apitypes` versus our own encoder** for the production Go verifier. Both are
  correct. `apitypes` adds the KZG dependency tree to the lib's consumers. Our own encoder is about
  100 lines, with the three libraries as oracles.
- **Vendor the suite context** (sha256 above) before any JSON-LD step touches the presentation.
  Note that it does not define `challenge` for this proof type.
- **Write the Turnkey builder against `typed_message`,** not the legacy `message`.
