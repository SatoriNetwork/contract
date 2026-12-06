import React from 'react';
import { render, screen } from '@testing-library/react';
import { DelegationTab } from './DelegationTab';

/// "How it works" once told a delegator that the tokens lock while delegated
/// and for a day after revoking. No wallet is ever locked: what is left of
/// revoking is that the engine takes no prediction from the wallet until the
/// next round.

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

const howItWorks = async () => {
  render(<DelegationTab />);
  return screen.findByText(/your tokens stay in your wallet/, { selector: 'li' });
};

it('says nothing of locking, and when you can predict again', async () => {
  const li = await howItWorks();
  expect(li).toHaveTextContent('your tokens stay in your wallet. The delegate predicts using your power');
  expect(li).toHaveTextContent('After revoking, you can predict again from the next round.');
  expect(li).not.toHaveTextContent(/lock/i);
});

it('keeps the rest of the sentence', async () => {
  const li = await howItWorks();
  expect(li).toHaveTextContent('Only your token balance is delegated.');
});

it('a claim delegation is not described by a lock it never had', async () => {
  await howItWorks();
  const li = screen.getByText(/pure authorization/, { selector: 'li' });
  expect(li).toHaveTextContent('the delegate can trigger your claim and pick the recipient. They can\'t predict or vote on your behalf.');
});
