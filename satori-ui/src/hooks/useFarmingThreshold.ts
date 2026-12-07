import { useCallback, useEffect, useState } from 'react';
import { ethers } from 'ethers';
import { useContracts } from './useContracts';
import { useWallet } from './useWallet';
import type { DashboardData } from './useDashboard';
import { indexerParticipated } from '../utils/indexerClient';

/**
 * Is this wallet below the farming threshold?
 *
 * Below it a correct call still pays, it just cannot GROW a streak
 * (docs/design/farming-threshold.md). The UI stays quiet about this unless it
 * actually applies to you: a number most people are comfortably above is noise.
 *
 * **Compared against prediction POWER, not the balance on screen.** Power is
 * balance plus unclaimed rewards plus delegated-in, so someone with a small
 * balance and a pile of unclaimed winnings is above the line and must not be
 * told otherwise. The balance is what gets coloured because it is what is
 * displayed; the test behind the colour is the one the contract actually applies.
 *
 * **A wallet the token has not marked yet is the exception.** Its power
 * leaves its balance out until the round after its first prediction, but
 * for that first prediction the engine's threshold reads the whole balance
 * (SatoriEngine._predictMultipleWithPayloads, `first`). So it is judged on power
 * plus balance, from the dashboard's read of the chain, and so it stays through
 * the round of that prediction: marked, it reads to the contracts' views like
 * any wallet whose balance does not count this round, and only the round the
 * token marked it in tells it apart. The indexer has that round (the token's
 * `Participated` event); this page has it sooner when it watched the mark land.
 *
 * Staleness: the threshold moves only with the round clock, so it reads through
 * the per-round cache. Power moves whenever the holder does, so it reads through
 * the live cache.
 */
export interface FarmingThresholdState {
  /// Minimum prediction power needed to grow a streak, in wei. Null while loading.
  threshold: bigint | null;
  /// What this wallet has toward the threshold, in wei: its prediction power,
  /// plus its balance while not yet marked. Null while loading.
  power: bigint | null;
  /// True only when both are known AND power is short. Never true on a failed
  /// read: an unknown answer must not paint someone's balance red.
  below: boolean;
  /// The balance is not in the wallet's power yet: until the round after its
  /// first prediction.
  balancePending: boolean;
}

// A wallet this page saw unmarked and then marked was marked in that round:
// known here before the indexer has seen the event (as `noteStreamWrite`).
const seenUnmarked = new Set<string>();
const watchedMark = new Map<string, number>();
function watchMark(address: string, marked: boolean, round: number): number | undefined {
  if (!marked) { seenUnmarked.add(address); watchedMark.delete(address); }
  else if (seenUnmarked.delete(address)) watchedMark.set(address, round);
  return watchedMark.get(address);
}

export function useFarmingThreshold(
  wallet: Pick<DashboardData, 'hasParticipated' | 'balance' | 'currentRound'> | null,
): FarmingThresholdState {
  const { contracts } = useContracts();
  const { address } = useWallet();
  const [state, setState] = useState<{ threshold: bigint | null; power: bigint | null; markedRound: number | null }>({
    threshold: null, power: null, markedRound: null,
  });

  const load = useCallback(async () => {
    if (!contracts || !address) {
      setState({ threshold: null, power: null, markedRound: null });
      return;
    }
    try {
      const [threshold, power, marked] = await Promise.all([
        contracts.cached.round.satori.farmingThreshold(),
        contracts.cached.live.rewards.getPredictionPower(address),
        indexerParticipated(address),
      ]);
      setState({ threshold: BigInt(threshold), power: BigInt(power), markedRound: marked?.round ?? null });
    } catch {
      // An older deployment without the view, or a failed read. Report "not
      // below" so the UI simply says nothing, rather than accusing someone of
      // being under a line we could not read.
      setState({ threshold: null, power: null, markedRound: null });
    }
  }, [contracts, address]);

  useEffect(() => { load(); }, [load]);

  const { threshold } = state;
  const watched = wallet && address
    ? watchMark(address.toLowerCase(), wallet.hasParticipated, wallet.currentRound)
    : undefined;
  const balancePending = !!wallet && (!wallet.hasParticipated
    || state.markedRound === wallet.currentRound || watched === wallet.currentRound);
  const power = state.power != null && wallet && balancePending
    ? state.power + ethers.parseEther(wallet.balance)
    : state.power;
  return { threshold, power, below: threshold != null && power != null && power < threshold, balancePending };
}
