# Signing a PaymentRequest

A PaymentRequest carries **three unrelated signatures**. They are produced by different calls,
cover different things, and none substitutes for another. Choosing the wrong one is the mistake
this page exists to prevent.

| What you are signing | Call | What it authorizes |
|---|---|---|
| `sender_auth.signed_messages[]` | `signPaymentRequest` | the on-chain **transfer** |
| the document's `proof` | `signDeclaration` | that the **document** came from its signer |
| `presentation` | `buildEnvelope` | the **originator's identity** |

A request with a valid `sender_auth` and no identity envelope authorizes a transfer by an
unidentified originator. The reverse identifies an originator who has authorized nothing. Most
integrations need the first two; the third applies once the originator holds credentials about
itself.

An award of a quote (`awardQuote`) signs `sender_auth` the same way, for the quote's
`source_amount`, and adds `reserve_auth`, which the quote request's `quote_selector` signs. See
[Awarding a quote](awarding.md).

> The underlying declaration library also names its document signer `signPaymentRequest`. This
> package exports it as `signDeclaration`, matching `SignDeclaration` in the Go client, so the two
> cannot be confused.

## Keys never reach this package

Every signing surface takes a **signer**, not a private key:

```ts
export interface DeclarationSigner {
  getAddress(): Promise<string> | string;
  signDigest(digest: Uint8Array): Promise<Uint8Array> | Uint8Array;
}
```

That is deliberate. A hex key forces raw key material into a JavaScript string, which cannot be
zeroized, is copied on assignment, and lands in heap snapshots and any log line that stringifies
the surrounding object. It also excludes every custodian: a holder whose key sits in a KMS, an
HSM, or a provider like Turnkey has no key to hand over.

For a local key, use ethers — a library built to hold keys:

```ts
import { Wallet } from 'ethers';
import { signerFromEthersWallet } from '@atumlabs/payment-gateway-client/signing';

const signer = signerFromEthersWallet(new Wallet(process.env.PRIVATE_KEY!));
```

For a custodian, implement the interface over its own digest-signing call — `buildEnvelope`
needs only `signDigest`. Two details the implementation must get right:

- **Sign the raw digest.** Not `signMessage` — that applies the EIP-191 prefix, and the
  resulting signature will not verify as a Data Integrity proof.
- **Return `v ∈ {0, 1}`.** The `+27` alignment is applied once downstream. A signature whose `v`
  is already 27 or 28 is **refused**, because applying it twice recovers a *different* address:
  a well-formed signature that verifies as somebody else.

## Signing both surfaces

```ts
import { Wallet } from 'ethers';
import {
  PaymentGatewayClient,
  signPaymentRequest,     // transfer authorization — lives at the package root
  createSenderSigner,
} from '@atumlabs/payment-gateway-client';
import {
  signDeclaration,        // document proof — the signing surface is its own subpath
  signerFromEthersWallet,
} from '@atumlabs/payment-gateway-client/signing';

const wallet = new Wallet(process.env.PRIVATE_KEY!);

// 1. Authorize the transfer. Fills every sender_auth.signed_messages[] entry, and attaches
//    payload.delegate_signer on chains whose signatures are not recoverable (Solana).
const authorized = await signPaymentRequest(request, createSenderSigner(/* ... */));

// 2. Attest the document.
const signed = await signDeclaration(authorized, signerFromEthersWallet(wallet), { chainId: 1 });

// 3. Submit.
await new PaymentGatewayClient({ BASE: gateway }).payments.submitPayment({ requestBody: signed });
```

## Check what you are signing

`signPaymentRequest` signs **every** entry in `sender_auth.signed_messages[]` as given, in both
the TypeScript and Go clients. The permit's spender, escrow and amounts come from the gateway's
chain defaults, and the signer has no notion of what you intended.

