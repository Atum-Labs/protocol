// What the PreparePaymentResponse description tells a caller to do with message_prehash, checked
// against the prepared responses captured from a gateway: hash a copy that keeps only the domain
// members types.EIP712Domain lists (refusing a non-empty other member), leave EIP712Domain out of
// types for a library that refuses it (ethers), check the hash is `message`, then sign either.
import { TypedDataEncoder, Wallet, recoverAddress } from 'ethers';
import { hashPermitWitnessTransferFrom } from './index';
import { fixtureCase, FIXTURE_DEPOSITOR_KEY } from './test-support/server-prepare-fixtures';

interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** The copy the description says to hash and sign, in the form ethers takes it. */
function documentedCopy(typed: TypedData): {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  message: Record<string, unknown>;
} {
  const { EIP712Domain: declared, ...types } = typed.types;
  const names = new Set(declared.map((field) => field.name));
  const domain: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(typed.domain)) {
    if (names.has(name)) domain[name] = value;
    else if (value !== '')
      throw new Error(`domain.${name} is not declared and not empty: do not sign`);
  }
  return { domain, types, message: typed.message };
}

const withoutDomainType = (typed: TypedData) => {
  const { EIP712Domain: _declared, ...types } = typed.types;
  return types;
};

describe.each(['v1', 'v2'] as const)('a prepared %s request', (version) => {
  let typed: TypedData;
  let message: string;
  let depositor: string;

  beforeAll(async () => {
    const { response, terms } = await fixtureCase(version);
    const signed = response.payment_request.sender_auth.signed_messages[0];
    typed = JSON.parse(signed.message_prehash as string) as TypedData;
    message = signed.message;
    depositor = terms.depositor;
  });

  it('carries empty domain members that types.EIP712Domain does not list', () => {
    const declared = typed.types.EIP712Domain.map((field) => field.name);
    const undeclared = Object.keys(typed.domain).filter((name) => !declared.includes(name));
    expect(undeclared.length).toBeGreaterThan(0);
    for (const name of undeclared) expect(typed.domain[name]).toBe('');
  });

  it('cannot be hashed by ethers with its empty domain members, and can without them', () => {
    const types = withoutDomainType(typed);
    expect(() => TypedDataEncoder.hash(typed.domain, types, typed.message)).toThrow(/BytesLike/);
    expect(TypedDataEncoder.hash(documentedCopy(typed).domain, types, typed.message)).toBe(message);
  });

  it('cannot be hashed by ethers with EIP712Domain in types, and can without it', () => {
    const { domain } = documentedCopy(typed);
    expect(() => TypedDataEncoder.hash(domain, typed.types, typed.message)).toThrow(/EIP712Domain/);
    expect(TypedDataEncoder.hash(domain, withoutDomainType(typed), typed.message)).toBe(message);
  });

  it('hashes, as the description says, to message and to what the client computes', () => {
    const copy = documentedCopy(typed);
    expect(TypedDataEncoder.hash(copy.domain, copy.types, copy.message)).toBe(message);
    expect(hashPermitWitnessTransferFrom(typed)).toBe(message);
  });

  it("gives ethers' deterministic Wallet the same signature signed as typed data or as the digest, recovering the depositor", async () => {
    const wallet = new Wallet(FIXTURE_DEPOSITOR_KEY);
    const copy = documentedCopy(typed);
    const overTypedData = await wallet.signTypedData(copy.domain, copy.types, copy.message);
    expect(overTypedData).toBe(wallet.signingKey.sign(message).serialized);
    expect(recoverAddress(message, overTypedData)).toBe(depositor);
  });

  it('still hashes to message once the domain carries only its declared members', () => {
    const declared = new Set(typed.types.EIP712Domain.map((field) => field.name));
    const domain = Object.fromEntries(
      Object.entries(typed.domain).filter(([name]) => declared.has(name)),
    );
    const copy = documentedCopy({ ...typed, domain });
    expect(TypedDataEncoder.hash(copy.domain, copy.types, copy.message)).toBe(message);
  });

  it('is not signed when an undeclared domain member is not empty, and the client agrees', () => {
    const tampered = { ...typed, domain: { ...typed.domain, version: '1' } };
    expect(() => documentedCopy(tampered)).toThrow(/do not sign/);
    expect(() => hashPermitWitnessTransferFrom(tampered)).toThrow(/not declared/);
  });

  it('keeps a declared member even when it is empty, as the client does', () => {
    const types = {
      ...typed.types,
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        ...typed.types.EIP712Domain.slice(1),
      ],
    };
    const withDeclaredEmpty = { ...typed, types };
    const copy = documentedCopy(withDeclaredEmpty);
    expect(copy.domain.version).toBe('');
    expect(TypedDataEncoder.hash(copy.domain, copy.types, copy.message)).toBe(
      hashPermitWitnessTransferFrom(withDeclaredEmpty),
    );
  });
});
