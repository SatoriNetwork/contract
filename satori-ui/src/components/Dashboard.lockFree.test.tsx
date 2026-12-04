import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { Dashboard } from './Dashboard';
import type { DashboardData } from '../hooks/useDashboard';

/// What the dashboard says of locking and of power, on a chain that still
/// locks and on a lock-free one. The lock row is as it was while the chain
/// locks. Lock-free there is nothing to report in it, and its old default,
/// "Unlocked · Ready to predict", would be false for a wallet whose prediction
/// power is delegated: that wallet cannot predict itself.

jest.mock('../hooks/useFarmingThreshold', () => ({
  useFarmingThreshold: () => ({ threshold: null, power: null, below: false }),
}));
jest.mock('../hooks/useDeploymentRound', () => ({
  useDeploymentRound: () => 20000,
  formatElapsedRound: (r: number) => String(r),
}));
jest.mock('../hooks/useGasBalance', () => ({
  useGasBalance: () => ({ wei: null, rounds: null }),
  gasToneClass: () => '',
}));
jest.mock('./InviteLinkCard', () => ({ InviteLinkCard: () => null }));

const ROUND = 20790;
const DELEGATE = '0x' + '55'.repeat(20);
const ZERO = '0x' + '00'.repeat(20);

const base: DashboardData = {
  balance: '5.0',
  claimable: '0.0',
  lockedUntil: 0,
  lockFree: false,
  revokedThisRound: false,
  hasParticipated: false,
  currentRound: ROUND,
  hasPredictedToday: false,
  predictionPower: '5.0',
  streaks: [],
  barByStream: {},
  recentPredictions: [],
  delegateAddress: ZERO,
  hasDelegated: false,
  hasPredictionDelegate: false,
  delegatorClaimReminder: false,
};
const delegated = { delegateAddress: DELEGATE, hasDelegated: true, hasPredictionDelegate: true };

const show = (over: Partial<DashboardData>) =>
  render(<Dashboard data={{ ...base, ...over }} onClaim={() => {}} claiming={false} claimError={null} claimSuccess={false} />);

const powerTip = () => {
  fireEvent.click(within(screen.getByTestId('dash-power')).getByRole('button', { name: 'More info' }));
  return screen.getByRole('tooltip');
};

describe('while the chain locks, the lock row is as it was', () => {
  it('reads unlocked and ready for a free wallet', () => {
    show({ lockFree: false });
    expect(screen.getByText('Lock status')).toBeInTheDocument();
    expect(screen.getByTestId('dash-lock')).toHaveTextContent('Unlocked · Ready to predict');
  });

  it('reads locked while delegated', () => {
    show({ lockFree: false, lockedUntil: 16777215, ...delegated });
    expect(screen.getByTestId('dash-lock')).toHaveTextContent('Locked · While delegated');
  });

  it('counts the days left after a revocation', () => {
    show({ lockFree: false, lockedUntil: ROUND + 1 });
    expect(screen.getByTestId('dash-lock')).toHaveTextContent('Locked · ~2 days left');
  });
});

describe('lock-free, the dashboard says nothing of locking', () => {
  it('has no lock row', () => {
    show({ lockFree: true });
    expect(screen.queryByText('Lock status')).toBeNull();
    expect(screen.queryByTestId('dash-lock')).toBeNull();
    expect(screen.getByTestId('dashboard')).not.toHaveTextContent(/lock/i);
  });

  it('does not tell a delegated wallet it is ready to predict', () => {
    show({ lockFree: true, ...delegated });
    expect(screen.getByTestId('dashboard')).not.toHaveTextContent(/Ready to predict/);
    expect(screen.getByTestId('delegation-section')).toHaveTextContent('Predictions delegated to');
  });
});

describe('the balance of a wallet the token has not marked yet', () => {
  const LINE = 'Your balance counts from the round after your first prediction.';

  it('lock-free: one line says when it starts to count', () => {
    show({ lockFree: true, hasParticipated: false, predictionPower: '0.0' });
    expect(powerTip()).toHaveTextContent(LINE);
  });

  it('lock-free and marked: nothing to add', () => {
    show({ lockFree: true, hasParticipated: true });
    expect(powerTip()).not.toHaveTextContent(LINE);
  });

  it('while the chain locks: the balance counts at once, so nothing to add', () => {
    show({ lockFree: false, hasParticipated: false });
    expect(powerTip()).not.toHaveTextContent(LINE);
  });
});