A Stellar message is the exception: a Stellar key signs 32 bytes with plain ed25519, which is also how
a transaction is signed (over its hash), so signing a message a requester chose could hand over a
transaction signature for the payer's account. `signPaymentRequest` therefore signs a Stellar message
only when it is the deposit digest of its own `message_prehash` under the request's source network and
`escrow_contract_address`, and refuses a Stellar key for a request whose source is another network
(`assertRequestSignable`). That proves the bytes are a deposit for the escrow the request names; it
does not decide that the escrow is the one you meant, which is what `verifyPaymentRequest` below is for.

Bind the signed permit to the terms **you** agreed before the request leaves your process.
`verifyPaymentRequest` recovers every `signed_messages[]` entry and checks the terms it commits
to:

```ts
import { verifyPaymentRequest } from '@atumlabs/payment-gateway-client/signing';

// Sign locally, then bind the result to your own terms before submitting.
const { recoveredAccount } = verifyPaymentRequest(signed, {
  sourceAsset: agreedTokenAddress,
  network: 'eip155:1',
  maxSourceAmount: agreedMaxAmount,
});
```

`sourceAsset` is the **bare token address**, not the CAIP-19 identifier used in the request's
`source.asset_identifier`. Passing the CAIP form fails to match.

**Pass those three fields.** Without them, `verifyPaymentRequest` takes the token, network and
amount from the request itself, which proves only that the signatures are consistent with the
request's own fields.

It always checks the payee: the deposit must commit to the request's own `destination` and
`request_id`, so a request whose payee or request id was changed after signing is refused.

If you hold the request as JSON text, call `verifyPaymentRequestJSON(json, expected)` instead. It
also refuses a repeated member name, including names that differ only in letter case, where it is
read: any top-level name, or inside `source`, `destination`, `request_id` or `sender_auth`.
On a refusal, `commitmentResultOf(error)` returns the outcome (for example
`destination_mismatch`) and both copies of the payee, ready to log. A verified entry carries the
same result as `results[i].commitment`.

**Contract-account payers.** `verifyPaymentRequest` recovers each signer, so it refuses a payer
that is a contract account (ERC-1271, such as a Safe): its signature comes from an owner key, never
from the account itself. For such a payer, call `verifyRequestCommitment(json)`. It checks the
payee and request id the deposit commits to without recovering the signer; Permit2 checks the
signature on chain when the deposit is made.

Every entry must be a bindable permit; a malformed entry throws. A caller with mixed messages
(for example an EVM setup approval alongside the permit) composes the per-entry adapter calls
itself.

In Go, `senderauth.VerifyRequestCommitment(raw, solanaDomain)` is the payee check alone,
`senderauth.VerifyPaymentRequestJSON(raw, expected)` and
`senderauth.VerifyPaymentRequest(request, expected)` run the same checks,
`senderauth.CommitmentResultOf(err)` reads the outcome from an error, and
`senderauth.GetChainAdapter(caip2).RecoverAndVerify(signed, source, commitment, expected)` checks
one signed message against a `CommitmentExpectation` built from the request's `destination` and
`request_id`.

A custodial signer is the natural place to enforce this: it is the component that can refuse.

## Verifying

`verifyDeclaration` **throws** on an invalid proof rather than returning a flag — a boolean can
be ignored by accident, an exception cannot. It also refuses a document whose signature recovers
a signer other than the one the document claims, which is what makes a tampered document fail
rather than verify as its original signer.

It returns a **discriminated** signer:

```ts
const { signer } = await verifyDeclaration(signed);

if (signer.kind === 'recovered-secp256k1') {
  // The address was recovered FROM the signature: self-evident proof of which key signed.
  console.log(signer.address);
} else {
  // Self-asserted: the ed25519 key came from the document itself. A successful verify proves
  // the signature matches that key — NOT that the key belongs to anyone in particular. Bind it
  // to a trusted source before relying on it.
}
```

## What the proof does and does not cover

The proof is computed over the **URDNA2015-canonicalized** document, so it is stable across key
reordering and whitespace. It excludes the `proof` itself and the credentials a request may carry:
`presentation`, and the deprecated `verifiableCredential`, `originator_auth` and
`sender_auth.verifiable_credential`. So you can attach the `presentation` before or after signing.

