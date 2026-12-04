import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import { GameWalletPanel } from './GameWalletPanel';

/// Instant signing delegates the main wallet's prediction power to Satori's
/// key. While the hub is the token's controller that locks the SATORI where it
/// sits, and the panel says so in four places. On a lock-free chain no wallet
/// is ever locked, so none of the four may speak of it; what is left of turning
/// it off is that the engine takes no prediction from the wallet until the next
/// round.

const GW = '0x1111111111111111111111111111111111111111';
const MAIN = '0x2222222222222222222222222222222222222222';
const ZERO = '0x' + '00'.repeat(20);

let mockSetup: { restrictedTo: string; feeBps: bigint; delegate: string };

jest.mock('../hooks/useWallet', () => ({ useWallet: () => mockWallet }));
jest.mock('../hooks/useContracts', () => ({ useContracts: () => ({ contracts: mockContracts }) }));

const mockWallet = {
  gameWallet: {
    exists: true, unlocked: true, preferred: true, active: true, kind: 'generated',
    address: '0x1111111111111111111111111111111111111111',
    privateKey: '0x' + 'ab'.repeat(32),
    signer: {},
    resetNonces: jest.fn(), create: jest.fn(), importSecret: jest.fn(), unlock: jest.fn(),
    lock: jest.fn(), forget: jest.fn(), setPreferred: jest.fn(),
  },
  provider: { getBalance: async () => BigInt('1000000000000000'), getFeeData: async () => ({}) },
  mainSigner: {},
  mainAddress: '0x2222222222222222222222222222222222222222',
  lastExternalAddress: null,
  chainId: 84532,
  externalWallet: { name: 'MetaMask' },
};
const mockContracts = {
  reads: {
    hub: { allowedDelegator: async () => mockSetup.restrictedTo },
    rewards: {
      effectivePredictorFee: async () => mockSetup.feeBps,
      predictorFeeStored: async () => BigInt(1000),
      predictionDelegateInfo: async () => ({ delegate: mockSetup.delegate }),
    },
  },
};

const settingUp = () => { mockSetup = { restrictedTo: ZERO, feeBps: BigInt(1000), delegate: ZERO }; };
const running = () => { mockSetup = { restrictedTo: MAIN, feeBps: BigInt(0), delegate: GW }; };

/// Rendered, and its read of the chain landed (the gas figure is the tell).
const show = async (lockFree: boolean) => {
  render(<GameWalletPanel lockFree={lockFree} />);
  await screen.findByText('0.00100 ETH');
};

describe('while it is being set up', () => {
  beforeEach(settingUp);

  it('chain locks: says the SATORI locks while instant signing is on', async () => {
    await show(false);
    const list = screen.getByTestId('gw-setup-checklist');
    expect(list).toHaveTextContent('Your SATORI stays in MetaMask throughout (it locks there while instant signing is on');
    expect(list).toHaveTextContent('They lock there until you turn instant signing off, which frees them the next round.');
  });

  it('lock-free: the SATORI stays where it is, and nothing locks', async () => {
    await show(true);
    const list = screen.getByTestId('gw-setup-checklist');
    expect(list).toHaveTextContent('Three one-time steps. Your SATORI stays in MetaMask throughout, and you can turn instant signing off any time.');
    expect(list).toHaveTextContent('It lets Satori predict with your SATORI\'s weight while the tokens stay in MetaMask.');
    // "Lock the key to you", a step of the same list, is about the key.
    expect(list).not.toHaveTextContent(/locks? there|frees them/i);
  });
});

describe('once it is running', () => {
  beforeEach(running);

  const openRemoval = async () => {
    fireEvent.click(await screen.findByTestId('gw-forget-start'));
    return screen.findByTestId('gw-forget-modal');
  };

  it('chain locks: turning it off unlocks the SATORI, and removal says so too', async () => {
    await show(false);
    const off = screen.getByTestId('gw-undelegate');
    expect(off).toHaveTextContent('Turn off & unlock SATORI');
    expect(off).toHaveAttribute('title', 'Unlock your SATORI and end instant signing entirely');
    const modal = await openRemoval();
    expect(modal).toHaveTextContent('you will not be able to predict for about a day while your SATORI unlocks.');
    expect(modal).toHaveTextContent('“Turn off & unlock SATORI” undelegates and leaves the key in place');
  });

  it('lock-free: turning it off is only that, and you predict again next round', async () => {
    await show(true);
    const off = screen.getByTestId('gw-undelegate');
    expect(off).toHaveTextContent(/^Turn off$/);
    expect(off).toHaveAttribute('title', 'End instant signing entirely');
    const modal = await openRemoval();
    expect(modal).toHaveTextContent('you will not be able to predict until the next round.');
    expect(modal).toHaveTextContent('“Turn off” undelegates and leaves the key in place');
    expect(modal).not.toHaveTextContent(/unlock/i);
  });

  it('lock-free: nothing in the running panel speaks of SATORI locking', async () => {
    await show(true);
    // The "Lock" button stays: it is the key's passphrase, a different thing.
    expect(screen.getByTestId('game-wallet-panel')).not.toHaveTextContent(/unlock|locks? there|locked/i);
  });
});
