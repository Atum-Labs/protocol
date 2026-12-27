// What the PreparePaymentResponse description tells a caller to do with message_prehash, checked
// against the prepared responses captured from a gateway: hash a copy that keeps only the domain
// members types.EIP712Domain lists (refusing a non-empty other member), leave EIP712Domain out of
// types for a library that refuses it (ethers), check the hash is `message`, then sign either. The
// hash check proves only that `message` is this typed data's hash, so each field is also checked
// against the caller's own terms and GET /v1/defaults.
import { TypedDataEncoder, Wallet, keccak256, recoverAddress, toUtf8Bytes } from 'ethers';
import {
  hashPermitWitnessTransferFrom,
  PERMIT2_CONTRACT_ADDRESS,
  type ChainDefaults,
} from './index';
import {
  fixtureCase,
  FIXTURE_DEPOSITOR_KEY,
  type FixtureTerms,
} from './test-support/server-prepare-fixtures';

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

/** What the caller compares the typed data with: its own terms and GET /v1/defaults. */
interface Expected {
  terms: FixtureTerms;
  defaults: ChainDefaults;
  fulfillmentDeadline: string;
  depositRequestHashV2: string;
}

/**
 * The checks the description names before signing, one field at a time, against the caller's own
 * terms and GET /v1/defaults for the source chain. Throws on the first field that differs.
 */
function documentedMapping(typed: TypedData, { terms, defaults, ...expected }: Expected): void {
  const check = (field: string, ok: boolean) => {
    if (!ok) throw new Error(`${field} does not match: do not sign`);
  };
  const message = typed.message as {
    permitted: { token: string; amount: string };
    spender: string;
    deadline: string;
    witness: Record<string, string>;
  };
  const [chain, token] = terms.sourceAsset.split('/erc20:');
  check('domain.name', typed.domain.name === 'Permit2');
  check('domain.chainId', BigInt(String(typed.domain.chainId)).toString() === chain!.split(':')[1]);
  check(
    'domain.verifyingContract',
    same(typed.domain.verifyingContract, defaults.permit2Contract ?? PERMIT2_CONTRACT_ADDRESS),
  );
  check('message.permitted.token', same(message.permitted.token, token!));
  check('message.permitted.amount', message.permitted.amount === terms.maxSourceAmount);
  check('message.spender', same(message.spender, defaults.escrowContract));
  const second = Math.floor(Date.parse(expected.fulfillmentDeadline) / 1000);
  const deadline = Number(message.deadline);
  check('message.deadline', deadline >= second && deadline <= second + 60);
  check('message.witness.reserver', same(message.witness.reserver, defaults.quoteSelector));
  check(
    'message.witness.releaser',
    same(message.witness.releaser, defaults.fulfillmentVerifierAccount),
  );
  check(
    'message.witness.destination',
    same(message.witness.destination, `${terms.destinationAsset}@${terms.destinationAccount}`),
  );
  const versions = defaults.depositRequestHashVersions ?? [1];
  const hash = message.witness.depositRequestHash!;
  check(
    'message.witness.depositRequestHash',
    (versions.includes(1) && same(hash, keccak256(toUtf8Bytes(terms.requestId)))) ||
      (versions.includes(2) && same(hash, expected.depositRequestHashV2)),
  );
}

/** EVM addresses, hex hashes and `witness.destination` compare in any letter case. */
const same = (actual: unknown, expected: string) =>
  String(actual).toLowerCase() === expected.toLowerCase();

const withoutDomainType = (typed: TypedData) => {
  const { EIP712Domain: _declared, ...types } = typed.types;
  return types;
};

describe.each(['v1', 'v2'] as const)('a prepared %s request', (version) => {
  let typed: TypedData;
  let message: string;
  let depositor: string;
  let expected: Expected;

  beforeAll(async () => {
    const { response, terms, sourceDefaults, depositRequestHashV2Header } =
      await fixtureCase(version);
    const signed = response.payment_request.sender_auth.signed_messages[0];
    typed = JSON.parse(signed.message_prehash as string) as TypedData;
    message = signed.message;
    depositor = terms.depositor;
    expected = {
      terms,
      defaults: sourceDefaults,
      fulfillmentDeadline: response.payment_request.fulfillment_deadline,
      depositRequestHashV2: depositRequestHashV2Header,
    };
  });

  it("matches every field the description names, from the caller's terms and GET /v1/defaults", () => {
    expect(() => documentedMapping(typed, expected)).not.toThrow();
  });

  it('hashes a swapped spender to its own message, which only the field checks refuse', () => {
    const swapped = { ...typed, message: { ...typed.message, spender: `0x${'5'.repeat(40)}` } };
    const copy = documentedCopy(swapped);
    const swappedMessage = TypedDataEncoder.hash(copy.domain, copy.types, copy.message);
    expect(swappedMessage).not.toBe(message);
    expect(hashPermitWitnessTransferFrom(swapped)).toBe(swappedMessage);
    expect(() => documentedMapping(swapped, expected)).toThrow(/message\.spender/);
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