One consequence worth knowing: **canonicalization drops terms the declaration `@context` does not
define.** A field this client's types do not model travels inside the signed document without
being covered by the proof, and can be altered without invalidating it. Making a new field
tamper-evident means adding it to the declaration context, not just to the payload.

Any `@context` on the input is **replaced** before hashing, so a caller-supplied one cannot
influence what gets signed.

## Contexts are local, always

JSON-LD contexts are compiled into the bundle. **Nothing is fetched over the network** — there is
no HTTP client in the signing libraries, and the JSON-LD processor is always handed the local
loader in place of its built-in fetcher. A document whose `@context` names an unregistered URL is
refused rather than resolved, since an attacker-served context could otherwise change what each
term means, and therefore what the signature covers.

For development against a modified snapshot, an environment variable can override the embedded
copies. It reads from local disk only, and the library reports it on first use when it is set.

## Checking a settler's identity

Each quote of a quote request can carry `settler_identity`, so you can check who made a quote
before you award it. Once a quote is awarded, a payment's status, and a completed
`POST /v1/payments` response, can carry it too, for the winning settler. It holds the settler's
DID, the Known to Atum roles the gateway vouches for, and the presentation the settler signed for
that quote.

`verifySettlerIdentity` checks the presentation yourself instead of taking the gateway's word for
it: the holder's signature verifies, it is bound to the `quote_id` and to the network's settler
domain, and its holder is `settler_identity.did`. When the response also carries the quote
(`fulfillment_quote`), as each quote of a quote request does, it checks that too: its signature
verifies, `quote_id` is its hash, and its signer is the presentation's holder. `quoteChecked` says
whether it did; without the quote, that the settler signed this quote is the gateway's statement.

```ts
import {
  verifySettlerIdentity,
  SETTLER_PRESENTATION_DOMAINS,
} from '@atumlabs/payment-gateway-client/signing';

const status = await client.payments.getPaymentStatus({ paymentId });
const settler = await verifySettlerIdentity(status, {
  expectedDomain: SETTLER_PRESENTATION_DOMAINS.mainnet,
});
if (settler.valid) {
  // settler.did presented for this payment's quote; when settler.quoteChecked,
  // it also signed that quote. Check the credentials it returns as described below.
}
```

For a quote request, pass each quote as it came:

```ts
const batch = await client.quoteRequests.getQuoteRequestStatus({ quoteRequestId });
for (const quote of batch.quotes ?? []) {
  // Skip a quote whose settler the gateway does not vouch for.
  if (!quote.settler_identity?.roles?.includes('settler')) continue;
  const settler = await verifySettlerIdentity(quote, {
    expectedDomain: SETTLER_PRESENTATION_DOMAINS.mainnet,
    now: new Date(), // a Known to Atum credential must still be valid now
  });
  if (settler.valid) {
    // settler.did signed this quote and presented these credentials for it.
    // Check them as described below before you rely on them.
  }
}
```

It answers `valid: false` with a `reason` rather than throwing. A presentation with a member no
context defines is not valid: canonicalization drops such a member, so the settler's signature
would not cover it. The credentials it returns are therefore exactly what the settler signed. A
context is never fetched: pass the contexts of other credentials you expect as
`extraCredentialContexts`.

It does not decide whom to trust, and what it checks depends on the credential:

| | `knownToAtumCredentials` | `otherCredentials` |
|---|---|---|
| Issuer and proof | you check | you check |
| Subject is the settler | checked | listed in `credentialsNotAboutSettler` when it is not |
| Dates | checked | you check |

- **Known to Atum credentials.** The dates are checked as of when the settler signed the
  presentation, so a credential that expired after the quote still checks. Pass `now` to require
  that it is valid now. The gateway does not vouch for a credential whose role is not in
  `settler_identity.roles`, for example because it was withdrawn before the quote arrived. The
  credential is still in the presentation, and its issuer and proof can still check, so look at
  `roles` too. A listed role means at least one credential with that role checked, not that each
  one did.
