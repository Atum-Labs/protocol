// The TypeScript from docs/awarding.md, compiled against the PACKED TARBALL by
// `pnpm run check:publishable` (see publish-guard.config.mjs `consumer.snippetFiles`).
//
// Same contract as readme-snippets.ts: the code we tell customers to write is checked against the
// published types, not against `src/`.
//
// EDIT THIS FILE WHENEVER YOU EDIT A TYPESCRIPT BLOCK IN docs/awarding.md.
//
// It mirrors the block rather than copying it byte for byte: imports are hoisted and the code that
// awaits is wrapped in an exported function. Nothing else should differ.
//
// This file is not part of `src/`, is not in the package `files` allowlist, and ships to nobody.
//
// NOTE: comments are NOT mirrored and are NOT covered by the guard.

import { Contract, Interface, JsonRpcProvider, Wallet } from 'ethers';
import {
  PaymentGatewayClient,
  createSenderSigner,
  encodeDirectDepositCalldata,
  type CreateQuoteRequest,
  type Quote,
} from '@atumlabs/payment-gateway-client';
import {
  createAwardOriginator,
  didForAccount,
  signerFromEthersWallet,
  verificationMethodForAccount,
  verifyFulfillmentQuote,
} from '@atumlabs/payment-gateway-client/signing';

declare const wallet: Wallet;
declare const knownToAtumCredential: unknown;
declare const envelopeDomainForYourEnvironment: string;
declare const contractAccount: string;
declare const selectorAddress: string;
declare const erc20: Interface;
declare const provider: JsonRpcProvider;
declare const sourceToken: string;
declare const directDepositEscrow: string;
declare function sendFromContractAccount(calls: { to: string; data: string }[]): Promise<void>;

// --- Awarding from the SDK -------------------------------------------------------
export async function awardCheapestQuote() {
  const client = new PaymentGatewayClient({
    BASE: 'https://payment-gw.production-testnet.atum.xyz',
  });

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

  const batch = await client.quoteRequests.getQuoteRequestStatus({
    quoteRequestId: opened.quote_request_id,
  });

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
}

// --- Funding the deposit yourself --------------------------------------------------
export async function awardDirectDeposit(client: PaymentGatewayClient, chosen: Quote) {
  const sourceDefaults = await client.fetchChainDefaults('eip155:4217');
  const quoteRequest = await client.prepareQuoteRequest({
    depositor: contractAccount,
    fulfillmentAmount: '100000',
    sourceAsset: `eip155:4217/erc20:${sourceToken}`,
    destinationAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
    destinationAsset: 'eip155:42220/erc20:0xcebA9300f2b948710d2653dD7B07f33A8B32118C',
    maxSourceAmount: '101000',
    requestId: 'quote-order-1234',
    quoteSelector: selectorAddress,
    fulfillmentDeadlineSeconds: 3600,
    directDeposit: { depositNonce: 4711n, fulfill: 'settler' },
    // An escrow with directDeposit, which GET /v1/defaults may not list first.
    resolvedDefaults: { source: { ...sourceDefaults, escrowContract: directDepositEscrow } },
  });
  const storedQuoteRequest = JSON.stringify(quoteRequest);
  const opened = await client.quoteRequests.createQuoteRequest({
    requestBody: quoteRequest,
    wait: true,
  });

  const depositParams = {
    quoteRequestId: opened.quote_request_id,
    quoteRequest,
    quote: chosen,
    now: () => Date.now() + 30_000,
  };
  const { deposit } = await client.prepareQuoteDeposit(depositParams);
  const storedQuote = JSON.stringify(chosen);
  const selectorSigner = createSenderSigner('eip155:4217', {
    privateKey: process.env.SELECTOR_KEY!,
    pinnedAddress: selectorAddress,
  });

  await client.prepareQuoteDeposit(depositParams);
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
  return { storedQuoteRequest, storedQuote };
}

// --- Presenting your identity ------------------------------------------------------
export async function awardWithIdentity(
  client: PaymentGatewayClient,
  depositor: string,
  opened: { quote_request_id: string },
  quoteRequest: CreateQuoteRequest,
  chosen: Quote,
) {
  const originator = createAwardOriginator({
    holderVCs: [knownToAtumCredential],
    signer: signerFromEthersWallet(wallet),
    holder: didForAccount('eip155:42161', wallet.address),
    verificationMethod: verificationMethodForAccount('eip155:42161', wallet.address),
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
  console.log(paymentId, response.status);
}
