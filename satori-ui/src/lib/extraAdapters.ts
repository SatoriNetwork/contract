import { getChainConfig } from '../contracts/addresses';

/// The adapters shown as extra create tabs: registry ids above the built-in three (Chainlink, Uniswap,
/// Custom), less the named adapter (its own tab) and those the chain's config hides.
export function extraAdapters<T extends { id: number }>(adapters: T[], namedAdapterId: number, chainId: number): T[] {
  const hidden = getChainConfig(chainId).hiddenAdapterIds ?? [];
  return adapters.filter((a) => a.id > 3 && a.id !== namedAdapterId && !hidden.includes(a.id));
}