- **Other credentials.** A settler can present any credential, including one issued to somebody
  else, whose issuer and proof are good. Do not count a credential in `credentialsNotAboutSettler`
  as the settler's.

`did` and the `signerDID` of `verifyFulfillmentQuote` can name different chains for the same
settler. To compare two DIDs, compare the account addresses, ignoring letter case for an EVM
address.

## The identity envelope

**Prerequisite: at least one issuer-signed credential about the originator.** The schema rejects
an envelope without one.

`buildEnvelope` wraps the originator's issuer-signed credentials in a holder-signed
PaymentRequestEnvelope. It takes the same kind of signer as the other surfaces, so a custodial
key works here too.

```ts
import { buildEnvelopeForAccount, computeRequestHash, signerFromEthersWallet } from '@atumlabs/payment-gateway-client/signing';

const envelope = await buildEnvelopeForAccount('eip155:1', wallet.address.toLowerCase(), {
  holderVCs: [knownToAtumCredential],
  signer: signerFromEthersWallet(wallet),
  // The challenge is the request's content hash, which the gateway recomputes.
  challenge: await computeRequestHash(request),
  // The environment you are calling: 'did:web:atum.network' on Mainnet,
  // 'did:web:testnet.atum.network' on Testnet. It is compared exactly, so an envelope built for
  // one environment does not verify in another, and it is NOT derived from the gateway URL.
  domain: 'did:web:atum.network',
});
```

A holder whose key is ed25519, a Solana or Stellar account, signs with an ed25519 signer:
`ed25519SignerFromSecretKey` for a local 64-byte secret key (a Solana `Keypair.secretKey`), or,
for a key held elsewhere, any object with `keyType: 'ed25519'` and a `signMessage(bytes)` that
returns the 64-byte signature over the bytes it is given.

```ts
import { buildEnvelopeForAccount, computeRequestHash, ed25519SignerFromSecretKey } from '@atumlabs/payment-gateway-client/signing';

const envelope = await buildEnvelopeForAccount(
  'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  keypair.publicKey.toBase58(),
  {
    holderVCs: [knownToAtumCredential],
    signer: ed25519SignerFromSecretKey(keypair.secretKey),
    challenge: await computeRequestHash(request),
    domain: envelopeDomainForYourEnvironment,
  },
);
```

The gateway checks that the envelope's holder signed the request it carries, so the same ed25519
signer signs the request too. `signDeclaration` takes it with the holder's `verificationMethod`,
since an ed25519 key cannot be recovered from its signature:

```ts
import { signDeclaration, verificationMethodForAccount } from '@atumlabs/payment-gateway-client/signing';

const signed = await signDeclaration(authorized, ed25519SignerFromSecretKey(keypair.secretKey), {
  verificationMethod: verificationMethodForAccount(
    'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    keypair.publicKey.toBase58(),
  ),
});
```

These are refused before anything is signed:

- a holder that does not match the envelope schema's `did:pkh` pattern, as `didForAccount` returns
  it: `did:pkh` and the namespace in lower case, the account spelled as its chain spells it;
- an ed25519 signer for an EVM or Tron holder, or a secp256k1 signer for a Solana or Stellar holder;
- with an ed25519 signer, a `verificationMethod` that is not a well-formed Solana or Stellar
  `did:pkh`, or one naming another chain or key than the holder's;
- a credential that is not a JSON object, or more than 16 credentials, the most the envelope
  schema allows.

Whether the signer holds the holder's key is checked by the verifier, not here.

Three things the verifier enforces, so they are not optional:

- **At least one credential.** An empty bag is rejected.
- **The challenge binds one request** and **the domain binds one environment**. Both are checked
  against the values the gateway expects, so an envelope cannot be replayed across either.
- **The declaration type is bound into the signature**, not merely present in the document —
  editing the `type` array does not make a PaymentRequestEnvelope pass where a FulfillmentQuoteEnvelope is expected.

