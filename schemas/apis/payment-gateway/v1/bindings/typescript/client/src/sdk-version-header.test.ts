import { existsSync, readFileSync, statSync } from 'fs';
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { join, resolve } from 'path';
import { PaymentGatewayClient } from './index';
import { Interceptors } from './generated/core/OpenAPI';
import { SDK_VERSION, SDK_VERSION_HEADER } from './sdk-version-header';
import { PACKAGE_VERSION } from './version';

// What reaches the wire, from a loopback server that records the raw header lines, so a header sent
// twice shows up twice (Node's parsed `headers` would join the values).

const PACKAGE_ROOT = resolve(__dirname, '..');
const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8')) as {
  version: string;
};

// What the gateway logs as a version (atum-core payment-gw/internal/gateway/caller_facts.go,
// sdkVersionPattern): anything else is logged as `invalid`.
const GATEWAY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9.+-]{0,31}$/;

describe('SDK_VERSION', () => {
  it('is the package version the build injects, not a literal of its own', () => {
    expect(SDK_VERSION).toBe(PACKAGE_VERSION);
  });

  it('is a value the gateway logs as a version (at most 32 characters, in its pattern)', () => {
    expect(SDK_VERSION).toMatch(GATEWAY_PATTERN);
    expect(manifest.version).toMatch(GATEWAY_PATTERN);
  });
});

type Seen = { method?: string; url?: string; versions: string[] };

let server: Server;
let baseUrl: string;
let seen: Seen[];

beforeAll((done) => {
  server = createServer((req, res) => {
    const versions: string[] = [];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() === SDK_VERSION_HEADER.toLowerCase()) {
        versions.push(req.rawHeaders[i + 1]);
      }
    }
    seen.push({ method: req.method, url: req.url, versions });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  server.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    done();
  });
});
beforeEach(() => {
  seen = [];
});
afterAll((done) => {
  server.close(done);
});

