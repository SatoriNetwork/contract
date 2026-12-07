// The token's Participated event, on a chain a test makes up: indexed with the
// rest from the block a database first follows it at, and answered as the round
// of the prediction that marked a wallet.
const test = require('node:test');
const assert = require('node:assert');
const { zeroPadValue } = require('ethers');
const { openDb, setMeta, getMeta } = require('../dist/db');
const { Indexer } = require('../dist/indexer');
const { participated } = require('../dist/views');
const { TOPICS, engineIface } = require('../dist/abi');

const addr = (b) => '0x' + b.repeat(20);
const TOKEN = addr('11'), ENGINE = addr('22'), REWARDS = addr('33'), BOUNTIES = addr('44');
const STAKER = addr('aa'), PREDICTOR = addr('bb'), AGAIN = addr('cc'), NOBODY = addr('dd');
const ROUND = 20795;

const marked = (user, block, tx, index = 0) => ({
  address: TOKEN, topics: [TOPICS.participated, zeroPadValue(user, 32)], data: '0x',
  blockNumber: block, index, transactionHash: tx,
});
const predicted = (user, block, tx, round, index = 1) => ({
  address: ENGINE, blockNumber: block, index, transactionHash: tx,
  ...engineIface.encodeEventLog('PredictionMade', [user, 3, round, 1, 0, 10n ** 18n, round * 24, 1, 1]),
});

function chain(head, logs) {
  const calls = [];
  return {
    calls,
    getBlockNumber: async () => head,
    getLogs: async ({ address, topics, fromBlock, toBlock }) => {
      calls.push({ address, fromBlock, toBlock });
      const from = [].concat(address).map((a) => a.toLowerCase());
      const wanted = [].concat(topics[0]);
      return logs.filter((l) => from.includes(l.address) && wanted.includes(l.topics[0])
        && l.blockNumber >= fromBlock && l.blockNumber <= toBlock);
    },
  };
}

const cfg = {
  rpcUrl: '', startBlock: 1, dbPath: ':memory:', port: 0, pollMs: 0, chunkSize: 100, reorgDepth: 128,
  addresses: { token: TOKEN, engine: ENGINE, rewards: REWARDS, bounties: BOUNTIES, registry: '', voting: '', games: '', hub: '' },
};

const LOGS = [
  marked(STAKER, 100, '0xa1'),                                             // a stake marked it: no prediction in the transaction
  marked(AGAIN, 200, '0xc1'),
  marked(AGAIN, 960, '0xc2'), predicted(AGAIN, 960, '0xc2', ROUND),        // cleared since, marked again by a prediction
  marked(PREDICTOR, 950, '0xb1'), predicted(PREDICTOR, 950, '0xb1', ROUND),
];

/// A database as one deployed before this event was indexed has it: at the
/// head, on today's schema, with rows of its own and no word of the event.
function atTheHead(cursor) {
  const db = openDb(':memory:');
  new Indexer(db, chain(0, []), cfg, 1);
  setMeta(db, 'lastScannedBlock', String(cursor));
  db.prepare("DELETE FROM meta WHERE key = 'participatedFrom'").run();
  db.prepare(`INSERT INTO prediction_made (block, log_index, tx, predictor, game_id, round, direction, streak,
    power_wei, power_eth, hour, multiplier, weight) VALUES (50, 0, '0xold', ?, 3, 20000, 1, 0, '1', 0, 480000, '1', '1')`).run(NOBODY);
  return db;
}

test('a database already at the head takes the event from its cursor on, keeps what it holds, and says from where', async () => {
  const db = atTheHead(900);
  const rpc = chain(1000, LOGS);
  await new Indexer(db, rpc, cfg, 1).tick();

  assert.strictEqual(getMeta(db, 'participatedFrom'), '901');
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM prediction_made WHERE tx = '0xold'").get().n, 1);
  // Nothing behind the reorg window is asked for again.
  assert.ok(rpc.calls.every((c) => c.fromBlock >= 873));

  assert.deepStrictEqual(participated(db, PREDICTOR), { address: PREDICTOR, block: 950, tx: '0xb1', round: ROUND });
  assert.deepStrictEqual(participated(db, AGAIN), { address: AGAIN, block: 960, tx: '0xc2', round: ROUND });
  assert.deepStrictEqual(participated(db, STAKER), { address: STAKER, block: null, tx: null, round: null });   // older than 901
  assert.deepStrictEqual(participated(db, NOBODY), { address: NOBODY, block: null, tx: null, round: null });

  // A restart leaves the block it is kept from where it was.
  new Indexer(db, rpc, cfg, 1);
  assert.strictEqual(getMeta(db, 'participatedFrom'), '901');
});

test('a fresh database, and one that starts over, has it whole', async () => {
  const fresh = openDb(':memory:');
  await new Indexer(fresh, chain(1000, LOGS), cfg, 1).tick();
  assert.strictEqual(getMeta(fresh, 'participatedFrom'), '1');
  assert.deepStrictEqual(participated(fresh, STAKER), { address: STAKER, block: 100, tx: '0xa1', round: null });
  assert.deepStrictEqual(participated(fresh, AGAIN), { address: AGAIN, block: 960, tx: '0xc2', round: ROUND });

  const again = atTheHead(900);
  await new Indexer(again, chain(1000, LOGS), cfg, 1).tick();
  setMeta(again, 'lastScannedBlock', '0');      // as index.ts rewinds it for another deployment
  await new Indexer(again, chain(1000, LOGS), cfg, 1).tick();
  assert.strictEqual(getMeta(again, 'participatedFrom'), '1');
  assert.strictEqual(db_count(again), 4);
});

const db_count = (db) => db.prepare('SELECT COUNT(*) AS n FROM participated').get().n;
