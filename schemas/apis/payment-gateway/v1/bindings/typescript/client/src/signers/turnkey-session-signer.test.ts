// createTurnkeySessionSigner loads the Turnkey implementation and discovers the wallet's account on
// first use. The implementation is stubbed here to fail or succeed on demand, and to capture the
// configuration it is given.
jest.mock('./turnkey-impl', () => ({
  turnkeySessionSigner: jest.fn(),
}));

import { createTurnkeySessionSigner } from './index';
import { turnkeySessionSigner } from './turnkey-impl';

const implMock = turnkeySessionSigner as jest.MockedFunction<typeof turnkeySessionSigner>;

const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const cfg = {
  organizationId: 'org',
  walletId: 'wallet',
  apiPublicKey: 'public',
  apiPrivateKey: 'private',
};

function account() {
  return { address: ACCOUNT, signTypedData: jest.fn(async () => '0xsignature') };
}

describe('createTurnkeySessionSigner', () => {
  beforeEach(() => {
    implMock.mockReset();
  });

  // A session token source reuses one signer on every renewal, so a failure kept from the first
  // load would refuse every renewal until the process restarts.
  it('tries the load again after it fails, rather than keeping the failure', async () => {
    implMock
      .mockRejectedValueOnce(new Error('discovery timed out'))
      .mockResolvedValueOnce(account());
    const signer = createTurnkeySessionSigner(cfg);
    await expect(signer.getAddress()).rejects.toThrow('discovery timed out');
    await expect(signer.getAddress()).resolves.toBe(ACCOUNT);
    await expect(signer.signTypedData({}, {}, {})).resolves.toBe('0xsignature');
    expect(implMock).toHaveBeenCalledTimes(2);
  });

  it('loads once while the load succeeds', async () => {
    implMock.mockResolvedValue(account());
    const signer = createTurnkeySessionSigner(cfg);
    await Promise.all([signer.getAddress(), signer.getAddress()]);
    await signer.signTypedData({}, {}, {});
    expect(implMock).toHaveBeenCalledTimes(1);
  });

  // An empty pin is a caller that meant to pin the account and passed nothing (an unset variable),
  // so it is refused before anything loads, as TurnkeySenderSigner refuses it.
  it.each(['', '   '])(
    'refuses an empty pinnedAddress (%j) before anything loads',
    (pinnedAddress) => {
      expect(() => createTurnkeySessionSigner({ ...cfg, pinnedAddress })).toThrow(
        /must be a non-empty address/,
      );
      expect(implMock).not.toHaveBeenCalled();
    },
  );

  it('forwards the pin to the implementation, and no pin when none is given', async () => {
    implMock.mockResolvedValue(account());
    await createTurnkeySessionSigner({ ...cfg, pinnedAddress: ACCOUNT }).getAddress();
    await createTurnkeySessionSigner(cfg).getAddress();
    expect(implMock.mock.calls[0]?.[0]).toMatchObject({ pinnedAddress: ACCOUNT });
    expect(implMock.mock.calls[1]?.[0]).not.toHaveProperty('pinnedAddress');
  });
});
