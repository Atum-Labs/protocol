# Awarding a quote

A quote request lets settlers compete on price before anything is signed. You open it, read the
quotes, choose one, and award it. Only the award signs, and it signs for the chosen quote's exact
`source_amount`. A payer that [funds the deposit itself](#funding-the-deposit-yourself) deposits
before the award, which then signs only the reserve.

| Step | Call | Signs |
|---|---|---|
| 1. Build the quote request | `prepareQuoteRequest` | nothing |
| 2. Open it and collect quotes | `quoteRequests.createQuoteRequest` | nothing |
| 3. Check a quote (optional) | `verifyFulfillmentQuote` or `verifySettlerIdentity` from `/signing` | nothing |
| 4. Award the chosen quote | `awardQuote` | the deposit and the reserve |

To choose by who the settler is, and not only by its key, check the quote's `settler_identity` with
`verifySettlerIdentity` in step 3. It checks the quote as `verifyFulfillmentQuote` does, and
returns the credentials the settler presented with it, for you to check. See
[Checking a settler's identity](./signing.md#checking-a-settlers-identity). Its `did` can name
another chain than `signerDID` does for the same settler, so an exact match against a list of
`signerDID` values can miss it: compare the account addresses instead, ignoring letter case for an
EVM address.

## On Stellar

A Stellar award is signed as on the other chains, with these differences:

- `sender_auth` is signed by the payer's delegate signer, not by the `source.account` key, so pass
  the delegate signer's signer as `depositorSigner`. The payer registers it once with
  `createStellarDelegate` (see the [README](../README.md)). The signer may be the payer's own key or a
  separate one. An award signed by a separate delegate is built and signed here, but an offline
  verifier (`verifyPaymentRequest`) refuses it with `DelegateUnverifiedError`, because the delegate
  record is on chain: only a verifier that reads the escrow's `get_delegate` can admit it.
- The deposit commits to the epoch of that delegate record. `awardQuote` reads it from the escrow
  through the Soroban RPC (`stellarRpcUrl`), or takes `stellarDelegateEpoch`; it fails when the payer
  has no delegate registered. When it reads the record it also refuses one the escrow would reject at
  `deposit` (expired at `issued_at`, no capacity left, or, when you pass `stellarSigningKey`, a
  registered signer that is not that key) before anything is signed. A supplied epoch or an
  epoch-only `stellarDelegateEpochReader` reads no record, so none of that is checked.
- Before it signs, `awardQuote` runs the Stellar signing guard that `signPaymentRequest` runs: the
  deposit message must be the digest of its own `message_prehash` under the quote request's network and
  escrow, and a signer bound to another network (`signer.network`, as the private-key signer's is) is
  refused, for the deposit and for the reserve. A custom signer with no `network` is admitted.
- The `quote_selector` must be a `G...` account, and its ed25519 key signs the reserve. Pass its signer
  as `selectorSigner`; a reserve signed by any other key is refused before the award is sent.
- The deposit must fall within 24 hours: its `fulfillment_deadline` has to be less than a day after
  you award.
- The payment id is the deposit digest the delegate signer signed.

## Who signs what

An award carries two signatures, or only `reserve_auth` when the payer funded the deposit itself:

| Signature | Signed by | What it authorizes |
|---|---|---|
| `sender_auth` | the owner of `source.account` | the escrow deposit, for exactly the quote's `source_amount` |
| `reserve_auth` | the quote request's `quote_selector` | reserving that deposit for the chosen settler, at that amount |

`quote_selector` is the account that chooses the quote. The deposit names it, and only its
signature can reserve the deposit for a settler. There are two ways to set it:

- **You choose for your own deposit.** Leave `quoteSelector` unset. `prepareQuoteRequest` names
  the depositor, and one signer signs both messages. A quote request with `directDeposit` has no
  default: name the account yourself.
- **Someone else chooses for the depositor**, for example a payment provider that awards quotes for
  its customer's wallet. Pass that account as `quoteSelector` when you build the quote request,
  and pass its signer as `selectorSigner` when you award.

The gateway's own selector from `GET /v1/defaults` cannot sign an award, so `prepareQuoteRequest`
refuses it.

## Awarding from the SDK

```typescript
import { PaymentGatewayClient, createSenderSigner } from '@atumlabs/payment-gateway-client';
import { verifyFulfillmentQuote } from '@atumlabs/payment-gateway-client/signing';

const client = new PaymentGatewayClient({ BASE: 'https://payment-gw.production-testnet.atum.xyz' });

// 1-2. Build and open the quote request. Keep the body: the award signs it.
const depositor = '0xF0D07a1c182Bc68a757C641014e0bAE7C4f17640';
const quoteRequest = await client.prepareQuoteRequest({
  depositor,
  fulfillmentAmount: '100000',
  sourceAsset: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  destinationAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  destinationAsset: 'eip155:42220/erc20:0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
  maxSourceAmount: '101000',
  requestId: 'quote-order-1234',
});
const opened = await client.quoteRequests.createQuoteRequest({
  requestBody: quoteRequest,
  wait: true,
});

// 3. Read the quotes. While the status is `collecting`, more may still arrive.
const batch = await client.quoteRequests.getQuoteRequestStatus({
  quoteRequestId: opened.quote_request_id,
});

// Choose one. Here: the cheapest signed by a settler you accept.
const trustedSettlers = new Set(['did:pkh:eip155:1:0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc']);
let chosen;
for (const quote of batch.quotes ?? []) {
  const check = await verifyFulfillmentQuote(quote);
  if (!check.valid || !trustedSettlers.has(check.signerDID!)) continue;
  const amount = BigInt(quote.fulfillment_quote.source_amount as string);
  if (!chosen || amount < BigInt(chosen.fulfillment_quote.source_amount as string)) {
    chosen = quote;
  }
}
if (!chosen) throw new Error('no quote to award');

// 4. Award it. A key that does not derive the depositor's address throws here.
const { paymentId, response } = await client.awardQuote({
  requestId: 'award-order-1234',
  quoteRequestId: opened.quote_request_id,
  quoteRequest,
  quote: chosen,
  depositorSigner: createSenderSigner('eip155:42161', {
    privateKey: process.env.PRIVATE_KEY!,
    pinnedAddress: depositor,
  }),
});
console.log(paymentId, response.status);
```

From here the payment is tracked like any other, with `getPaymentStatus` or `waitForStatus`. See
[Tracking a payment](../README.md#tracking-a-payment).

### Pin each signer to its key

Pass `pinnedAddress` to `createSenderSigner`, set to the address of the key that signs. That is
`source.account` for `depositorSigner` and `quote_selector` for `selectorSigner`, unless another key
signs for the account. Then pin that key's own address:

- the owner's, for a contract account that accepts the owner's signature under ERC-1271;
- the delegate signer's, for a Stellar payer whose delegate is a separate key.

A signer for any other address then throws instead of signing, and no award is sent: a private key
when you create the signer, a Turnkey wallet when it is asked to sign. `awardQuote` does not catch
every wrong key itself: without the pin, it can send an award the gateway refuses.

### What `awardQuote` checks before it signs

It refuses these before it signs anything:

- a quote that is not for this quote request: its `payment_request_json` must commit this body, and
  its `source.account` must be this body's;
- a quote whose `award_deadline` has passed, unless it carries `awarded_payment_id` (see
  [Retries](#retries));
- for a direct deposit, a `quote_selector` that is the gateway's own, or a gateway that does not
  publish depositRequestHash version 2 for direct deposits, unless the quote carries
  `awarded_payment_id`;
- a quote whose `source_amount` is above the request's `max_source_amount`;
- a quote request that names no `quote_selector`, or a blank one;
- a quote request that names another account as `quote_selector`, when no `selectorSigner` is
  passed;
- a missing `depositorSigner`, unless the quote request declares a direct deposit.

It does not judge the settler, and it signs the quote's `source_amount` and `settler_address` as
given. `verifyFulfillmentQuote` checks that a quote's signature verifies and that `quote_id` is its
hash, and returns the signer's DID as `signerDID`. A valid signature alone says only that some key
signed the quote: compare `signerDID` with the settlers you accept, as the example does. When the
quote request sets `max_source_amount`, no quote above it is signed, so open quote requests with
one.

### Retries

`requestId` is the award's idempotency key, and the nonce of the deposit it signs derives from it.
Re-sending an award with the same `requestId` resolves to the payment the first one made, so a lost
response is safe to retry. It shares one namespace with the `request_id` of `POST /v1/payments`, so
use a value you do not use there, such as an `award-` prefix.

The gateway answers a re-sent award even after the quote's `award_deadline`. To retry then, pass the
quote as `getQuoteRequestStatus` lists it: the awarded quote carries `awarded_payment_id`, and
`awardQuote` skips its deadline check, and for a direct deposit the checks against
`GET /v1/defaults`.

`paymentId` is the id the escrow gives the deposit this call signed, or the direct deposit the payer
funded. It equals `response.payment_id`, except on a retry whose first attempt signed a different
deposit. On Solana and Stellar a retry stamps a fresh `issued_at`, so it signs a different deposit; the gateway then
answers with the first payment, and `response.payment_id` is the one to track.

One quote request is awarded once. After a successful award, awarding another of its quotes is
refused with `409 QUOTE_REQUEST_ALREADY_AWARDED`.

### Funding the deposit yourself

A payer that cannot sign a Permit2 authorization can fund the escrow with `approve` and
`directDeposit`, and still choose a quote first. The award then carries only the reserve. The source
must be an ERC-20 on an EVM chain, and everything from funding to the award has to fit before the
quote's `award_deadline`. A contract account that signs under ERC-1271, such as a Safe, can sign the
deposit and does not need this.

| Step | Call | Who acts |
|---|---|---|
| 1. Open the quote request | `prepareQuoteRequest` with `directDeposit`, then `createQuoteRequest` | you |
| 2. Choose a quote | as above | you |
| 3. Get the deposit to fund, create the selector signer | `prepareQuoteDeposit`, `createSenderSigner` with `pinnedAddress` | you |
| 4. Fund it | `prepareQuoteDeposit` again, then `approve` and `directDeposit`, in one transaction where the wallet can | the payer's wallet |
| 5. Check that the escrow holds the deposit | your RPC | you |
| 6. Award the quote | `awardQuote` with `selectorSigner` | the `quote_selector` |

```typescript
import { Contract } from 'ethers';
import { encodeDirectDepositCalldata } from '@atumlabs/payment-gateway-client';

// 1. Declare the direct deposit, and store the body before you fund anything.
const sourceDefaults = await client.fetchChainDefaults('eip155:4217');
const quoteRequest = await client.prepareQuoteRequest({
  depositor: contractAccount,
  fulfillmentAmount: '100000',
  sourceAsset: `eip155:4217/erc20:${sourceToken}`,
  destinationAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  destinationAsset: 'eip155:42220/erc20:0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
  maxSourceAmount: '101000', // recommended: refuses any quote above it
  requestId: 'quote-order-1234',
  quoteSelector: selectorAddress, // the account that signs the award
  fulfillmentDeadlineSeconds: 3600, // example; funding, the settler's wait and the payout
  directDeposit: { depositNonce: 4711n, fulfill: 'settler' },
  // An escrow with directDeposit, which GET /v1/defaults may not list first.
  resolvedDefaults: { source: { ...sourceDefaults, escrowContract: directDepositEscrow } },
});
const storedQuoteRequest = JSON.stringify(quoteRequest);
const opened = await client.quoteRequests.createQuoteRequest({
  requestBody: quoteRequest,
  wait: true,
});

// 2. Choose a quote as above, then check it and get the deposit, exactly its source_amount.
//    Store the quote as well, and create the award's signer: a key that does not derive
//    selectorAddress throws here. Nothing has moved yet.
const depositParams = {
  quoteRequestId: opened.quote_request_id,
  quoteRequest,
  quote: chosen,
  now: () => Date.now() + 30_000, // example; the time you need to fund and award
};
const { deposit } = await client.prepareQuoteDeposit(depositParams);
const storedQuote = JSON.stringify(chosen);
const selectorSigner = createSenderSigner('eip155:4217', {
  privateKey: process.env.SELECTOR_KEY!,
  pinnedAddress: selectorAddress,
});

// 3. Check the quote again right before funding, then fund it from the payer's account in one
//    transaction, and check that the escrow holds it. sendFromContractAccount is your wallet's
//    own call; it sends the calls as one batch and resolves once the batch is mined.
await client.prepareQuoteDeposit(depositParams); // throws if, by now(), the quote has expired
const escrow = quoteRequest.escrow_contract_address;
await sendFromContractAccount([
  {
    to: deposit.input.token,
    data: erc20.encodeFunctionData('approve', [escrow, deposit.input.amount]),
  },
  { to: escrow, data: encodeDirectDepositCalldata(deposit.input) },
]);
const escrowContract = new Contract(
  escrow,
  ['function getDepositHash(bytes32 depositId) view returns (bytes32)'],
  provider,
);
const isFunded = async () =>
  (await escrowContract.getDepositHash(deposit.depositId)) === deposit.unreservedHash;
const awardBy = Date.parse(chosen.fulfillment_quote.award_deadline as string);
while (!(await isFunded()) && Date.now() < awardBy) {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}
// Again after the last read, which can return after the deadline.
if (Date.now() >= awardBy) {
  throw new Error('the quote expired: see "If the quote expires after you fund"');
}

// 4. Award it before its award_deadline. No depositorSigner: the deposit is already made.
const { response } = await client.awardQuote({
  requestId: 'award-order-1234',
  quoteRequestId: opened.quote_request_id,
  quoteRequest,
  quote: chosen,
  depositId: deposit.depositId, // refuses a quote that names another deposit
  selectorSigner,
});
if (response.payment_id !== deposit.depositId) {
  throw new Error(
    'the gateway named another deposit: refund yours, and do not fund again until the refund lands',
  );
}
console.log(response.status);
```

- **Check the quote's signature before you fund.** `prepareQuoteDeposit` does not check who signed the
  quote: run `verifyFulfillmentQuote` first, as above. Set `maxSourceAmount` to bound what you can be
  asked to deposit.
- **Check that the paying account can call `refundUnreserved`.** Only the account that funded a
  deposit can take it back. A contract account that can only approve and deposit leaves a deposit
  no payment uses locked in the escrow.
- **Account limits are checked at the award, not when you open the quote request.** The per-payment
  limit is checked against the quote request's `max_source_amount` (its `fulfillment_amount` when it
  has none), not the quote's `source_amount`. Keep `max_source_amount` within the paying account's
  limits: an award refused with `403` leaves the funded deposit in the escrow, and sending it again
  does not help.
- **Call `prepareQuoteDeposit` before any money moves.** It makes every check `awardQuote` makes on
  the quote and the deposit, except the `depositId` comparison, and returns no deposit when one
  fails. It also refuses a quote already awarded and a passed `fulfillment_deadline`. It does not
  see the award's `requestId`, signer or `originator`, so have those ready before you fund. Call it
  again right before you fund, as above, because a wallet confirmation can outlast the quote. Send
  `approve` and `directDeposit` in one transaction where the wallet can; otherwise call it again
  between the two.
- **Leave time before you fund.** A quote can expire seconds after you choose it. Pass `now` as a
  later time, as above, to refuse a quote without enough time left to fund and award.
- **Check that the escrow holds the deposit, not only that your transaction was mined.** A contract
  account's transaction can succeed while the call inside it fails. `getDepositHash` returns
  `deposit.unreservedHash` once the deposit exists, and zero before.
- **Award as soon as the deposit is mined, before the quote's `award_deadline`**, for example a
  minute after the settler's bid. Do not wait for finality: the settler decides how long it waits
  before it pays out. If the deadline passes before you send an award, see
  [below](#if-the-quote-expires-after-you-fund).
- **Check that `response.payment_id` is `deposit.depositId`.** Signing again does not change the
  deposit, so the two are always equal. If they differ, the payment does not hold your deposit: take
  it back with `refundUnreserved`. If that reverts because a settler reserved it, do not fund again:
  contact support with the award's `request_id` and `deposit.depositId`.
- **The deposit is exactly the quote's `source_amount`.** Award only a quote with the
  `source_amount` you deposited: another amount names another deposit, which you did not fund. Pass
  `depositId` to `awardQuote`, as above, and it refuses such a quote before it signs anything.
- **`quoteSelector` is required and must be able to sign.** For a contract account without
  ERC-1271, name a key account of yours. A depositor that can sign can name itself. Create its
  signer before you fund, with `pinnedAddress` set to the address of the key that signs for it
  ([Pin each signer to its key](#pin-each-signer-to-its-key)), so a wrong private key throws before
  any money moves. A Turnkey signer checks the pin only when it signs, so check its wallet before you
  fund: `resolveTurnkeyAddresses` returns the wallet's addresses without signing, and its `eip155`
  entry must be the address you pin, ignoring letter case.
- **Leave time for the payout.** `fulfillmentDeadlineSeconds` counts from when you build the quote
  request, so it has to cover choosing, funding and the settler's wait for the source chain as well as the payout.
- **Use a new `depositNonce` for each quote request.** The escrow accepts each nonce once per
  depositing account, so a repeated funding call reverts.
- **The gateway must derive direct deposits at depositRequestHash version 2**, as
  `direct_deposit_request_hash_version` in `GET /v1/defaults` says. Otherwise all three calls throw
  a `DirectDepositError`. A gateway that does not offer direct deposits for quote requests answers
  `createQuoteRequest` with `501`, before you fund anything.

Name an escrow that offers `directDeposit`, as the example does: pass `prepareQuoteRequest` the
source chain's defaults (`fetchChainDefaults`) with that `escrowContract` in
`resolvedDefaults.source`. The escrow `GET /v1/defaults` lists first may not offer it. The deposit
and the award take the escrow from the quote request.

**If you sent an award and got no answer**, do not refund and do not award another quote yet. Read
`getQuoteRequestStatus` first. If a quote carries `awarded_payment_id`, the award was accepted:
retry it with that quote and the same `requestId`, or follow that payment. If none does, send the
same award again, or, once its `award_deadline` has passed, continue with
[If the quote expires after you fund](#if-the-quote-expires-after-you-fund).

#### Depositing and reserving in one transaction

The escrow's `directDepositAndReserve` funds the deposit and reserves it for the chosen quote in one
call, so the awarded settler only has to fulfill. Open the quote request with
`reserve: 'originator'`, which needs `fulfill: 'settler'`, and use `prepareQuoteDepositAndReserve`
in place of `prepareQuoteDeposit`:

```typescript
const quoteRequest = await client.prepareQuoteRequest({
  // ...as above
  directDeposit: { depositNonce: 4711n, fulfill: 'settler', reserve: 'originator' },
});

// Once you have chosen a quote. The selector signs the reserve here; nothing is sent.
const { calls, reserveAuth } = await client.prepareQuoteDepositAndReserve({
  ...depositParams,
  selectorSigner,
});
await sendFromContractAccount(calls); // approve(0), approve(source_amount), directDepositAndReserve

// Award it with the same reserve, before the quote's award_deadline.
const response = await client.quoteRequests.awardQuote({
  requestBody: buildDirectDepositAward({
    requestId: 'award-order-1234',
    quoteRequestId: opened.quote_request_id,
    quoteId: chosen.quote_id,
    reserveAuth,
  }),
});
```

- **The approval, the deposit and the reserve are all exactly the quote's `source_amount`.** Nothing
  comes back from the escrow. `maxSourceAmount` stays optional and only limits which quotes are
  accepted: a quote above it is refused before anything is signed.
- **The deposit is reserved for this quote from the start.** It cannot pay another quote, and
  `refundUnreserved` reverts on it, so the payer cannot take it back alone. Leave enough time to
  award: pass `now` as a later time, as above, and award as soon as the transaction is mined.
- **Award the quote you reserved for, and no other.** The deposit id does not name the quote, so
  `awardQuote` cannot tell another quote with the same `source_amount` apart; the gateway refuses
  that award. With the `award-quote` command, pass the quote's id.
- **Fund it only with these calls.** `prepareQuoteDeposit` also accepts this quote request, but a
  plain `directDeposit` leaves the deposit unreserved, which the award of this quote request does not
  accept. `refundUnreserved` returns a deposit made that way.
- **`getDepositHash` does not return `deposit.unreservedHash` for it**, because the deposit is
  already reserved. Check that the transaction's `directDepositAndReserve` call succeeded instead.
- **The escrow checks the selector's signature in the transaction**, and reverts on a wrong one.

#### If the quote expires after you fund

**If you reserved the deposit yourself** (`reserve: 'originator'`), neither another quote nor
`refundUnreserved` is open to you. Do not fund again. Read `getQuoteRequestStatus`: if a quote carries
`awarded_payment_id`, retry the award with that quote and the same `requestId`. If none does, only a
refund signed by the quote request's `fulfillment_verifier` returns the deposit, and nothing starts
one on its own: contact the gateway's operator with the deposit id. The rest of this section is for a
deposit the settler reserves.

If you have not awarded it, the deposit can pay another open quote of the same quote request only if
its `source_amount` is the same and the quote request's `fulfillment_deadline` has not passed.
Otherwise take the deposit back from the payer's account with the
escrow's `refundUnreserved`, then open a new quote request with a new `depositNonce`, as
[Getting the deposit back](../README.md#funding-the-deposit-yourself) shows. Nothing returns it on
its own. A refund races a settler's reservation, and whichever lands first wins.

**Once an award was accepted**, take the deposit back only after its payment has failed, or once
the quote request's `fulfillment_deadline` has passed and no settler has reserved the deposit
(`getDepositHash` still returns `deposit.unreservedHash`). The quote request stays
awarded, so the deposit cannot pay another of its quotes: take it back, then open a new quote request
with a new `depositNonce`. If `refundUnreserved` reverts because a settler reserved the deposit, do
not fund again: contact support with the `payment_id`. See
[Direct deposits for a quote](idempotency.md#direct-deposits-for-a-quote) for retries.

### Presenting your identity

An award can carry the originator's identity: a presentation of its issuer-signed credentials,
signed by the holder it names, in the
[AwardRequestEnvelope](https://schemas.atum.network/declarations/AwardRequestEnvelope/v1/schema.json)
form. `awardQuote` binds it to the award it signs: its `proof.challenge`
is the award hash of `paymentId` (the deposit this call signed, or the direct deposit the payer
funded), the `quote_id` and the quote's
`settler_address`, so it cannot be presented on another award. On a retry that signs a new deposit,
it binds the new deposit's id, not the `response.payment_id` of the payment the gateway replays. Make the originator with `createAwardOriginator` from
`/signing`, and pass it as `originator`:

```typescript
import {
  createAwardOriginator,
  didForAccount,
  signerFromEthersWallet,
  verificationMethodForAccount,
} from '@atumlabs/payment-gateway-client/signing';

const originator = createAwardOriginator({
  holderVCs: [knownToAtumCredential],
  signer: signerFromEthersWallet(wallet),
  holder: didForAccount('eip155:42161', wallet.address),
  verificationMethod: verificationMethodForAccount('eip155:42161', wallet.address),
  // The environment the gateway you call expects, compared exactly. Take it from that
  // environment's configuration rather than deriving it from the gateway URL.
  domain: envelopeDomainForYourEnvironment,
});

const { paymentId, response } = await client.awardQuote({
  requestId: 'award-order-1234',
  quoteRequestId: opened.quote_request_id,
  quoteRequest,
  quote: chosen,
  depositorSigner: createSenderSigner('eip155:42161', {
    privateKey: process.env.PRIVATE_KEY!,
    pinnedAddress: depositor,
  }),
  originator,
});
```

The holder can be the depositor or another account, such as a payment provider awarding for its
customer; pass the holder's own credentials. The signer is the one
`buildEnvelope` takes (see [The identity envelope](signing.md#the-identity-envelope)): a secp256k1
signer for an EVM or Tron holder, an ed25519 signer such as
`ed25519SignerFromSecretKey(keypair.secretKey)` for a Solana or Stellar holder.
When you call it, `createAwardOriginator` refuses a missing input, a holder that does not match the
envelope schema's `did:pkh` pattern, a signer whose key type the holder's chain does not use, and,
with an ed25519 signer, a `verificationMethod` that is not a well-formed Solana or Stellar `did:pkh`
or that names another chain or key than the holder's, or a credential that is not a JSON object,
or more than 16. It also refuses `extraCredentialContexts`: an award presentation carries only
credentials under contexts this package bundles. Before the deposit is signed, `awardQuote` also
builds the presentation once without signing it, so credentials it cannot carry fail before
anything is signed. Whether
the signer holds the holder's key is checked only by the verifier. The presentation is signed
last, with a fresh `proof.created`: to retry an award later, call `awardQuote` again rather than
re-sending the old body.

## Awarding from the command line

At a terminal, `request-quote` lists the quotes, lets you pick one with the arrow keys, and pays it
in the same run. From a script it prints the quotes and the quote request it sent as JSON, and
`award-quote --from` pays from that output:

```bash
# 1-3. open the quote request and read the quotes; nothing is signed
request-quote 0xF0D07a1c182Bc68a757C641014e0bAE7C4f17640 100000 \
  eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831 \
  0x90F79bf6EB2c4f870365E785982E1f101E93b906 \
  eip155:42220/erc20:0xcebA9300f2b948710d2653dD7B07f33A8B32118C \
  --max-source-amount 101000 > quotes.json

# 4. award the cheapest quote and wait for the payout (at a terminal, you pick it).
#    From a script this needs the quote request to have --max-source-amount.
PRIVATE_KEY=0x... award-quote --from quotes.json --wait

# or award one quote by its quote_id
PRIVATE_KEY=0x... award-quote --from quotes.json <quote_id>
```

With `--from`, the deposit commits the quote request `request-quote` sent, as `awardQuote` does,
and a quote that does not quote it is refused before anything is signed. `award-quote` reads the
quotes from the gateway, so quotes listed after `request-quote` returned can be awarded too. Before
it signs, it checks each quote's settler signature, that its `quote_id` is the quote's hash, and that
the quote request's `settler_requirements` admit its signer. A list entry names the signer on the
source chain, `did:pkh:<source chain>:<address>`, as the gateway compares it.

`request-quote --request-id <id>` run again with the same id, and the same `--credential` and
`--envelope-domain` if the first run had them, recovers the quote request that id opened. The gateway keeps the deadlines of the first attempt, so the output carries those, and
`award-quote --from` pays it as before.

At a terminal, `award-quote <quote_request_id>` awards without a file: you pick the quote with the
arrow keys, or name it as a second argument. It signs the quote request as the chosen quote carries
it in `payment_request_json`, which the gateway checks against the quote request it stored. It
refuses a quote request whose escrow, fulfillment verifier or fulfillment proxy is not the one
`/v1/defaults` lists, which is what `request-quote` sets. From a script it refuses bare ids.

Every award at a terminal asks before it signs. It shows the gateway, what you pay, the escrow and
the receiver in full, and the `fulfillment_deadline` after which an undelivered payment is
refundable. The `Gateway:` line ends with
`⚠ not an Atum gateway; it also chooses who can release the deposit` when it is neither Atum's mainnet
nor testnet gateway. `request-quote` takes the fulfillment verifier, whose signature releases the
deposit, from that gateway's `/v1/defaults`, so check that you trust the gateway before you answer
`y`, even when you know the escrow.

It reads the depositor key as `send-payment` does: `PRIVATE_KEY`, a prompt, or
`--provider turnkey`. One key signs both the deposit and the reserve, so the CLI awards only quote
requests that name the depositor as `quote_selector`, which is what `request-quote` sends. To award
for another account, use `awardQuote` with a `selectorSigner`.

`--credential <file>` adds your identity: the file holds your credential, or an array of them, and
`--envelope-domain` names the environment the presentation is for. The presentation is signed with
`PRIVATE_KEY` as `source.account`, for an EVM, Tron or Solana source. With `--provider turnkey`, or
for a Stellar source, award with `awardQuote` and `createAwardOriginator`. `request-quote` takes the
same two options: the quote request is then signed and presents your credentials too, and an award
it makes at a terminal presents them. An award is judged on its own presentation, so pass them to a
later `award-quote` as well: `--from` from a script, `<quote_request_id>` at a terminal. Each
credential must be about the presenting account: its `credentialSubject` one object whose `id` is
that account's `did:pkh`, as the verifier compares them. One that is not is refused before the key
is read.

Its `--request-id` defaults to `award-<quote_id hex>`, so running the same award again resolves to
the same payment. Exit codes are those of `send-payment`; see
[Exit codes](../README.md#exit-codes). The terminal flow is shown in
[Paying with quotes from the CLI](../README.md#paying-with-quotes-from-the-cli).
