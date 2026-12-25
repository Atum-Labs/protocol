import { PaymentGatewayClient } from '../index';
import { defaultGateway } from '../hosts.generated';
import { ApiError } from '../generated/core/ApiError';
import { GatewayTimeoutError } from '../errors';
import { gatewayLine, isNotFound } from './gateway-line';
import { printCliError, type Terminal } from './terminal';

function apiError(status: number, body: unknown = { code: 'X', message: 'y' }): ApiError {
  return new ApiError(
    { method: 'GET', url: '/v1/payments/quote-requests/{quoteRequestId}' },
    {
      url: 'http://gw.test/v1/payments/quote-requests/qr_x',
      ok: false,
      status,
      statusText: '',
      body,
    },
    'generated text',
  );
}

describe('isNotFound', () => {
  it.each<[string, unknown, boolean]>([
    ['a 404', apiError(404), true],
    [
      'an error caused by a 404, as /v1/defaults wraps it',
      new Error('wrapped', { cause: apiError(404) }),
      true,
    ],
    ['a 409', apiError(409), false],
    ['a 502', apiError(502), false],
    ['an error caused by a 409', new Error('wrapped', { cause: apiError(409) }), false],
    ['a timeout', new GatewayTimeoutError('http://gw.test', 5_000), false],
    ['a plain error', new Error('no'), false],
    ['a string', '404', false],
  ])('%s → %s', (_case, error, expected) => {
    expect(isNotFound(error)).toBe(expected);
  });
});

describe('gatewayLine', () => {
  const env = process.env.GATEWAY_URL;
  afterEach(() => {
    if (env === undefined) delete process.env.GATEWAY_URL;
    else process.env.GATEWAY_URL = env;
  });

  it('names the --gateway URL', () => {
    expect(gatewayLine(new PaymentGatewayClient({ BASE: 'http://localhost:8080' }))).toBe(
      'Gateway: http://localhost:8080',
    );
  });

  it('names an empty URL as the same origin, as a timeout does', () => {
    expect(gatewayLine(new PaymentGatewayClient({ BASE: '' }))).toBe('Gateway: (same origin)');
  });

  it('names GATEWAY_URL when no URL is passed', () => {
    process.env.GATEWAY_URL = 'https://gw.example';
    expect(gatewayLine(new PaymentGatewayClient())).toBe('Gateway: https://gw.example');
  });

  it('names the default when neither is set', () => {
    delete process.env.GATEWAY_URL;
    expect(defaultGateway).toMatch(/^https:\/\//);
    expect(gatewayLine(new PaymentGatewayClient())).toBe(`Gateway: ${defaultGateway}`);
  });
});

describe('printCliError', () => {
  let stdout: string[];
  let stderr: string[];
  const terminal = (interactive: boolean): Terminal => ({
    interactive,
    write: (line) => stderr.push(line),
    ask: async () => '',
  });

  beforeEach(() => {
    stdout = [];
    stderr = [];
    jest.spyOn(console, 'log').mockImplementation((line: string) => void stdout.push(line));
  });
  afterEach(() => jest.restoreAllMocks());

  const body = {
    code: 'NOT_FOUND',
    message: 'Quote-request not found, or not owned by the caller.',
  };

  it('names the gateway under a 404 for a person', () => {
    printCliError(apiError(404, body), terminal(true), 'Gateway: http://gw.test');

    expect(stderr).toEqual([
      '\n❌ Error: NOT_FOUND: Quote-request not found, or not owned by the caller.',
      'Gateway: http://gw.test',
    ]);
    expect(stdout).toEqual([]);
  });

  it('names the gateway on stderr under a 404 for a script, and leaves stdout the body', () => {
    printCliError(apiError(404, body), terminal(false), 'Gateway: http://gw.test');

    expect(stdout).toEqual([JSON.stringify(body, null, 2)]);
    expect(stderr).toEqual(['Gateway: http://gw.test']);
  });

  it('names the gateway under an error a 404 caused', () => {
    const error = new Error('Failed to fetch defaults for chain eip155:1: NOT_FOUND', {
      cause: apiError(404),
    });

    printCliError(error, terminal(false), 'Gateway: http://gw.test');

    expect(stderr).toEqual([
      '\n❌ Error: Failed to fetch defaults for chain eip155:1: NOT_FOUND',
      'Gateway: http://gw.test',
    ]);
  });

  it.each([409, 502])('adds nothing under a %s', (status) => {
    const other = { code: 'OTHER', message: 'Not a 404.' };

    printCliError(apiError(status, other), terminal(true), 'Gateway: http://gw.test');

    expect(stderr).toEqual(['\n❌ Error: OTHER: Not a 404.']);
  });
});