Sign the inner document with the **same key**: the gateway asserts the document's signer is
the envelope's holder, and rejects the pair otherwise.

### Having the gateway prepare the proofs

You do not need this to pay: `signDeclaration` and `buildEnvelopeForAccount` build the same proofs on
your side, with no call. A gateway can also prepare them (`POST /v1/payments/prepare/presentation`),
for an EVM source and a holder whose key signs raw 32-byte digests. That is meant for callers that do
not use this library. With it, call the gateway for two things only: to learn before you sign that a
credential is malformed, that one of a type the gateway requires is missing or cannot be used, or
that a deadline has passed, and to date the proofs by the gateway's clock instead of yours. Then
build both proofs here:

```ts
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import {
  buildEnvelopeForAccount,
  computeRequestHash,
  signDeclaration,
  signerFromEthersWallet,
} from '@atumlabs/payment-gateway-client/signing';

const client = new PaymentGatewayClient({ BASE: gateway });

// `authorized` is the request with its transfer signed, as `signPaymentRequest` returns it.
const holderVCs = [knownToAtumCredential];
const prepared = await client.payments.preparePresentation({
  requestBody: { payment_request: authorized, verifiable_credentials: holderVCs },
});
const { created } = prepared.vp_signing;

const signer = signerFromEthersWallet(wallet);
const signed = await signDeclaration(authorized, signer, { chainId: 1, created });
const presentation = await buildEnvelopeForAccount('eip155:1', wallet.address.toLowerCase(), {
  holderVCs,
  signer,
  challenge: await computeRequestHash(authorized),
  // 'did:web:testnet.atum.network' on Testnet.
  domain: 'did:web:atum.network',
  created,
});

await client.payments.submitPayment({ requestBody: { ...signed, presentation } });
```

- **Sign the transfer first.** The request's proof covers `sender_auth`, so a request whose
  `sender_auth` is unsigned is refused with `MISSING_SENDER_AUTH`.
- **Do not sign the gateway's `signing_input` values.** A digest alone does not say what it
  authorizes, and one from elsewhere could be a transfer. The code above signs only digests computed
  here, from your request and your credentials. It takes nothing but `created` from the answer, which
  should be a few seconds in the past.
- **The holder is the payer unless you name another.** When the source account is a smart contract
  account, pass the account whose key signs as `holder_account`, and build the envelope for it.
  Without it the call is refused with `SOURCE_ACCOUNT_NOT_SIGNER`. For an account with no code, that
  code means its `sender_auth` signature is wrong, so sign the transfer again. An account with an
  EIP-7702 delegation that takes another signature format cannot use this call as its own holder:
  keep the signed request, and build both proofs without the call.
- **It all has to fit in the quote window.** Leave time for this call and the two signatures when you
  choose `quoteDeadlineSeconds`. The settler is picked when the window closes, even if you submit
  early, so make it only as long as this call, your signatures and the settlers' quoting need. Or
  submit with `autoAccept: true` to award the first valid quote at or under `max_source_amount`,
  which is faster but gives up competitive pricing.
- **Once you have submitted the request**, send that same body again if a payment can exist for its
  `request_id`: a submission was accepted, got an answer with a `payment_id`, or got no clear answer
  (a timeout, a lost response, a `5xx`). Do not add or remove its proof, or sign that with another
  key, even on a request you prepare and sign again: that can create a second payment. If that same
  body is now refused with `QUOTE_DEADLINE_NOT_FUTURE`, prepare and sign the request again under the
  same `request_id`, with the same proof signer as before, or none if there was none. Only when every
  submission was refused with a `400`, `401`, `403` or `413` without a `payment_id` does no payment
  exist: then you can also add the proofs.
- **Not every gateway prepares them.** When the gateway prepared the request too,
  `presentationEndpoint` on what `preparePaymentOnServer` returns says whether it does. Otherwise the
  call answers `501`, or `404` from a gateway that does not know it. A well-formed direct deposit always
  gets the `501`. After either, keep the request as it is and build both proofs as shown above, without the
  call.

