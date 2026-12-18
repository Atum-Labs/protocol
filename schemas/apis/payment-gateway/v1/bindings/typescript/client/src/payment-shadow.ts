// The compatibility headers a client may send with a payment request: which library built the body,
// and the depositRequestHash v2 it computed over it. They never change how the payment is processed.

import {
  depositRequestHashShadowOf,
  type DepositRequestHashShadow,
} from '@atum-labs/payment-request-sender-auth';
import type { CancelablePromise } from './generated/core/CancelablePromise';
import { PaymentsService } from './generated/services.gen';
import type {
  SubmitPaymentRequest,
  SubmitPaymentData,
  SubmitPaymentResponse,
} from './generated/types.gen';

export type { DepositRequestHashShadow };

/**
 * The `X-Atum-Producer` and `X-Atum-Deposit-Request-Hash-V2` parameters of `payments.submitPayment`
 * for a shadow. Used for compatibility diagnostics only; they never change how the payment is
 * processed. Spread them into the call:
 * `client.payments.submitPayment({ requestBody, ...submitPaymentShadow(shadow) })`.
 *
 * @param shadow - what `depositRequestHashShadowOf` returns for the body as posted, or the shadow an
 *   x402 facilitator or MPP server hands its submitter. Absent names none, so a
 *   `PaymentGatewayClient` sends its own (`sdk-ts`); `null` sends neither header, for a body whose
 *   producer cannot vouch for a v2 and must not be counted as this SDK's.
 */
export function submitPaymentShadow(
  shadow: DepositRequestHashShadow | null | undefined,
): Pick<SubmitPaymentData, 'xAtumProducer' | 'xAtumDepositRequestHashV2'> {
  if (shadow === undefined) return {};
  // Present but unset: the client sends no headers of its own for it.
  if (shadow === null) return { xAtumProducer: undefined };
  return {
    xAtumProducer: shadow.producer,
    ...(shadow.depositRequestHashV2 !== undefined && {
      xAtumDepositRequestHashV2: shadow.depositRequestHashV2,
    }),
  };
}

/** The shadow this SDK sends with a payment request, as `sdk-ts`. */
export function sdkPaymentShadow(paymentRequest: SubmitPaymentRequest): DepositRequestHashShadow {
  return depositRequestHashShadowOf(JSON.stringify(paymentRequest), 'sdk-ts');
}

/**
 * The shadow of a payment request the gateway prepared (`POST /v1/payments/prepare`), as
 * `prepare`: the producer that built it, whoever signs and submits it. It carries the
 * `X-Atum-Deposit-Request-Hash-V2` the gateway sent with the prepared request, so the gateway
 * compares its prepare output with what it receives, and only the producer when the response came
 * without one, which the gateway reads as a body version 2 cannot hash. When the response was not
 * seen it is `null`, which `submitPaymentShadow` sends as neither header: the producer alone would
 * report a refusal that never happened, and the SDK's own shadow would name the wrong producer.
 *
 * @param prepared - what `preparePaymentOnServer` returned, or the header value kept from it:
 *   a string, `null` for a response without one, or absent when the response was not seen.
 */
export function serverPreparedPaymentShadow(prepared: {
  depositRequestHashV2?: string | null;
}): DepositRequestHashShadow | null {
  if (prepared.depositRequestHashV2 === undefined) return null;
  return {
    producer: 'prepare',
    ...(prepared.depositRequestHashV2 !== null && {
      depositRequestHashV2: prepared.depositRequestHashV2,
    }),
  };
}

/**
 * The `payments` service of a `PaymentGatewayClient`. `submitPayment` adds this SDK's shadow
 * ({@link sdkPaymentShadow}) to a call that has no `xAtumProducer` key, so every payment the SDK
 * submits carries both headers. A call that has the key, such as an x402 facilitator or MPP server
 * forwarding its own shadow, or `submitPaymentShadow(null)` setting it unset, is sent as given.
 */
export class ShadowingPaymentsService extends PaymentsService {
  override submitPayment(data: SubmitPaymentData): CancelablePromise<SubmitPaymentResponse> {
    if ('xAtumProducer' in data) return super.submitPayment(data);
    let shadow: DepositRequestHashShadow | undefined;
    try {
      shadow = sdkPaymentShadow(data.requestBody);
    } catch {
      // A body that does not serialize fails in the request below, as it did without the headers.
    }
    return super.submitPayment({ ...data, ...submitPaymentShadow(shadow) });
  }
}
