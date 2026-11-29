import { extraAdapters } from './extraAdapters';
import { PROD_CHAIN_ID, TESTNET_CHAIN_ID } from '../contracts/addresses';

const registered = [1, 2, 3, 4, 5, 6].map((id) => ({ id }));

describe('extraAdapters', () => {
  it('on Base, hides adapter 4 (the first Coined, where holders only exit) and keeps 6 (coined.cash)', () => {
    expect(extraAdapters(registered, 5, PROD_CHAIN_ID).map((a) => a.id)).toEqual([6]);
  });

  it('never lists the built-in three or the named adapter, which have their own tabs', () => {
    expect(extraAdapters(registered, 5, TESTNET_CHAIN_ID).map((a) => a.id)).toEqual([4, 6]);
  });
});