## Partner credentials

A partner can issue a credential about your wallet, for example a card network attesting its
risk score. That credential is signed under the partner's own JSON-LD context, which this
library does not bundle and never fetches, so you pass the context document you hold.

**Attach one** by adding the credential to `holderVCs` and its context to
`extraCredentialContexts`:

```ts
const envelope = await buildEnvelopeForAccount('eip155:1', wallet.address.toLowerCase(), {
  holderVCs: [knownToAtumCredential, partnerCredential],
  extraCredentialContexts: { 'https://partner.example/credentials/v1': partnerContext },
  signer: signerFromEthersWallet(wallet),
  challenge: await computeRequestHash(request),
  domain: envelopeDomainForYourEnvironment,
});
```

Without the context, `buildEnvelope` fails with `unknown JSON-LD context`.

**Check one you are given** with `verifyEnvelope`, then check each credential you rely on with
`verifyVCProof`:

```ts
import {
  didForAccount,
  verifyEnvelope,
  verifyVCProof,
  type IssuerKeyResolver,
} from '@atumlabs/payment-gateway-client/signing';

const contexts = { 'https://partner.example/credentials/v1': partnerContext };

const { credentials } = await verifyEnvelope(envelope, {
  challenge: await computeRequestHash(request),
  domain: envelopeDomainForYourEnvironment,
  holder: didForAccount('eip155:1', payerAddress),
  extraCredentialContexts: contexts,
  maxProofAgeMs: 5 * 60 * 1000,
});

// The keys of the issuers you trust, from DID documents you fetched and cached or keys you pinned.
const issuerKeys: IssuerKeyResolver = { resolve: async (issuerDID) => keysYouTrustFor(issuerDID) };
await verifyVCProof(credentials[1] as Record<string, unknown>, issuerKeys, {
  extraCredentialContexts: contexts,
});
```

`verifyEnvelope` throws unless the envelope is a PaymentRequestEnvelope that `holder`'s key signed
(secp256k1 for an EVM or Tron holder, ed25519 for a Solana or Stellar holder), bound to `challenge` and `domain`, and every credential in it is about the
holder and within its dates at `now` (default: the current time). A proof created after `now` is
refused, and one older than `maxProofAgeMs` too when you set it. Because every credential must be
about the holder, an envelope carrying a credential about another party, such as a
`SenderComplianceCredential` the holder issued about a client it pays for, is refused. It does not check the
credentials' own signatures or who issued them: `verifyVCProof` checks a signature against the
key its issuer publishes. The proof must name a key under the issuer's own DID
(`did:web:issuer.example#key-1` for `did:web:issuer.example`), and a credential issued by a
`did:pkh` account is refused. When it refuses the proof or the issuer it throws a `VPVCProofError`
whose `reason` says why, and another error when it cannot read the credential, for example under
a context you did not supply. Whether you trust that issuer is yours to decide.

The rules for a supplied context, the same on every call that takes one:

- **Each URL is a plain `https://` URL** in printable ASCII, with no user part, fragment,
  backslash or percent-encoded host, outside `schemas.atum.xyz` and `schemas.atum.network`, and
  not a context this library already bundles. Each document is an object with an `@context`
  member. Anything else is refused before anything is signed or checked.
- **Each document only adds the partner's own terms.** Its `@context` is an object, a URL or a
  list of them. A term maps to an IRI outside the W3C credentials, security and RDF namespaces
  and outside `schemas.atum.xyz` and `schemas.atum.network`, written in full
  (`"riskScore": "https://partner.example/vocab#riskScore"`) or as a compact IRI whose prefix is a
  prefix term of the same context object (one mapped to an IRI ending in `:`, `/`, `?`, `#`, `[`, `]`
  or `@`, or defined with `"@prefix": true`), or aliases `@id` or `@type`. A term definition may set `@id`, `@reverse`,
  `@type` (an IRI or `@id`), `@container` (`@set`, `@list` or `@language`), a scoped `@context`
  under the same rules, `@protected`, `@prefix`, `@language` and `@direction`; the context
  itself only `@version`, `@protected`, `@language` and `@direction`. So
  `"until": "https://www.w3.org/2018/credentials#expirationDate"`, `@vocab`, `@base`,
  `@import` and `@propagate` are refused.

