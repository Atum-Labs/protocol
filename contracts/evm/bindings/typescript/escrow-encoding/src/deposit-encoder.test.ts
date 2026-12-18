import { describe, it, expect } from 'vitest';
import { keccak256, toUtf8Bytes, verifyTypedData, Wallet } from 'ethers';
import {
  createPermitWitnessTransferFromPrehashWithDestination,
  hashPermitWitnessTransferFrom,
  PERMIT2_CONTRACT_ADDRESS,
  permitTypedDataForSigning,
} from './deposit-encoder';
import { PERMIT_WITNESS_TYPES_WITH_DESTINATION } from './permit-types';

// Oracle: the digest the Go encoder's DigestWithDestination produces for the same inputs, pinned by
// TestDepositWithDestinationGolden in ../../go/encoding/deposit_witness_v2_test.go.
const ORACLE = {
  chainId: 1,
  verifyingContract: PERMIT2_CONTRACT_ADDRESS,
  token: '0x5615dEB798BB3E4dFa0139dFa1b3D433Cc23b72f',
  amount: '1000000000000000000000',
  spender: '0x41AD713827f11837f06C065e9cd0Bb56CE1e06a0',
  nonce: 1n,
  deadline: 1770395075n,
  depositRequestHash: keccak256(toUtf8Bytes('req-golden')),
  destination:
    'eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913@0xc0ffee254729296a45a3885639ac7e10f9d54979',
  reserver: '0x9139213bE0cF31C8B1bD609f1d953605e20bD2Cb',
  releaser: '0x83743f550bcdb5bE905766E2E3CB9a86c6823cC9',
  expectedDigest: '0x3eba91739f468207bafeebfba019e10750b13dc5ad645a53d391bb8e778e8ff6',
};

describe('createPermitWitnessTransferFromPrehashWithDestination + hashPermitWitnessTransferFrom', () => {
  it('matches the Go encoder digest', () => {
    const prehash = createPermitWitnessTransferFromPrehashWithDestination(ORACLE);
    expect(hashPermitWitnessTransferFrom(prehash)).toBe(ORACLE.expectedDigest);
  });

  it('serializes chainId as a lowercase hex string', () => {
    const prehash = createPermitWitnessTransferFromPrehashWithDestination({
      ...ORACLE,
      chainId: 8453,
    });
    expect(prehash.domain.chainId).toBe('0x2105');
  });

  it('keeps the serialized key order', () => {
    const prehash = createPermitWitnessTransferFromPrehashWithDestination(ORACLE);
    expect(Object.keys(prehash)).toEqual(['types', 'primaryType', 'domain', 'message']);
    expect(Object.keys(prehash.message.witness)).toEqual([
      'depositRequestHash',
      'destination',
      'reserver',
      'releaser',
    ]);
  });

  it('uses the shared witness types and omits an explicit EIP712Domain', () => {
    const prehash = createPermitWitnessTransferFromPrehashWithDestination(ORACLE);
    expect(prehash.types).toBe(PERMIT_WITNESS_TYPES_WITH_DESTINATION);
    expect('EIP712Domain' in prehash.types).toBe(false);
  });

  it('stringifies numeric fields as decimal strings', () => {
    const prehash = createPermitWitnessTransferFromPrehashWithDestination(ORACLE);
    expect(prehash.message.nonce).toBe('1');
    expect(prehash.message.deadline).toBe('1770395075');
    expect(prehash.message.permitted.amount).toBe('1000000000000000000000');
  });

  it('is sensitive to the chain id and to every byte of the destination', () => {
    const base = hashPermitWitnessTransferFrom(
      createPermitWitnessTransferFromPrehashWithDestination(ORACLE),
    );
    const otherChain = hashPermitWitnessTransferFrom(
      createPermitWitnessTransferFromPrehashWithDestination({ ...ORACLE, chainId: 137 }),
    );
    const otherDestination = hashPermitWitnessTransferFrom(
      createPermitWitnessTransferFromPrehashWithDestination({
        ...ORACLE,
        destination: ORACLE.destination.toUpperCase(),
      }),
    );
    expect(otherChain).not.toBe(base);
    expect(otherDestination).not.toBe(base);
  });
});

