const ALG_ECDH_ES_A256KW = 'ECDH-ES+A256KW';
const ENC_A256GCM = 'A256GCM';

const ATUM_HEADERS = ['atum_payment_id', 'atum_quote_hash', 'atum_authorization_digest'] as const;

/**
 * Validates pinned JWE compact serialization for encrypted_signature. Mirrors
 * bindings/go/jweprofile.ValidateEncryptedSignatureProfile.
 */
export function validateEncryptedSignatureProfile(jwe: string): void {
  const trimmed = jwe.trim();
  if (trimmed === '') {
    throw new Error('encrypted signature is empty');
  }
  const parts = trimmed.split('.');
  if (parts.length !== 5) {
    throw new Error(`JWE compact serialization must have five segments, got ${parts.length}`);
  }
  for (let i = 0; i < parts.length; i++) {
    if (parts[i] === '') {
      throw new Error(`JWE segment ${i} is empty`);
    }
    try {
      Buffer.from(parts[i], 'base64url');
    } catch {
      throw new Error(`JWE segment ${i} is not valid base64url`);
    }
  }
  let header: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch (err) {
    throw new Error(`JWE protected header is not JSON: ${(err as Error).message}`);
  }
  if (header.alg !== ALG_ECDH_ES_A256KW) {
    throw new Error(`JWE alg must be "${ALG_ECDH_ES_A256KW}", got ${JSON.stringify(header.alg)}`);
  }
  if (header.enc !== ENC_A256GCM) {
    throw new Error(`JWE enc must be "${ENC_A256GCM}", got ${JSON.stringify(header.enc)}`);
  }
  validateEphemeralKey(header.epk);
  if (header.recipients !== undefined) {
    if (!Array.isArray(header.recipients) || header.recipients.length !== 1) {
      throw new Error(`JWE must have exactly one recipient, got ${Array.isArray(header.recipients) ? header.recipients.length : 'non-array'}`);
    }
  }
  for (const name of ATUM_HEADERS) {
    const value = header[name];
    if (typeof value !== 'string' || value === '') {
      throw new Error(`JWE protected header ${name} must be a non-empty string`);
    }
  }
}

function validateEphemeralKey(epk: unknown): void {
  if (!epk || typeof epk !== 'object' || Array.isArray(epk)) {
    throw new Error('JWE protected header missing ephemeral public key (epk)');
  }
  const jwk = epk as Record<string, unknown>;
  if (jwk.kty !== 'OKP') {
    throw new Error(`JWE epk kty must be OKP, got ${JSON.stringify(jwk.kty)}`);
  }
  if (jwk.crv !== 'X25519') {
    throw new Error(`JWE epk crv must be X25519, got ${JSON.stringify(jwk.crv)}`);
  }
  if (typeof jwk.x !== 'string') {
    throw new Error('JWE epk x must be a string');
  }
  let decoded: Buffer;
  try {
    decoded = Buffer.from(jwk.x, 'base64url');
  } catch {
    throw new Error('JWE epk x is not valid base64url');
  }
  if (decoded.length !== 32) {
    throw new Error(`JWE epk x must decode to 32 bytes, got ${decoded.length}`);
  }
}