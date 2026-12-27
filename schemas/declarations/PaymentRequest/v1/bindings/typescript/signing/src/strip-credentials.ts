// The members of a PaymentRequest its own proof does not cover: the credentials, which travel in the
// holder-signed `presentation`. The signers, the verifier and computeRequestHash all hash a request
// without them. Mirror of the credential half of the Go stripDocForHash (sign.go).
//
// `presentation` is attached after the proof is made. The others are deprecated, and the @context
// nested in their credentials cannot be canonicalized inside a PaymentRequest.

// stripCredentials returns doc without them. The transfer authorization in sender_auth stays, its
// signatures included. It does not mutate doc.
export function stripCredentials(doc: Record<string, unknown>): Record<string, unknown> {
  const {
    presentation: _presentation,
    verifiableCredential: _verifiableCredential,
    originator_auth: _originatorAuth,
    ...out
  } = doc;
  const senderAuth = out.sender_auth;
  if (senderAuth && typeof senderAuth === "object" && !Array.isArray(senderAuth)) {
    const { verifiable_credential: _credential, ...rest } = senderAuth as Record<string, unknown>;
    out.sender_auth = rest;
  }
  return out;
}