describe('X-Atum-Sdk-Version on the wire', () => {
  const body = {} as never;
  // Every service method the client exposes, with the arguments it needs to build a request.
  const calls: Array<[string, (c: PaymentGatewayClient) => Promise<unknown>]> = [
    ['payments.submitPayment', (c) => c.payments.submitPayment({ requestBody: body })],
    ['payments.getPaymentStatus', (c) => c.payments.getPaymentStatus({ paymentId: 'p' })],
    ['payments.resolvePayment', (c) => c.payments.resolvePayment({ requestId: 'r' })],
    ['payments.getPaymentTimeline', (c) => c.payments.getPaymentTimeline({ paymentId: 'p' })],
    ['payments.preparePayment', (c) => c.payments.preparePayment({ requestBody: body })],
    ['payments.preparePresentation', (c) => c.payments.preparePresentation({ requestBody: body })],
    [
      'authorizations.authorizePayment',
      (c) => c.authorizations.authorizePayment({ requestBody: body }),
    ],
    [
      'quoteRequests.createQuoteRequest',
      (c) => c.quoteRequests.createQuoteRequest({ requestBody: body }),
    ],
    [
      'quoteRequests.prepareUnsignedQuoteRequest',
      (c) => c.quoteRequests.prepareUnsignedQuoteRequest({ requestBody: body }),
    ],
    [
      'quoteRequests.getQuoteRequestStatus',
      (c) => c.quoteRequests.getQuoteRequestStatus({ quoteRequestId: 'q' }),
    ],
    ['quoteRequests.awardQuote', (c) => c.quoteRequests.awardQuote({ requestBody: body })],
    ['chainDefaults.getDefaults', (c) => c.chainDefaults.getDefaults({})],
    ['health.healthCheck', (c) => c.health.healthCheck()],
  ];

  const client = (extra: ConstructorParameters<typeof PaymentGatewayClient>[0] = {}) =>
    new PaymentGatewayClient({ BASE: baseUrl, timeoutMs: 5_000, ...extra });

  it('covers every service method of the generated client', () => {
    const generated = readFileSync(join(__dirname, 'generated', 'services.gen.ts'), 'utf8');
    const methods = [...generated.matchAll(/^ {4}public (\w+)\(/gm)].map((m) => m[1]);
    expect(methods.sort()).toEqual(calls.map(([name]) => name.split('.')[1]).sort());
  });

  it.each(calls)('%s sends the header once, with the package version', async (_name, call) => {
    await call(client());
    expect(seen).toHaveLength(1);
    expect(seen[0].versions).toEqual([SDK_VERSION]);
  });

  it.each(calls)('%s sends it once with a caller-supplied header set', async (_name, call) => {
    await call(client({ HEADERS: { 'X-Caller': 'a', 'X-Other': 'b' } }));
    expect(seen).toHaveLength(1);
    expect(seen[0].versions).toEqual([SDK_VERSION]);
  });

  it.each(calls)('%s sends it once with a session token source', async (_name, call) => {
    const session = {
      authorize: async () => ({ Authorization: 'Bearer test-token' }),
    };
    await call(client({ session: session as never }));
    expect(seen).toHaveLength(1);
    expect(seen[0].versions).toEqual([SDK_VERSION]);
  });

  it('sends it once next to a caller interceptor, and leaves the caller chain unchanged', async () => {
    const request = new Interceptors<never>();
    request.use((config: never) => config);
    await client({
      interceptors: { request, response: new Interceptors() } as never,
    }).health.healthCheck();
    expect(seen[0].versions).toEqual([SDK_VERSION]);
    expect(request._fns).toHaveLength(1);
  });

  it.each([
    ['same casing', { HEADERS: { [SDK_VERSION_HEADER]: '9.9.9' } }],
    ['other casing', { HEADERS: { 'x-atum-sdk-version': '9.9.9' } }],
  ])('keeps a value the caller sets in HEADERS, once (%s)', async (_label, extra) => {
    await client(extra).health.healthCheck();
    expect(seen[0].versions).toEqual(['9.9.9']);
  });

  // The spec declares the header on these operations, so the generated method takes it as an argument.
  it.each([
    [
      'payments.submitPayment',
      (c: PaymentGatewayClient) =>
        c.payments.submitPayment({ requestBody: body, xAtumSdkVersion: '9.9.9' }),
    ],
    [
      'quoteRequests.createQuoteRequest',
      (c: PaymentGatewayClient) =>
        c.quoteRequests.createQuoteRequest({ requestBody: body, xAtumSdkVersion: '9.9.9' }),
    ],
    [
      'quoteRequests.awardQuote',
      (c: PaymentGatewayClient) =>
        c.quoteRequests.awardQuote({ requestBody: body, xAtumSdkVersion: '9.9.9' }),
    ],
  ])('%s keeps a value passed as xAtumSdkVersion, once', async (_name, call) => {
    await call(client());
    expect(seen[0].versions).toEqual(['9.9.9']);
  });

  it('does not send the header when sendSdkVersion is false', async () => {
    await client({ sendSdkVersion: false }).health.healthCheck();
    expect(seen[0].versions).toEqual([]);
  });

  it('does not change the request otherwise: same method, path and answer', async () => {
    const result = await client().health.healthCheck();
    expect(result).toEqual({});
    expect(seen[0]).toMatchObject({ method: 'GET', url: '/health' });
  });
});

describe('the built client (dist/index.js)', () => {
  // Under ts-jest PACKAGE_VERSION is the sentinel 0.0.0-dev (src/version.ts); tsup injects the
  // real one. Only the build shows that what a customer installs sends package.json's version.
  const DIST = join(PACKAGE_ROOT, 'dist', 'index.js');
  const BUILD_HINT = 'build first: pnpm --filter @atum-labs/payment-gateway-client build';

  it('sends package.json version as X-Atum-Sdk-Version', async () => {
    if (!existsSync(DIST)) throw new Error(`${DIST} is missing: ${BUILD_HINT}`);
    const sources = ['index.ts', 'sdk-version-header.ts', 'version.ts'].map((f) =>
      statSync(join(__dirname, f)),
    );
    if (sources.some((s) => s.mtimeMs > statSync(DIST).mtimeMs)) {
      throw new Error(`src has changed since dist was built: ${BUILD_HINT}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const built = require(DIST) as { PaymentGatewayClient: typeof PaymentGatewayClient };
    await new built.PaymentGatewayClient({ BASE: baseUrl, timeoutMs: 5_000 }).health.healthCheck();
    expect(seen).toHaveLength(1);
    expect(seen[0].versions).toEqual([manifest.version]);
  });
});
