import React from 'react';
import { render, screen, cleanup } from '@testing-library/react';
import { DelegationTab } from './DelegationTab';

/// "How it works" told a delegator that the tokens lock while delegated and
/// for a day after revoking. True while the hub is the token's controller;
/// on a lock-free chain no wallet is ever locked, and what is left of revoking
/// is that the engine takes no prediction from the wallet until the next round.

const ZERO = '0x' + '00'.repeat(20);

jest.mock('../hooks/useContracts', () => ({ useContracts: () => ({ contracts: mockContracts }) }));
jest.mock('../hooks/useWallet', () => ({ useWallet: () => ({ address: '0x' + '44'.repeat(20) }) }));
jest.mock('../hooks/useGasless', () => ({ useGasless: () => ({ sendOrRelay: async () => null }) }));
jest.mock('../hooks/useClaimDelegation', () => ({
  useClaimDelegation: () => ({ acting: null, checkAuth: async () => null, claimForDelegator: async () => ({ ok: true }) }),
}));

const mockContracts = {
  cached: {
    live: { rewards: {
      predictionDelegateInfo: async () => ({ delegate: ZERO, power: BigInt(0) }),
      claimDelegateInfo: async () => ZERO,
    } },
    round: { rewards: {
      effectivePredictorFee: async () => BigInt(1000),
      predictorFeeStored: async () => BigInt(0),
    } },
  },
};

const howItWorks = async (lockFree: boolean) => {
  render(<DelegationTab lockFree={lockFree} />);
  return screen.findByText(/your tokens stay in your wallet/, { selector: 'li' });
};

it('while the chain locks, says the tokens lock, as before', async () => {
  const li = await howItWorks(false);
  expect(li).toHaveTextContent('your tokens stay in your wallet but lock while delegated.');
  expect(li).toHaveTextContent('One-day lock after revoking.');
});

it('lock-free, says nothing of locking and when you can predict again', async () => {
  const li = await howItWorks(true);
  expect(li).toHaveTextContent('your tokens stay in your wallet. The delegate predicts using your power');
  expect(li).toHaveTextContent('After revoking, you can predict again from the next round.');
  expect(li).not.toHaveTextContent(/lock/i);
});

it('keeps the rest of the sentence in both states', async () => {
  for (const lockFree of [false, true]) {
    const li = await howItWorks(lockFree);
    expect(li).toHaveTextContent('Only your token balance is delegated.');
    cleanup();
  }
});
