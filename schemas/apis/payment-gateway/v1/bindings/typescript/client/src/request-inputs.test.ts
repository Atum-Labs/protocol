// The input checks the CLI runs before it asks for a key: the gateway's amount bounds, at the edge.
import { checkPaymentRequestInputs, checkQuoteRequestInputs } from './request-inputs';

const EVM = {
  sourceAsset: 'eip155:42161/erc20:0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
  destinationAsset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  destinationAccount: '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
  requestId: 'request-inputs-test',
  maxSourceAmount: '100000',
  fulfillmentAmount: '98000',
};
const SOLANA_DESTINATION = {
  destinationAsset:
    'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1/token:EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  destinationAccount: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM',
};

describe.each([
  ['a quote request', (p: typeof EVM) => checkQuoteRequestInputs(p, 3)],
  ['a payment request', (p: typeof EVM) => checkPaymentRequestInputs(p, 3)],
])('the amount bounds, for %s', (_l, check) => {
  it('takes a fulfillment amount of 10^30 and refuses one more', () => {
    expect(() => check({ ...EVM, fulfillmentAmount: (10n ** 30n).toString() })).not.toThrow();
    expect(() => check({ ...EVM, fulfillmentAmount: (10n ** 30n + 1n).toString() })).toThrow(
      'is more than the gateway accepts (10^30)',
    );
  });

  it('takes 2^64 - 1 for a Solana destination and refuses 2^64', () => {
    const solana = { ...EVM, ...SOLANA_DESTINATION };
    expect(() =>
      check({ ...solana, fulfillmentAmount: (2n ** 64n - 1n).toString() }),
    ).not.toThrow();
    expect(() => check({ ...solana, fulfillmentAmount: (2n ** 64n).toString() })).toThrow(
      '2^64 - 1 for a Solana destination',
    );
  });

  it('takes a cap of 2^256 - 1 and refuses 2^256', () => {
    expect(() => check({ ...EVM, maxSourceAmount: (2n ** 256n - 1n).toString() })).not.toThrow();
    expect(() => check({ ...EVM, maxSourceAmount: (2n ** 256n).toString() })).toThrow(
      'maxSourceAmount',
    );
  });
});
