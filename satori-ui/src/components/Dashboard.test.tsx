import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { Dashboard } from './Dashboard';
import type { DashboardData } from '../hooks/useDashboard';

/// What the dashboard says of locking and of power. No wallet is ever locked,
/// so there is no lock row: its old default, "Unlocked · Ready to predict",
/// would be false for a wallet whose prediction power is delegated, which
/// cannot predict itself.

let mockBalancePending = false;
jest.mock('../hooks/useFarmingThreshold', () => ({
  useFarmingThreshold: () => ({ threshold: null, power: null, below: false, balancePending: mockBalancePending }),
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

const show = (over: Partial<DashboardData> = {}) =>
  render(<Dashboard data={{ ...base, ...over }} onClaim={() => {}} claiming={false} claimError={null} claimSuccess={false} />);

const powerTip = () => {
  fireEvent.click(within(screen.getByTestId('dash-power')).getByRole('button', { name: 'More info' }));
  return screen.getByRole('tooltip');
};

describe('the dashboard says nothing of locking', () => {
  it('has no lock row', () => {
    show();
    expect(screen.queryByText('Lock status')).toBeNull();
    expect(screen.queryByTestId('dash-lock')).toBeNull();
    expect(screen.getByTestId('dashboard')).not.toHaveTextContent(/lock/i);
  });

  it('does not tell a delegated wallet it is ready to predict', () => {
    show(delegated);
    expect(screen.getByTestId('dashboard')).not.toHaveTextContent(/Ready to predict/);
    expect(screen.getByTestId('delegation-section')).toHaveTextContent('Predictions delegated to');
  });
});

describe('a balance that is not in its wallet\'s power yet', () => {
  const LINE = 'Your balance counts from the round after your first prediction.';

  it('one line says when it starts to count, through the round of that prediction', () => {
    mockBalancePending = true;
    show({ hasParticipated: true, predictionPower: '0.0' });
    expect(powerTip()).toHaveTextContent(LINE);
  });

  it('counted: nothing to add', () => {
    mockBalancePending = false;
    show({ hasParticipated: true });
    expect(powerTip()).not.toHaveTextContent(LINE);
  });
});
