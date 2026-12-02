/**
 * The declaration @context IRI a BidAwardEnvelope carries. A producer passes it as the VP signer's
 * envelope context URL and supplies the parsed context.jsonld for it, so the envelope
 * canonicalizes offline.
 */
export const BID_AWARD_ENVELOPE_CONTEXT_URL =
  "https://schemas.atum.network/declarations/BidAwardEnvelope/v1/context.jsonld";

/**
 * The declaration term appended to the envelope's `type` array. The context maps it to an
 * rdf:type, so the signature covers it and a verifier can refuse an envelope of another kind.
 */
export const BID_AWARD_ENVELOPE_TYPE = "BidAwardEnvelope";
