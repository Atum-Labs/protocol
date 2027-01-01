#!/usr/bin/env node

import { Command, Option } from 'commander';
import {
  PaymentGatewayClient,
  DEFAULT_QUOTE_DEADLINE_SECONDS,
  DEFAULT_FULFILLMENT_DEADLINE_SECONDS,
} from '../index';
import { DEFAULT_WAIT_SECONDS } from '../payment-tracking';
import { EXIT_ERROR } from './payment-outcome';
import { parseSeconds } from './parse-seconds';
import { attributeNameOf } from './option-groups';
import { runRequestQuote } from './request-quote-command';
import { printCliError, processTerminal } from './terminal';
import { gatewayLine } from './gateway-line';
import { chosenGateway, gatewayLeftOutNote } from './shell-arg';
import { runCli } from './run-cli';
import { PACKAGE_VERSION } from '../version';
import { loadCliEnv } from './load-env';
import { exitAfterFlush } from './exit-after-flush';

// Load an optional .env from the working directory before anything reads the
// environment. CLI-only: see load-env.ts for why the SDK must not do this.
loadCliEnv();

/**
 * `request-quote` — open a quote request and collect quotes. The options and the refusal of paying
 * flags from a script are here; the run is runRequestQuote (request-quote-command.ts).
 */

function collect(value: string, previous: string[]): string[] {
  return previous.concat([value]);
}

/** Options that only act on paying, which happens only at a terminal. */
const PAY_OPTIONS = ['--provider', '--wait', '--wait-for', '--wait-seconds', '--solana-rpc-url'];

const program = new Command();

