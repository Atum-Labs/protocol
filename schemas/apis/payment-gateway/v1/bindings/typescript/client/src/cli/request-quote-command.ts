/**
 * `request-quote`, run: open a quote request and collect quotes. Opening one signs nothing, unless
 * `--credential` presents the originator's identity on it.
 *
 * At a terminal it lists the quotes, asks which to award, and pays it in the same run. From a
 * script (stdout or stdin not a terminal) it prints the response JSON with the body it sent, without
 * the proof and presentation `--credential` adds; the script awards with `award-quote --from`.
 */

import { readFileSync } from 'fs';
import { DEFAULT_QUOTE_DEADLINE_SECONDS, type PaymentGatewayClient } from '../index';
import { assetChainId } from '../asset-identifier';
import { checkQuoteRequestInputs } from '../request-inputs';
import { createSenderSigner } from '../signers';
import {
  assertCliCanSignIdentity,
  assertCliIdentityPresentable,
  presentOnRequest,
  readCliIdentity,
} from './award-originator';
import { batchQuoteRequest, offerQuotes, type PayOptions } from './pay-quote';
import { promptPrivateKey } from './prompt-private-key';
import { describeDelivery, quotesCarryCredentialsWarning } from './quote-table';
import { generatedRequestId } from './request-id';
import {
  credentialFlags,
  gatewayFlag,
  keepProofNote,
  shellArg,
  type CredentialOptions,
} from './shell-arg';
import type { Terminal } from './terminal';
import { tokenInfos } from './token-amount';

export interface RequestQuoteCommandParams extends PayOptions {
  client: PaymentGatewayClient;
  terminal: Terminal;
  sender: string;
  amount: string;
  sourceAsset: string;
  receiver: string;
  destinationAsset: string;
  requestId?: string;
  requestIdPrefix?: string;
  maxSourceAmount?: string;
  quoteDeadlineSeconds?: number;
  fulfillmentDeadlineSeconds?: number;
  /** Settler DIDs to take quotes from; empty takes any. */
  allowSettlers?: string[];
  /** `false` (`--no-wait`) returns before quotes are collected. */
  collect?: boolean;
  /** A file holding the originator's credential, or an array of them, to present. */
  credential?: string;
  /** The environment the presentation is for, e.g. `did:web:devnet.atum.network`. */
  envelopeDomain?: string;
  readFile?: (path: string) => string;
  /** Where a script's notes go. Defaults to stderr. */
  writeErr?: (line: string) => void;
}

/**
 * Opens the quote request and, at a terminal, offers its quotes. Throws on a refusal before or at
 * the gateway, for the caller to print.
 *
 * @returns the exit code: 0 for a script, else the payment's, or 0 when nothing was paid
 */
