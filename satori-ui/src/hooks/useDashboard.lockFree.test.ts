import { renderHook, waitFor } from '@testing-library/react';
import { useDashboard } from './useDashboard';
import { explainError, setLockFree } from '../utils/errors';

/// The SATORI token is upgraded ("lock-free") chain by chain, and the dapp
/// decides from the chain which one it is on: the hub is the token's
/// `controller` while a wallet can be locked, and stops being it once none can.
/// What is pinned here is that switch, and the one fact the predict gate needs
/// in both states: the engine refuses a wallet in the round it revoked its
/// delegation, which the hub's `lastPredictionDelegation` tells either way.

const HUB = '0x' + '11'.repeat(20);
const CONTROLLER = '0x' + '22'.repeat(20);
const ZERO = '0x' + '00'.repeat(20);
const ROUND = 20790;

let mockContracts: any;
const mockResolveGameIds = async () => new Map<number, number>();
const mockGetGameMetas = async () => new Map();

jest.mock('./useContracts', () => ({ useContracts: () => ({ contracts: mockContracts }) }));
jest.mock('./useWallet', () => ({ useWallet: () => ({ address: '0x' + '44'.repeat(20) }) }));
jest.mock('./useGasless', () => ({ useGasless: () => ({ sendOrRelay: async () => null }) }));
jest.mock('./useGames', () => ({
  useGames: () => ({ resolveGameIds: mockResolveGameIds, getGameMetas: mockGetGameMetas }),
  gameDisplayName: (g: string, s: string) => g || s,
}));
jest.mock('../utils/multicall', () => ({ multicallRead: async () => [] }));
jest.mock('../utils/indexerClient', () => ({
  indexerGames: async () => [],
  indexerLastPredictions: async () => [],
}));
jest.mock('../lib/chainValues', () => ({ getCurrentRound: async () => BigInt(20790) }));
jest.mock('../lib/afterTx', () => ({ afterTx: async (tx: unknown) => tx }));

const STREAMS = [{ id: 1, name: 'satori' }] as any;

function chain({ controller, undelegatedRound = 0, lockedUntil = 0, participated = false }: {
  controller: string; undelegatedRound?: number; lockedUntil?: number; participated?: boolean;
}) {
  mockContracts = {
    reads: {
      satori: {
        balanceOf: async () => BigInt('5000000000000000000'),
        lockedUntil: async () => BigInt(lockedUntil),
        predictedStreamsCount: async () => BigInt(0),
      },
      lens: { getTotalClaimableRewards: async () => [BigInt(0), true] },
      rewards: {
        getPredictionPower: async () => BigInt(0),
        predictionDelegateInfo: async () => [ZERO, BigInt(0)],
      },
      token: {
        controller: async () => controller,
        hasParticipated: async () => participated,
      },
      hub: {
        getAddress: async () => HUB,
        lastPredictionDelegation: async () => ({ delegate: ZERO, undelegatedRound: BigInt(undelegatedRound) }),
      },
      engine: {},
      multicall: {},
    },
  };
}

async function load() {
  const { result } = renderHook(() => useDashboard(STREAMS));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.error).toBeNull();
  return result.current.data!;
}

afterEach(() => setLockFree(false));

test('the chain still locks while the hub is the token\'s controller', async () => {
  chain({ controller: HUB });
  expect((await load()).lockFree).toBe(false);
});

test('the chain is lock-free once the token\'s controller is not the hub', async () => {
  chain({ controller: CONTROLLER });
  expect((await load()).lockFree).toBe(true);
});

test('the controller is compared as an address, whatever its letter case', async () => {
  chain({ controller: HUB.toUpperCase().replace('0X', '0x') });
  expect((await load()).lockFree).toBe(false);
});

test('revoked this round: told by the hub\'s record in both states, with no lock read', async () => {
  chain({ controller: HUB, undelegatedRound: ROUND, lockedUntil: ROUND + 1 });
  expect((await load()).revokedThisRound).toBe(true);
  chain({ controller: CONTROLLER, undelegatedRound: ROUND, lockedUntil: 0 });
  expect((await load()).revokedThisRound).toBe(true);
});

test('a delegation revoked in an earlier round no longer hides Predict', async () => {
  chain({ controller: CONTROLLER, undelegatedRound: ROUND - 1 });
  expect((await load()).revokedThisRound).toBe(false);
});

test('a lock that is not a revocation does not claim one', async () => {
  // The engine reads only its own gate, so a wallet the token locks for another
  // reason can still predict, and must not be told its delegation is revoked.
  chain({ controller: HUB, undelegatedRound: 0, lockedUntil: ROUND + 5 });
  const data = await load();
  expect(data.revokedThisRound).toBe(false);
  expect(data.lockedUntil).toBe(ROUND + 5);
});

test('carries the token\'s mark for the wallet', async () => {
  chain({ controller: CONTROLLER, participated: false });
  expect((await load()).hasParticipated).toBe(false);
  chain({ controller: CONTROLLER, participated: true });
  expect((await load()).hasParticipated).toBe(true);
});

test('the Locked message follows the chain the dashboard read', async () => {
  chain({ controller: CONTROLLER });
  await load();
  expect(explainError({ revert: { name: 'Locked' } })).toMatch(/this round/);
  chain({ controller: HUB });
  await load();
  expect(explainError({ revert: { name: 'Locked' } })).toMatch(/Your tokens are locked/);
});
