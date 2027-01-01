import {
  buildDirectDepositAndReserveBatch,
  encodeDirectDepositAndReserveCalldata,
} from '@atum-labs/evm-escrow-encoding';
import type { DirectDepositAndReserveInput } from '@atum-labs/evm-escrow-encoding';
import type { DirectDeposit, ReserveMessageInput } from '@atum-labs/payment-request-sender-auth';
import { originatorReserves } from './direct-deposit-request';
import type { AwardRequest, CreateQuoteRequest, ReserveAuth } from './generated/types.gen';
import { signReserveAuth } from './reserve-auth';
import type { SenderSigner } from './signers/types';

/** The reserve and the calls that fund a quote's deposit and reserve it in one transaction. */
export interface DirectDepositAndReserveCalls {
  /** The selector's signature over the chosen quote, for the award body. */
  reserveAuth: ReserveAuth;
  /** The escrow call's argument, as the escrow takes it. */
  input: DirectDepositAndReserveInput;
  /** The escrow's `directDepositAndReserve(input)` calldata, selector 0x31dba09e. */
  calldata: string;
  /**
   * The three calls the depositor sends, in order, as one batch where the wallet can:
   * approve(escrow, 0), approve(escrow, source_amount), escrow.directDepositAndReserve(input).
   */
  calls: { to: string; data: string }[];
}

/** Refuses a quote request whose deposit the payer does not reserve itself. */
export function assertOriginatorReserves(quoteRequest: CreateQuoteRequest): void {
  if (!originatorReserves(quoteRequest)) {
    throw new Error(
      'payment-gateway-client: prepareQuoteDepositAndReserve needs a quote request prepared with ' +
        "directDeposit.reserve 'originator': the settler reserves this deposit, so fund it with " +
        'prepareQuoteDeposit',
    );
  }
}

/**
 * Signs the reserve of a deposit and encodes the calls that fund and reserve it. The deposit, the
 * approval and the reserve are all for `reserve.sourceAmount`, so the escrow has nothing to return.
 */
export async function signDirectDepositAndReserve(
  deposit: DirectDeposit,
  reserve: ReserveMessageInput,
  signer: SenderSigner,
): Promise<DirectDepositAndReserveCalls> {
  const reserveAuth = await signReserveAuth(reserve, signer);
  const input: DirectDepositAndReserveInput = {
    deposit: {
      token: deposit.input.token,
      amount: deposit.input.amount.toString(),
      nonce: deposit.input.nonce.toString(),
      depositWitness: { ...deposit.input.depositWitness },
    },
    reserveWitness: {
      depositId: deposit.depositId,
      quoteHash: reserve.quoteHash,
      settler: reserve.settler,
      sourceAmount: deposit.input.amount.toString(),
    },
    reserveSignature: reserveAuth.signature,
  };
  return {
    reserveAuth,
    input,
    calldata: encodeDirectDepositAndReserveCalldata(input),
    calls: buildDirectDepositAndReserveBatch(reserve.escrowContract, input),
  };
}

/**
 * The award body for a quote whose deposit the payer funded and reserved: the reserve already
 * signed, and no `sender_auth`, because the deposit is on chain. `awardQuote` builds the same award
 * and has the selector sign the reserve again.
 */
export function buildDirectDepositAward(params: {
  requestId: string;
  quoteRequestId: string;
  quoteId: string;
  reserveAuth: ReserveAuth;
}): AwardRequest {
  return {
    request_id: params.requestId,
    quote_request_id: params.quoteRequestId,
    quote_id: params.quoteId,
    reserve_auth: params.reserveAuth,
  };
}
