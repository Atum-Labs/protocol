import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { ApiError, PaymentGatewayClient, getErrorResponse } from './index';

// A status is shared by several codes, so the spec's text for it cannot say which one the gateway
// answered. A real loopback server, so the body crosses the wire and the generated client parses it.
let next: { status: number; body: string; contentType: string };

describe('ApiError message', () => {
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

  function respondWith(
    status: number,
    body: unknown,
    contentType = 'application/json',
  ): PaymentGatewayClient {
    next = {
      status,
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

  const quoteNotFound = {
    code: 'QUOTE_NOT_FOUND',
    message: 'The quote request holds no quote with this quote_id.',
    request_id: 'req_123',
  };

  it("is the gateway's code and message", async () => {
    const client = respondWith(404, quoteNotFound);

    const error = await caught(client.quoteRequests.awardQuote({ requestBody: {} as never }));

    expect(error.message).toBe(
      'QUOTE_NOT_FOUND: The quote request holds no quote with this quote_id.',
    );
    expect(getErrorResponse(error)?.code).toBe('QUOTE_NOT_FOUND');
  });

  it('keeps the error otherwise as the generated client threw it', async () => {
    const client = respondWith(404, quoteNotFound);

    const error = await caught(client.quoteRequests.awardQuote({ requestBody: {} as never }));

    expect(error.name).toBe('ApiError');
    expect(error.status).toBe(404);
    expect(error.body).toEqual(quoteNotFound);
    expect(error.url).toBe(`${baseUrl}/v1/payments/awards`);
  });

  it('is what an uncaught error prints', async () => {
    const client = respondWith(404, quoteNotFound);

    const error = await caught(client.quoteRequests.awardQuote({ requestBody: {} as never }));

    expect(error.stack?.split('\n')[0]).toBe(
      'ApiError: QUOTE_NOT_FOUND: The quote request holds no quote with this quote_id.',
    );
  });

  it('names the code for every status, not only 404', async () => {
    const client = respondWith(409, {
      code: 'IDEMPOTENCY_TERMS_MISMATCH',
      message: 'The request_id was already used with different terms.',
    });

    const error = await caught(client.payments.submitPayment({ requestBody: {} as never }));

    expect(error.message).toBe(
      'IDEMPOTENCY_TERMS_MISMATCH: The request_id was already used with different terms.',
    );
  });

  describe('keeps the generated text when the body is not a gateway error', () => {
    // The spec's text for a 404 from the quote-request status endpoint.
    const generated = 'Quote-request not found, or not owned by the caller.';

    it.each([
      ['plain text', 'not found', 'text/plain'],
      ['only a code', { code: 'NOT_FOUND' }, 'application/json'],
      ['a blank message', { code: 'NOT_FOUND', message: '  ' }, 'application/json'],
      ['a blank code', { code: ' ', message: 'Quote-request not found.' }, 'application/json'],
    ])('%s', async (_case, body, contentType) => {
      const client = respondWith(404, body, contentType);

      const error = await caught(
        client.quoteRequests.getQuoteRequestStatus({ quoteRequestId: 'qr_x' }),
      );

      expect(error.message).toBe(generated);
      expect(error.status).toBe(404);
    });
  });
});
