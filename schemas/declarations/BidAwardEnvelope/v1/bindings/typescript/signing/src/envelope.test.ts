import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { AWARD_REQUEST_ENVELOPE_CONTEXT_URL, AWARD_REQUEST_ENVELOPE_TYPE } from './envelope.js';

// This package's v1/ is four levels up from src/: src -> signing -> typescript -> bindings -> v1.
// The AwardRequestEnvelope declaration is its sibling.
const v1 = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../../../../../AwardRequestEnvelope/v1',
);
const readJSON = (name: string) => JSON.parse(readFileSync(resolve(v1, name), 'utf8'));

describe('AwardRequestEnvelope constants', () => {
  it('the context URL is the one the schema requires', () => {
    const schema = readJSON('schema.json');
    const required = schema.properties['@context'].allOf.map(
      (rule: { contains: { const: string } }) => rule.contains.const,
    );
    expect(required).toContain(AWARD_REQUEST_ENVELOPE_CONTEXT_URL);
    expect(schema.$id).toBe(
      AWARD_REQUEST_ENVELOPE_CONTEXT_URL.replace('context.jsonld', 'schema.json'),
    );
  });

  it('the type is a term the context maps to an rdf:type', () => {
    const term = readJSON('context.jsonld')['@context'][AWARD_REQUEST_ENVELOPE_TYPE];
    expect(term).toEqual({ '@id': `atum:${AWARD_REQUEST_ENVELOPE_TYPE}`, '@type': '@id' });
  });

  it.each(['BidAwardEnvelope', 'FulfillmentQuoteEnvelope', 'PaymentRequestEnvelope'])(
    'the context defines every other term as the %s context does',
    (other) => {
      const terms = (declaration: string, type: string) => {
        const context = {
          ...JSON.parse(
            readFileSync(resolve(v1, '../..', declaration, 'v1/context.jsonld'), 'utf8'),
          )['@context'],
        };
        expect(context).toHaveProperty(type);
        delete context[type];
        return context;
      };
      expect(terms('AwardRequestEnvelope', AWARD_REQUEST_ENVELOPE_TYPE)).toEqual(
        terms(other, other),
      );
    },
  );
});
