# AtumEscrowPayload (v1)

The `PAYMENT-SIGNATURE` credential body for the `atum-escrow` x402 scheme — a v2
`PaymentPayload` whose `accepted` echoes the selected 402 requirement and whose
`payload.paymentRequest` is the signed payment request.

The inner `paymentRequest` conforms to the canonical `PaymentRequest` declaration
(`declarations/PaymentRequest/v1`); this schema constrains only the fields the
facilitator checks (`source`, `destination`, amounts, deadlines and the
`sender_auth`) plus the core shape of the optional `presentation`, and stays
permissive about the rest, so a full payment request validates without being
restated here.

## Credentials (`presentation`)

`payload.paymentRequest.presentation` is optional. It carries the payer's
credentials as a **PaymentRequestEnvelope**: a holder-signed W3C Verifiable
Presentation that holds one or more issuer-signed credentials about the payer and
conforms to `declarations/PaymentRequestEnvelope/v1`. Its `proof.challenge` is the
request's `request_hash` (the content hash of the whole request) and its
`proof.domain` names the environment, so a presentation belongs to one request.
Its `holder` must be the account that signed the payment request's own `proof`,
and its `type` must contain `PaymentRequestEnvelope`.

`/verify` checks only its shape. `/settle` submits it with the payment, where it
is verified as on `POST /v1/payments` and identifies the originator in place of
the resource server's own credentials. A presentation on an unsigned request, or
on one another account signed, does not verify, so attach one only when its
holder signed the request.

`schema.json` is the source of truth; `example.json` is validated against it.