**Every member of a partner credential must be signed.** Canonicalization drops a member no
context defines, a null, an empty list and an id or type that is not an absolute IRI, so no
signature covers it and anyone could change it. `verifyEnvelope` and `verifyVCProof` refuse a
credential under a supplied context that has one, for example `"riskTier": "low"` when the
partner's context defines only `riskScore`. `buildEnvelope` does not check this, so ask the partner
to define every claim in its context before it issues credentials that carry it.

The Go client has the same three calls: `EnvelopeOptions.ExtraCredentialContexts`,
`VerifyEnvelope` and `VerifyVCProof`.

## Session tokens

A session token identifies your wallet to the Payment Gateway. It is not a signature on a
PaymentRequest: it moves no funds, authorizes no transfer and attests no document.

**Prerequisite: the Known to Atum credential issued to your wallet during onboarding.**

`requestSessionToken` fetches a single-use nonce from the authorization service, signs a
presentation of your credentials that answers it, and exchanges the presentation for a bearer
token:

```ts
import { requestSessionToken, signerFromEthersWallet } from '@atumlabs/payment-gateway-client/signing';

const session = await requestSessionToken({
  authUrl: 'https://auth.production-testnet.atum.xyz',
  credentials: [knownToAtumCredential],
  signer: signerFromEthersWallet(wallet),
});

// Send it on your Payment Gateway requests as: Authorization: Bearer <session.accessToken>
```

