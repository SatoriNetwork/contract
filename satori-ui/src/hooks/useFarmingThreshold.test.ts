import { renderHook, waitFor } from '@testing-library/react';
import { useFarmingThreshold } from './useFarmingThreshold';

/// On a lock-free chain a wallet's balance counts as power only once the token
/// has marked it, at its first prediction or delegation, and from the round
/// after. For that first prediction alone the engine's streak threshold reads
/// the whole balance (SatoriEngine._predictMultipleWithPayloads, `first`), so a
/// wallet not yet marked must be judged on balance plus power or every new
/// player is told, in red, that they hold nothing.

const SATORI = BigInt('1000000000000000000');
let mockPower: bigint;

jest.mock('./useContracts', () => ({
  useContracts: () => ({ contracts: mockContractsValue }),
}));
jest.mock('./useWallet', () => ({ useWallet: () => ({ address: '0x' + '44'.repeat(20) }) }));

const mockContractsValue = {
  cached: {
    round: { satori: { farmingThreshold: async () => BigInt('1000000000000000000') } },
    live: { rewards: { getPredictionPower: async () => mockPower } },
  },
};

async function judged(wallet: Parameters<typeof useFarmingThreshold>[0]) {
  const { result } = renderHook(() => useFarmingThreshold(wallet));
  await waitFor(() => expect(result.current.threshold).toBe(SATORI));
  return result.current;
}

beforeEach(() => { mockPower = BigInt(0); });

test('while the chain locks, power alone is judged, as before', async () => {
  const s = await judged({ lockFree: false, hasParticipated: false, balance: '5.0' });
  expect(s.power).toBe(BigInt(0));
  expect(s.below).toBe(true);
});

test('lock-free and not yet marked: the balance counts with the power', async () => {
  const s = await judged({ lockFree: true, hasParticipated: false, balance: '5.0' });
  expect(s.power).toBe(BigInt(5) * SATORI);
  expect(s.below).toBe(false);
});

test('lock-free and not yet marked, with unclaimed rewards: the two add up', async () => {
  mockPower = SATORI / BigInt(2);
  const s = await judged({ lockFree: true, hasParticipated: false, balance: '0.5' });
  expect(s.power).toBe(SATORI);
  expect(s.below).toBe(false);
});

test('lock-free and not yet marked, but short even so: still below', async () => {
  const s = await judged({ lockFree: true, hasParticipated: false, balance: '0.25' });
  expect(s.power).toBe(SATORI / BigInt(4));
  expect(s.below).toBe(true);
});

test('lock-free and marked: the engine\'s power is the whole answer', async () => {
  const s = await judged({ lockFree: true, hasParticipated: true, balance: '5.0' });
  expect(s.power).toBe(BigInt(0));
  expect(s.below).toBe(true);
});

test('before the dashboard has read the chain, power alone is judged', async () => {
  const s = await judged(null);
  expect(s.power).toBe(BigInt(0));
  expect(s.below).toBe(true);
});
