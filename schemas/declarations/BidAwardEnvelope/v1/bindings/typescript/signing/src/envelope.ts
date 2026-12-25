/**
 * The declaration @context IRI an AwardRequestEnvelope carries: the originator's presentation on
 * an award. A producer passes it as the VP signer's envelope context URL and supplies the parsed
 * context.jsonld for it, so the envelope canonicalizes offline.
 */
export const AWARD_REQUEST_ENVELOPE_CONTEXT_URL =
  "https://schemas.atum.network/declarations/AwardRequestEnvelope/v1/context.jsonld";

/**
 * The declaration term appended to the envelope's `type` array. The context maps it to an
 * rdf:type, so the signature covers it and a verifier can refuse an envelope of another kind,
 * such as the award authority's BidAwardEnvelope over the same award_hash.
 */
export const AWARD_REQUEST_ENVELOPE_TYPE = "AwardRequestEnvelope";