export async function runRequestQuote(params: RequestQuoteCommandParams): Promise<number> {
  const { client, terminal, sender, sourceAsset, destinationAsset } = params;
  const writeOut = params.writeOut ?? ((line: string) => console.log(line));
  const writeErr = params.writeErr ?? ((line: string) => console.error(line));

  // request_id is required by the library (no silent auto-gen). A CLI invocation is a
  // distinct one-shot request, so generate an id when --request-id isn't given; pass
  // --request-id <id> to make a re-run recover the SAME quote request (idempotent).
  const resolvedRequestId =
    params.requestId ?? generatedRequestId(params.requestIdPrefix || 'quote-gw-cli');
  // What prepare would refuse without the network, refused first: before a key is read or the
  // gateway is asked anything, so a bad argument never costs the user a secret.
  checkQuoteRequestInputs(
    {
      sourceAsset,
      destinationAsset,
      destinationAccount: params.receiver,
      requestId: resolvedRequestId,
      maxSourceAmount: params.maxSourceAmount,
      fulfillmentAmount: params.amount,
      quoteDeadlineSeconds: params.quoteDeadlineSeconds,
      fulfillmentDeadlineSeconds: params.fulfillmentDeadlineSeconds,
    },
    DEFAULT_QUOTE_DEADLINE_SECONDS,
  );

  // The credential is signed with PRIVATE_KEY as <sender>, so the file, the source chain, the
  // signer and the key itself are all settled before the quote window starts at prepare.
  const identity = readCliIdentity(
    params.credential,
    params.envelopeDomain,
    params.readFile ?? ((path) => readFileSync(path, 'utf8')),
  );
  let privateKey: string | undefined;
  if (identity) {
    const sourceChainId = assetChainId(sourceAsset);
    assertCliCanSignIdentity(sourceChainId.split(':')[0], params.provider ?? 'raw', 'request');
    await assertCliIdentityPresentable(identity, sourceChainId, sender);
    const readKey =
      // `||` not `??`: an empty PRIVATE_KEY="" should still prompt.
      params.readPrivateKey ?? (async () => process.env.PRIVATE_KEY || promptPrivateKey());
    privateKey = await readKey();
    // Pinned, so a key that is not <sender>'s fails here: the gateway checks that the quote
    // request's signer is its source account.
    createSenderSigner(sourceChainId, { provider: 'raw', privateKey, pinnedAddress: sender });
  }

  const allowed = params.allowSettlers ?? [];

  // Read before the quote request is prepared, whose quote window starts then.
  const tokens = terminal.interactive
    ? await tokenInfos(client, [sourceAsset, destinationAsset])
    : undefined;
  const prepared = await client.prepareQuoteRequest({
    depositor: sender,
    fulfillmentAmount: params.amount,
    sourceAsset,
    destinationAccount: params.receiver,
    destinationAsset,
    maxSourceAmount: params.maxSourceAmount,
    requestId: resolvedRequestId,
    quoteDeadlineSeconds: params.quoteDeadlineSeconds,
    fulfillmentDeadlineSeconds: params.fulfillmentDeadlineSeconds,
    settlerRequirements: allowed.length > 0 ? { whitelist: allowed } : undefined,
  });
  const quoteRequest =
    identity && privateKey !== undefined
      ? await presentOnRequest(prepared, privateKey, identity)
      : prepared;
  // How a retry or a later award has to be run: with the same two options, or without them.
  const options: CredentialOptions | undefined =
    identity && params.credential !== undefined
      ? { credential: params.credential, envelopeDomain: identity.domain }
      : undefined;

  // What a printed follow-up command needs besides its ids: the same identity and gateway.
  const followUp = `${credentialFlags(options)}${gatewayFlag(params.gateway)}`;
  // Printed before the quote request is sent, so a reply lost on the way back still leaves the id
  // that recovers it, at a terminal as from a script.
  const recover =
    `request_id: ${resolvedRequestId}  (re-run with --request-id ${shellArg(resolvedRequestId)}` +
    `${followUp} to recover this same quote request${keepProofNote(options)})`;
  if (terminal.interactive) {
    terminal.write(recover);
    terminal.write(`Collecting quotes: ${describeDelivery(quoteRequest, tokens)} …`);
  } else {
    writeErr(JSON.stringify(quoteRequest, null, 2));
    writeErr(recover);
    if (options) {
      // The award is judged on its own proof, so it presents the credential again. Without a cap a
      // script names the quote to award, since nothing else bounds what it pays.
      const quoteId = quoteRequest.max_source_amount === undefined ? ' <quote_id>' : '';
      writeErr(`award it with the same identity: award-quote --from <file>${quoteId}${followUp}`);
    }
  }

  // --no-wait sets collect to false; --wait (paying) and the default both collect first.
  const response = await client.quoteRequests.createQuoteRequest({
    requestBody: quoteRequest,
    wait: params.collect !== false,
  });
  // On a replay the reply's deadlines replace this run's, so the body is rebuilt from the unsigned
  // one: a proof, presentation or @context this run signed would not cover it. award-quote --from
  // reads none of them.
  const recovered = batchQuoteRequest(prepared, response, followUp);
  const batchRequest = recovered === prepared ? quoteRequest : recovered;
  if (batchRequest !== quoteRequest) {
    const note = `Recovered quote request ${response.quote_request_id}, opened earlier with this request_id.`;
    if (terminal.interactive) terminal.write(note);
    else writeErr(note);
  }

  if (!terminal.interactive) {
    // award-quote --from signs this body: this run's fields, with the batch's own deadlines on a
    // replay. Unsigned: a quote binds to the quote request by its payment terms (depositRequestHash
    // v2), which no proof, presentation or @context changes, so the credentials stay off stdout and
    // out of the file a script saves it to.
    writeOut(JSON.stringify({ ...response, quote_request: recovered }, null, 2));
    // The quotes listed beside it carry each settler's copy of the quote request, which the
    // settler signed and so cannot be trimmed; say so when one holds the presentation.
    const warning = quotesCarryCredentialsWarning(
      'quotes' in response ? response.quotes : undefined,
    );
    if (warning) writeErr(warning);
    return 0;
  }
  // Only the paying options: the quote request's own (its request id above all) would otherwise
  // become the award's, and a later award-quote would then miss the award this run made.
  return offerQuotes({
    client,
    terminal,
    quoteRequest: batchRequest,
    response,
    tokens,
    provider: params.provider,
    solanaRpcUrl: params.solanaRpcUrl,
    wait: params.wait,
    waitFor: params.waitFor,
    waitSeconds: params.waitSeconds,
    pollIntervalMs: params.pollIntervalMs,
    writeOut: params.writeOut,
    now: params.now,
    // The award presents the same credential, signed with the key already read.
    identity,
    identityFlags: credentialFlags(options),
    quoteRequestSigned: options !== undefined,
    gateway: params.gateway,
    readPrivateKey: privateKey !== undefined ? async () => privateKey : params.readPrivateKey,
  });
}
