// createSenderSigner lowercases the CAIP-2 namespace before handing it to the Turnkey signer,
// whose impl switches on that prefix and refuses a namespace it does not recognize. The prefix is
// only observable at sign time, so the lazily loaded impl is stubbed to capture what it receives.
jest.mock('./turnkey-impl', () => ({
  turnkeySign: jest.fn(async () => ({ signature: '0xsignature' })),
  resolveSenderAddresses: jest.fn(),
}));

import { createSenderSigner, resolveTurnkeyAddresses } from './index';
import { resolveSenderAddresses, turnkeySign } from './turnkey-impl';

const turnkeySignMock = turnkeySign as jest.MockedFunction<typeof turnkeySign>;

const cfg = {
  provider: 'turnkey' as const,
  organizationId: 'org',
  walletId: 'wallet',
  apiPublicKey: 'public',
  apiPrivateKey: 'private',
};

describe('createSenderSigner Turnkey chain prefix', () => {
  beforeEach(() => {
    turnkeySignMock.mockClear();
  });

  it.each([
    ['EIP155:42161', 'eip155'],
    ['SOLANA:mainnet', 'solana'],
    // A mixed-case namespace is the spelling a whole-string case check would let through.
    ['Eip155:42161', 'eip155'],
    ['tron:shasta', 'tron'],
  ])('%s reaches the Turnkey impl as %s', async (sourceChainId, expected) => {
    const signer = createSenderSigner(sourceChainId, cfg);

    await signer.sign({ message: '0xab', signature: '' });

    expect(turnkeySignMock.mock.calls[0]![0]).toBe(expected);
  });
});

describe('resolveTurnkeyAddresses', () => {
  it('returns the first account of each chain family, the one a Turnkey signer signs with', async () => {
    jest.mocked(resolveSenderAddresses).mockResolvedValue([
      { addressFormat: 'ADDRESS_FORMAT_ETHEREUM', address: '0xfirst' },
      { addressFormat: 'ADDRESS_FORMAT_TRON', address: 'Tfirst' },
      { addressFormat: 'ADDRESS_FORMAT_ETHEREUM', address: '0xsecond' },
    ]);

    await expect(resolveTurnkeyAddresses(cfg)).resolves.toEqual({
      eip155: '0xfirst',
      tron: 'Tfirst',
    });
  });
});