program
  .name('request-quote')
  .description(
    [
      'Open a quote request on the Atum Payment Gateway and collect quotes. Opening one signs nothing,',
      '  unless --credential presents your identity on it.',
      '',
      '  At a terminal it lists the quotes, asks which to award, and pays it in the same run.',
      '  From a script it prints the quotes and the quote request it sent as JSON (without the',
      '  proof and presentation --credential adds), and stops;',
      '  award one with award-quote --from.',
    ].join('\n'),
  )
  .version(PACKAGE_VERSION)
  .argument('<sender>', 'Depositor / originator address (e.g., 0xF0D0...) — the source account')
  .argument(
    '<amount>',
    "Amount the receiver gets, in the destination token's smallest units (e.g. 100000 for 0.10 USDC)",
  )
  .argument('<sourceAsset>', 'Source asset in CAIP-19 format')
  .argument('<receiver>', 'Destination account address')
  .argument('<destinationAsset>', 'Destination asset in CAIP-19 format')
  .option(
    '--gateway <url>',
    'Payment gateway URL (overrides GATEWAY_URL env; default: production-testnet)',
  )
  .option(
    '--request-id <id>',
    'Idempotency key. Re-run with the SAME id to recover one quote request — it resolves to the original instead of opening a second. Omitted, an id is generated and printed, which makes every bare re-run a SEPARATE quote request. Keep --credential and --envelope-domain as in the first run: with another proof, or none, it is a different request.',
  )
  .option('--request-id-prefix <prefix>', 'Custom request ID prefix (default: quote-gw-cli)')
  .option(
    '--max-source-amount <amount>',
    'Cap on what to spend from source (smallest units); quotes above it are filtered',
  )
  .option(
    '--quote-deadline-seconds <n>',
    `Collection window length in seconds (default: ${DEFAULT_QUOTE_DEADLINE_SECONDS})`,
    parseSeconds('--quote-deadline-seconds'),
  )
  .option(
    '--fulfillment-deadline-seconds <n>',
    `Seconds until the payout must be mined; pass more for large payments (default: ${DEFAULT_FULFILLMENT_DEADLINE_SECONDS})`,
    parseSeconds('--fulfillment-deadline-seconds'),
  )
  .option(
    '--allow-settler <did>',
    'Only take quotes from this settler DID (repeatable)',
    collect,
    [],
  )
  .addOption(new Option('--whitelistSettler <did>').argParser(collect).default([]).hideHelp())
  .addOption(
    new Option(
      '--provider <provider>',
      'Paying at a terminal: signing provider (default: raw)',
    ).choices(['raw', 'turnkey']),
  )
  .option(
    '--wait',
    'Paying at a terminal: keep checking the payment until its payout is on chain (finalizing) or it fails',
  )
  // After --wait: declared first, --no-wait would default wait to true.
  .option(
    '--no-wait',
    'Return the quote_request_id at once, before quotes are collected; list them later with quote-status',
  )
  .addOption(
    new Option(
      '--wait-for <state>',
      'Paying at a terminal: what --wait waits for, finalizing (default) or completed. Implies --wait',
    )
      .choices(['finalizing', 'completed'])
      .implies({ wait: true }),
  )
  .option(
    '--wait-seconds <n>',
    `Paying at a terminal: how long --wait keeps checking (default: ${DEFAULT_WAIT_SECONDS})`,
    parseSeconds('--wait-seconds'),
  )
  .option(
    '--solana-rpc-url <url>',
    'Paying at a terminal: Solana RPC used to read the cluster clock for issued_at (falls back to SOLANA_RPC_URL)',
  )
  .option(
    '--credential <file>',
    'A JSON file holding your credential, or an array of them. The quote request is signed as a document and carries a presentation of them bound to it, both with PRIVATE_KEY as <sender> (EVM, Tron, Solana); an award made at a terminal presents them too. Needs --envelope-domain. A retry with the same --request-id must keep both options as in the first run',
  )
  .option(
    '--envelope-domain <did>',
    'The environment the presentation is for, e.g. did:web:devnet.atum.network',
  )
  .addHelpText(
    'after',
    `
CAIP-19 Examples:
  EVM ERC20:   eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831
  Tron TRC20:  tron:shasta/trc20:TG3XXyExBkPp9nzdajDZsozEu4BkaSJozs
  Solana SPL:  solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v

At a terminal: pick a quote with ↑/↓ and Enter, confirm the gateway, what you pay and the escrow,
and pay it in one run. Signing as send-payment: PRIVATE_KEY (or prompted securely if unset), or
--provider turnkey with the TURNKEY_* variables.

  request-quote <sender> <amount> <sourceAsset> <receiver> <destinationAsset> --max-source-amount <cap> --wait

From a script: the response JSON on stdout, plus quote_request, the body it sent without the
proof and presentation --credential adds, which award-quote --from does not need. Nothing is
signed, unless --credential is given; then the request JSON on stderr includes your credentials,
so keep stderr out of shared logs. quote_request on stdout carries none, but a listed quote's own
copy of the quote request can, and a warning on stderr says so. Award the cheapest quote (this
needs --max-source-amount), or one quote_id, from that output:

  request-quote <sender> <amount> <sourceAsset> <receiver> <destinationAsset> --max-source-amount <cap> > quotes.json
  award-quote --from quotes.json [quote_id]

Identity (optional):
  --credential cred.json --envelope-domain did:web:<env>.atum.network
               the quote request is signed as a document and presents your credentials, both
               with PRIVATE_KEY as <sender>, so opening one needs the key. At a terminal the
               award presents them too. From a script, award with the same two options:
               award-quote --from quotes.json --credential cred.json --envelope-domain <did>

Amounts you pass are in each token's smallest units, as the API carries them. At a terminal,
amounts are also shown as tokens (0.1 USDC) where the gateway lists the token.`,
  )
  .action(async (sender, amount, sourceAsset, receiver, destinationAsset, options) => {
    const terminal = processTerminal();
    const client = new PaymentGatewayClient({ BASE: options.gateway });
    const gatewayNote = gatewayLeftOutNote(options.gateway, client.request.config.BASE);
    if (gatewayNote) console.error(gatewayNote);
    try {
      if (!terminal.interactive) {
        // Typed flags only: --wait-for implies --wait, and --no-wait sets wait to false.
        const given = PAY_OPTIONS.filter((flag) => {
          const name = attributeNameOf(flag);
          return program.getOptionValueSource(name) === 'cli' && options[name] !== false;
        });
        if (given.length) {
          throw new Error(
            `${given.join(', ')} ${given.length === 1 ? 'acts' : 'act'} on paying, which ` +
              'request-quote does only at a terminal. From a script, pay with award-quote --from.',
          );
        }
      }

      return exitAfterFlush(
        await runRequestQuote({
          client,
          terminal,
          sender,
          amount,
          sourceAsset,
          receiver,
          destinationAsset,
          requestId: options.requestId,
          requestIdPrefix: options.requestIdPrefix,
          maxSourceAmount: options.maxSourceAmount,
          quoteDeadlineSeconds: options.quoteDeadlineSeconds,
          fulfillmentDeadlineSeconds: options.fulfillmentDeadlineSeconds,
          allowSettlers: [...options.allowSettler, ...options.whitelistSettler],
          collect: options.wait !== false,
          credential: options.credential,
          envelopeDomain: options.envelopeDomain,
          provider: options.provider,
          solanaRpcUrl: options.solanaRpcUrl,
          gateway: chosenGateway(options.gateway, client.request.config.BASE),
          wait: options.wait === true,
          waitFor: options.waitFor,
          waitSeconds: options.waitSeconds,
        }),
      );
    } catch (error) {
      printCliError(error, terminal, gatewayLine(client));
      return exitAfterFlush(EXIT_ERROR);
    }
  });

runCli(program);
