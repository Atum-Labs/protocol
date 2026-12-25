// GENERATED FILE — DO NOT EDIT.
//
// Written by scripts/gen-pre-context.mjs from
// schemas/declarations/AwardRequestEnvelope/v1/context.jsonld. Run `pnpm run prebuild`
// to regenerate; `pnpm run check:pre-context` fails if it has drifted.

// Deep-frozen at module load. This object is shared by every call, so a caller (or a
// library reaching into it) that mutated it would change what this package SIGNS for the
// rest of the process — silently, because the document still looks right and only the
// signature differs. Freezing makes that mutation fail instead of succeeding quietly.
//
// Consumers that need a mutable copy get one from structuredClone at the point of use;
// the JSON-LD processor is handed a clone for exactly that reason.
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

export const AWARD_REQUEST_ENVELOPE_CONTEXT: Record<string, unknown> = deepFreeze(
  {
    "$comment": "Originator award: the envelope an originator sends as the `presentation` of POST /v1/payments/awards, carrying its own credentials and bound to that award by proof.challenge = award_hash. The term definitions here are byte-identical to those of the BidAwardEnvelope, FulfillmentQuoteEnvelope and PaymentRequestEnvelope declaration contexts EXCEPT the envelope-type term (AwardRequestEnvelope), which is the only thing that distinguishes the envelope kinds once the declaration type is bound into the signed `type` array. In particular it tells an originator's award presentation from the award authority's BidAwardEnvelope over the same award_hash. `verifiableCredential` uses `@container: @graph` so each VC is its own RDF graph: URDNA2015 normalizes graphs order-independently AND deduplicates by node id, so reordering the verifiableCredential array yields the same signature and identical-id VCs collapse.",
    "@context": {
      "@version": 1.1,
      "@protected": true,
      "atum": "https://schemas.atum.network/",
      "xsd": "http://www.w3.org/2001/XMLSchema#",
      "sec": "https://w3id.org/security#",
      "dc": "http://purl.org/dc/terms/",
      "cred": "https://www.w3.org/2018/credentials#",
      "AwardRequestEnvelope": {
        "@id": "atum:AwardRequestEnvelope",
        "@type": "@id"
      },
      "VerifiablePresentation": {
        "@id": "cred:VerifiablePresentation",
        "@type": "@id"
      },
      "VerifiableCredential": {
        "@id": "cred:VerifiableCredential",
        "@type": "@id"
      },
      "version": {
        "@id": "atum:version",
        "@type": "xsd:string"
      },
      "holder": {
        "@id": "cred:holder",
        "@type": "@id"
      },
      "verifiableCredential": {
        "@id": "cred:verifiableCredential",
        "@type": "@id",
        "@container": "@graph"
      },
      "proof": {
        "@id": "sec:proof",
        "@type": "@id",
        "@container": "@graph"
      },
      "jws": {
        "@id": "sec:jws"
      },
      "proofValue": {
        "@id": "sec:proofValue"
      },
      "proofPurpose": {
        "@id": "sec:proofPurpose",
        "@type": "@vocab"
      },
      "verificationMethod": {
        "@id": "sec:verificationMethod",
        "@type": "@id"
      },
      "created": {
        "@id": "dc:created",
        "@type": "xsd:dateTime"
      },
      "challenge": {
        "@id": "sec:challenge"
      },
      "domain": {
        "@id": "sec:domain"
      },
      "authentication": {
        "@id": "sec:authentication",
        "@type": "@id"
      },
      "assertionMethod": {
        "@id": "sec:assertionMethod",
        "@type": "@id"
      }
    }
  },
);
