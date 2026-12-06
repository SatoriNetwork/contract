import { renderHook, waitFor } from '@testing-library/react';
import { useDashboard } from './useDashboard';

/// No wallet is ever locked, and the dashboard reads no lock: the chain below
/// has none to read, nor the token's `controller`. The one fact the predict
/// gate needs is that the engine refuses a wallet in the round it revoked its
/// delegation, which the hub's `lastPredictionDelegation` tells.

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

function chain({ undelegatedRound = 0, participated = false }: {
  undelegatedRound?: number; participated?: boolean;
}) {
  mockContracts = {
    reads: {
      satori: {
        balanceOf: async () => BigInt('5000000000000000000'),
        predictedStreamsCount: async () => BigInt(0),
      },
      lens: { getTotalClaimableRewards: async () => [BigInt(0), true] },
      rewards: {
        getPredictionPower: async () => BigInt(0),
        predictionDelegateInfo: async () => [ZERO, BigInt(0)],
      },
      token: { hasParticipated: async () => participated },
      hub: {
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

test('revoked this round: told by the hub\'s record, with no lock read', async () => {
  chain({ undelegatedRound: ROUND });
  expect((await load()).revokedThisRound).toBe(true);
});

test('a delegation revoked in an earlier round no longer hides Predict', async () => {
  chain({ undelegatedRound: ROUND - 1 });
  expect((await load()).revokedThisRound).toBe(false);
});

test('a wallet that never delegated has revoked nothing', async () => {
  chain({ undelegatedRound: 0 });
  expect((await load()).revokedThisRound).toBe(false);
});

test('carries the token\'s mark for the wallet', async () => {
  chain({ participated: false });
  expect((await load()).hasParticipated).toBe(false);
  chain({ participated: true });
  expect((await load()).hasParticipated).toBe(true);
});