- **The holder is the wallet your credentials are issued to.** Every credential must name the
  same holder, and the signer must be that wallet, or the call throws before anything is sent.
  Holders are EVM, Tron or Solana accounts; see [Solana and Tron holders](#solana-and-tron-holders).
- **There is no refresh.** Request a new token before `expiresAt`. Each call is a new session with
  a fresh nonce, so retrying is calling again; never resend a presentation.
- **A refusal throws `SessionTokenError`**, carrying the HTTP `status`, the error `code` from the
  response and, when the service sent one, `retryAfterSeconds`.
- **Each call to the service is abandoned after `timeoutMs`**, 10 seconds unless you set it.

### Keeping a token current

For a client that runs longer than a token lives, `createSessionTokenSource` keeps one current.
Pass it to the gateway client as `session`, and every request carries the session:

```ts
import { PaymentGatewayClient } from '@atumlabs/payment-gateway-client';
import { createSessionTokenSource, signerFromEthersWallet } from '@atumlabs/payment-gateway-client/signing';

const session = createSessionTokenSource({
  authUrl: 'https://auth.production-testnet.atum.xyz',
  credentials: [knownToAtumCredential],
  signer: signerFromEthersWallet(wallet),
  onError: (error) => console.warn('session renewal failed', error),
});

const client = new PaymentGatewayClient({ session });
```

- **The token is bound to a key the source holds** (RFC 9449 DPoP), so a copy of it is of no use
  without that key. The source creates the key with its first session; its private half never
  leaves the process. Every request then carries `Authorization: DPoP <token>` and a fresh `DPoP`
  proof for that request's method and URL. Where the authorization service does not bind tokens,
  the token is a `Bearer` token and is sent as one. Pass `dpop: false` to never bind.
- **Point the client at the gateway URL the token names.** A proof names the request's URL, and
  the gateway accepts it only for its own address, so use the gateway's URL for your environment,
  not another host that reaches it.
- **Renewal happens in the background**, two minutes before the token expires (halfway through a
  shorter-lived one). The held token is still sent while the new one is requested.
- **A failed renewal never fails a gateway call.** The held token is sent while it is valid. Once
  none is valid, the request goes without one, as an anonymous caller. The source tries again no
  sooner than the service's `Retry-After`, or 10 seconds when it named none, and reports each
  failure to `onError`.
- **Concurrent calls share one renewal.**
- **A call made with no valid token waits for the session, for at most `maxWaitMs`** (2 seconds by
  default), and then goes without one while the renewal carries on in the background. So a slow or
  hanging authorization service never holds a payment back. `await session.token()` once at
  startup takes even that wait off the first request.

Don't pass `() => session.token()` as `TOKEN`. The source binds its tokens by default, and `TOKEN`
always sends `Authorization: Bearer`, so the gateway serves every call as anonymous, with no error.
`TOKEN` works only with `dpop: false`. Use `session`.

`signSessionPresentation` is the signing step on its own, for a client that fetches the nonce and
exchanges the presentation itself. `createDPoPKey` and `createDPoPProof` are the binding on its
own: pass the key to `requestSessionToken` as `dpop`, then send each request with
`Authorization: DPoP <accessToken>` and a proof made for it.

### Solana and Tron holders

A session vouches for the requests its holder signs on the holder's own chain, so a wallet that
pays from Tron or Solana holds a credential issued to that account and signs its session and its
requests as that account. The signer is the one `signDeclaration` takes:

| Holder | Signer |
| --- | --- |
| `did:pkh:eip155:<chain>:<0x address>` | a secp256k1 signer, such as `signerFromEthersWallet(wallet)` |
| `did:pkh:tron:<network>:<T address>` | a secp256k1 signer whose `getAddress` returns the 0x address of the account's key. The SDK writes it in Tron's base58check and compares it with the account |
| `did:pkh:solana:<network>:<base58 account>` | an ed25519 signer for that account, such as `ed25519SignerFromSecretKey(keypair.secretKey)` |

```ts
import {
  createSessionTokenSource,
  ed25519SignerFromSecretKey,
} from '@atumlabs/payment-gateway-client/signing';

const session = createSessionTokenSource({
  authUrl: 'https://auth.production-testnet.atum.xyz',
  credentials: [solanaKnownToAtumCredential],
  signer: ed25519SignerFromSecretKey(keypair.secretKey),
});
```

Any other holder, a Stellar account included, is refused. So is a signer whose key type the
holder's chain does not use, and a signer that is not the holder: a Tron account is compared with
the signer's address exactly as base58check spells it, and an ed25519 signer, which need not expose
its public key, is checked by verifying its signature under the holder's key as it signs. All of
these throw before the presentation is sent.

A Solana holder's presentation is signed under the ed25519 suite, while a Known to Atum credential
carries a secp256k1 issuer proof. That proof names its suite's context in its own `@context`, as
Atum's issuer writes it, which is what lets it travel in an ed25519 presentation. A credential that
names the suite's context at its top level instead, with none on its proof, travels too: JSON-LD
carries a credential's `@context` into its proof. A credential whose proof is of the other suite
than the presentation, with that suite's context named neither on the proof nor on the credential,
is refused before anything is signed, whatever the holder.

The requests the session vouches for are signed by the same account. A Solana holder passes its
`verificationMethod` to `signDeclaration`, as for [the identity envelope](#the-identity-envelope).
A Tron holder signs with its secp256k1 signer and passes its Tron `verificationMethod`, so the proof
names the Tron account the request pays from:

```ts
import {
  signDeclaration,
  signerFromEthersWallet,
  verificationMethodForAccount,
} from '@atumlabs/payment-gateway-client/signing';

const signed = await signDeclaration(request, signerFromEthersWallet(wallet), {
  verificationMethod: verificationMethodForAccount('tron:<network>', tronAddress),
});
```

The Tron `verificationMethod` must be on the request's source chain and must be the signer's own
account, and `chainId` is refused beside it. `verifyDeclaration` reports the Tron DID, with the key's
`0x` address as `address`.