// Typed data and digests a payment gateway built (POST /v1/payments/prepare, Go). go-ethereum writes
// every domain member, so `version` and `salt` arrive as empty strings that EIP712Domain does not
// declare; the digest is the Go encoder's, which leaves empty members out.
const GATEWAY_PERMITS: Array<[string, string, string]> = [
  [
    'v1',
    '{"types":{"DepositWitness":[{"name":"depositRequestHash","type":"bytes32"},{"name":"destination","type":"string"},{"name":"reserver","type":"address"},{"name":"releaser","type":"address"}],"EIP712Domain":[{"name":"name","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],"PermitWitnessTransferFrom":[{"name":"permitted","type":"TokenPermissions"},{"name":"spender","type":"address"},{"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint256"},{"name":"witness","type":"DepositWitness"}],"TokenPermissions":[{"name":"token","type":"address"},{"name":"amount","type":"uint256"}]},"primaryType":"PermitWitnessTransferFrom","domain":{"name":"Permit2","version":"","chainId":"0x2105","verifyingContract":"0x000000000022D473030F116dDEE9F6B43aC78BA3","salt":""},"message":{"deadline":"1796828344","nonce":"111478397302647274345507999110292059274449872243681998446268007665224120643351","permitted":{"amount":"1020000","token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"},"spender":"0x1111111111111111111111111111111111111111","witness":{"depositRequestHash":"0x75bead7145eb8156966fadd08297c93691912d29450f9116f5a688f064f07c92","destination":"eip155:42161/erc20:0xaf88d065e77c8cc2239327c5edb3a432268e5831@0x70997970c51812dc3a010c7d01b50e0d17dc79c8","releaser":"0x4444444444444444444444444444444444444444","reserver":"0x3333333333333333333333333333333333333333"}}}',
    '0x4f91c7edc2ff89bcf62b1e653db6f3860bb92ea38ecfc5601f8f97a1384cbc84',
  ],
  [
    'v2',
    '{"types":{"DepositWitness":[{"name":"depositRequestHash","type":"bytes32"},{"name":"destination","type":"string"},{"name":"reserver","type":"address"},{"name":"releaser","type":"address"}],"EIP712Domain":[{"name":"name","type":"string"},{"name":"chainId","type":"uint256"},{"name":"verifyingContract","type":"address"}],"PermitWitnessTransferFrom":[{"name":"permitted","type":"TokenPermissions"},{"name":"spender","type":"address"},{"name":"nonce","type":"uint256"},{"name":"deadline","type":"uint256"},{"name":"witness","type":"DepositWitness"}],"TokenPermissions":[{"name":"token","type":"address"},{"name":"amount","type":"uint256"}]},"primaryType":"PermitWitnessTransferFrom","domain":{"name":"Permit2","version":"","chainId":"0x2105","verifyingContract":"0x000000000022D473030F116dDEE9F6B43aC78BA3","salt":""},"message":{"deadline":"1796828344","nonce":"19188393991493337708759707137047081174072667985493481987970832809664537205534","permitted":{"amount":"1020000","token":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"},"spender":"0x1111111111111111111111111111111111111111","witness":{"depositRequestHash":"0x23075900c766b313a887178597c852626bb6f1ac3454340ddae3b300a7a63bd5","destination":"eip155:42161/erc20:0xaf88d065e77c8cc2239327c5edb3a432268e5831@0x70997970c51812dc3a010c7d01b50e0d17dc79c8","releaser":"0x4444444444444444444444444444444444444444","reserver":"0x3333333333333333333333333333333333333333"}}}',
    '0x05d7aea3175a5651a08ee69578e4149adf2142019e15ef5f94301c56358c900d',
  ],
];

describe('hashPermitWitnessTransferFrom on typed data a gateway built', () => {
  it.each(GATEWAY_PERMITS)("hashes the %s permit to the gateway's digest", (_, prehash, digest) => {
    expect(hashPermitWitnessTransferFrom(JSON.parse(prehash))).toBe(digest);
  });

  it('refuses a domain member EIP712Domain does not declare unless it is empty', () => {
    const typedData = JSON.parse(GATEWAY_PERMITS[0]![1]);
    typedData.domain.version = '1';
    expect(() => hashPermitWitnessTransferFrom(typedData)).toThrow(
      'domain.version is not declared in types.EIP712Domain',
    );
  });

  // signTypedData takes no EIP712Domain in types and hashes every domain member it is given, so the
  // typed data a gateway built goes to a signer in this form.
  it.each(GATEWAY_PERMITS)(
    'gives a signer the %s permit in a form ethers signs',
    async (_, prehash) => {
      const wallet = Wallet.createRandom();
      const { domain, types, message } = permitTypedDataForSigning(JSON.parse(prehash));
      expect(types).not.toHaveProperty('EIP712Domain');
      const signature = await wallet.signTypedData(domain, types, message);
      expect(verifyTypedData(domain, types, message, signature)).toBe(wallet.address);
    },
  );
});
