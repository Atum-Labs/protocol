import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import catalog from '../../../../../../error/v1/catalog.json';
import { ApiError, PaymentGatewayClient } from './index';

// A gateway that does not prepare for a source chain answers 501 with a catalog code that names
// the fallback. The client puts a gateway error's own code and message in the ApiError, so the
// spec's text for the 501 is what a caller reads only when the body is not a gateway error, such
// as a proxy's page. That text names the code, so it has to be the code the catalog lists.
let next: { status: number; body: string; contentType: string };

const catalogEntries = Object.values(
  (catalog as { entries: Record<string, { public_code: string; http_status: number }> }).entries,
);

describe('501 from a prepare endpoint', () => {
  let server: Server;
  let baseUrl: string;

  beforeAll((done) => {
    server = createServer((_req, res) => {
      res.writeHead(next.status, { 'content-type': next.contentType });
      res.end(next.body);
    });
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      done();
    });
  });

  afterAll((done) => {
    server.close(done);
  });

  function respondWith(body: unknown, contentType: string): PaymentGatewayClient {
    next = {
      status: 501,
      body: typeof body === 'string' ? body : JSON.stringify(body),
      contentType,
    };
    return new PaymentGatewayClient({ BASE: baseUrl, timeoutMs: 5_000 });
  }

  async function caught(call: Promise<unknown>): Promise<ApiError> {
    const error = await call.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }

  // Route, the catalog code it answers, the schema of the body to build instead, and the call.
  type Endpoint = [string, string, string, (client: PaymentGatewayClient) => Promise<unknown>];

  const endpoints: Endpoint[] = [
    [
      'POST /v1/payments/prepare',
      'PREPARE_PAYMENT_UNAVAILABLE_FOR_CHAIN',
      'PaymentRequest',
      (client) => client.payments.preparePayment({ requestBody: {} as never }),
    ],
    [
      'POST /v1/payments/prepare/presentation',
      'PREPARE_PRESENTATION_NOT_SUPPORTED',
      'PaymentRequestEnvelope',
      (client) => client.payments.preparePresentation({ requestBody: {} as never }),
    ],
    [
      'POST /v1/payments/quote-requests/prepare',
      'PREPARE_QUOTE_REQUEST_UNAVAILABLE_FOR_CHAIN',
      'CreateQuoteRequest',
      (client) => client.quoteRequests.prepareUnsignedQuoteRequest({ requestBody: {} as never }),
    ],
  ];

  describe.each(endpoints)('%s', (_endpoint, code, schema, call) => {
    it('names its catalog code when the body is not a gateway error', async () => {
      const error = await caught(call(respondWith('Not Implemented', 'text/plain')));

      expect(error.status).toBe(501);
      expect(error.message).toContain(`\`${code}\``);
    });

    it('names the schema to build', async () => {
      const error = await caught(call(respondWith('Not Implemented', 'text/plain')));

      expect(error.message).toContain(`\`${schema}\``);
    });

    // An older gateway may answer the first two prepare calls' 501 with NOT_IMPLEMENTED, whose own
    // message says to contact support, so their text names that code too. No gateway that has the
    // presentation call answers it that way.
    it('names the NOT_IMPLEMENTED fallback only where a gateway may answer it', async () => {
      const error = await caught(call(respondWith('Not Implemented', 'text/plain')));

      expect(error.message.includes('`NOT_IMPLEMENTED`')).toBe(
        code !== 'PREPARE_PRESENTATION_NOT_SUPPORTED',
      );
    });

    it('names a catalog code whose status is 501', () => {
      expect(catalogEntries).toContainEqual(
        expect.objectContaining({ public_code: code, http_status: 501 }),
      );
    });

    it("is the gateway's code and message when the body is a gateway error", async () => {
      const error = await caught(
        call(
          respondWith(
            { code: 'NOT_IMPLEMENTED', message: 'This endpoint is not available.' },
            'application/json',
          ),
        ),
      );

      expect(error.message).toBe('NOT_IMPLEMENTED: This endpoint is not available.');
    });
  });
});
