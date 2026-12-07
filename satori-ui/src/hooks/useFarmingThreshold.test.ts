import { renderHook, waitFor } from '@testing-library/react';
import { useFarmingThreshold } from './useFarmingThreshold';

/// A wallet's balance counts as power only once the token has marked it, at
/// its first prediction or delegation, and from the round after. For that
/// first prediction alone the engine's streak threshold reads the whole balance
/// (SatoriEngine._predictMultipleWithPayloads, `first`), so a wallet not yet
/// marked must be judged on balance plus power or every new player is told, in
/// red, that they hold nothing.

const SATORI = BigInt('1000000000000000000');
const ROUND = 20796;
let mockPower: bigint;
let mockMarked: { round: number | null } | null;
/// A wallet a test: the hook remembers, across its mounts, which it has watched.
let mockAddress: string;
let wallets = 0;
const nextWallet = () => '0x' + String(++wallets).padStart(40, '0');

jest.mock('./useContracts', () => ({
  useContracts: () => ({ contracts: mockContractsValue }),
}));
jest.mock('./useWallet', () => ({ useWallet: () => ({ address: mockAddress }) }));
jest.mock('../utils/indexerClient', () => ({ indexerParticipated: async () => mockMarked }));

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

beforeEach(() => { mockPower = BigInt(0); mockMarked = null; mockAddress = nextWallet(); });

test('not yet marked: the balance counts with the power', async () => {
  const s = await judged({ currentRound: ROUND, hasParticipated: false, balance: '5.0' });
  expect(s.power).toBe(BigInt(5) * SATORI);
  expect(s.below).toBe(false);
});

test('not yet marked, with unclaimed rewards: the two add up', async () => {
  mockPower = SATORI / BigInt(2);
  const s = await judged({ currentRound: ROUND, hasParticipated: false, balance: '0.5' });
  expect(s.power).toBe(SATORI);
  expect(s.below).toBe(false);
});

test('not yet marked, but short even so: still below', async () => {
  const s = await judged({ currentRound: ROUND, hasParticipated: false, balance: '0.25' });
  expect(s.power).toBe(SATORI / BigInt(4));
  expect(s.below).toBe(true);
});

test('marked: the engine\'s power is the whole answer', async () => {
  const s = await judged({ currentRound: ROUND, hasParticipated: true, balance: '5.0' });
  expect(s.power).toBe(BigInt(0));
  expect(s.below).toBe(true);
});

test('before the dashboard has read the chain, power alone is judged', async () => {
  const s = await judged(null);
  expect(s.power).toBe(BigInt(0));
  expect(s.below).toBe(true);
});

describe('the round of the prediction that marked the wallet', () => {
  test('the indexer names this round: judged as that prediction was, on the whole balance', async () => {
    mockMarked = { round: ROUND };
    const s = await judged({ currentRound: ROUND, hasParticipated: true, balance: '5.0' });
    expect(s.power).toBe(BigInt(5) * SATORI);
    expect(s.below).toBe(false);
    expect(s.balancePending).toBe(true);
  });

  test('an earlier round, a stake, or no answer from the indexer: power alone', async () => {
    for (const marked of [{ round: ROUND - 1 }, { round: null }, null]) {
      mockMarked = marked;
      mockAddress = nextWallet();
      const s = await judged({ currentRound: ROUND, hasParticipated: true, balance: '5.0' });
      expect(s.below).toBe(true);
      expect(s.balancePending).toBe(false);
    }
  });

  test('the page watched the mark land: right before the indexer has seen it, on every mount', async () => {
    type Wallet = NonNullable<Parameters<typeof useFarmingThreshold>[0]>;
    const { result, rerender } = renderHook((w: Wallet) => useFarmingThreshold(w), {
      initialProps: { currentRound: ROUND, hasParticipated: false, balance: '5.0' },
    });
    await waitFor(() => expect(result.current.threshold).toBe(SATORI));
    rerender({ currentRound: ROUND, hasParticipated: true, balance: '5.0' });
    expect(result.current.below).toBe(false);
    expect((await judged({ currentRound: ROUND, hasParticipated: true, balance: '5.0' })).below).toBe(false);

    // The round after, the balance is in the engine's power: nothing is added to it.
    rerender({ currentRound: ROUND + 1, hasParticipated: true, balance: '5.0' });
    expect(result.current.power).toBe(BigInt(0));
    expect(result.current.balancePending).toBe(false);
  });
});
