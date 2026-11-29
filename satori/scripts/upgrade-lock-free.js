// One-off: the lock-free cutover (docs/issues/lock-options.md, "What was built") as ONE Safe
// transaction, with the checks before it, the look after it and the way back.
//
//   ENGINE_IMPL=0x.. REWARDS_IMPL=0x.. HUB_IMPL=0x.. CONTROLLER=0x.. \
//     npx hardhat run scripts/upgrade-lock-free.js --network base     # pre-flight, then the batch
//   VERIFY=1   npx hardhat run scripts/upgrade-lock-free.js --network base   # after the Safe ran it
//   ROLLBACK=1 npx hardhat run scripts/upgrade-lock-free.js --network base   # the way back, one batch
//
// BASE_RPC_URL names the RPC (hardhat.config.js); it must take a getLogs of LOG_PAGE blocks.
// Each mode writes its files beside the address book and prints the same transaction raw.
//
// It sends nothing in any mode and holds no key. The four new contracts are deployed by the
// owner's own process and checked here; the Safe's owners sign the batch in the Safe UI.
//
// ONE transaction because the calls are only safe together: sent apart, a stake can be
// counted twice for good, claims revert, or transfers go unrecorded between them (review,
// 2026-11-28). The Safe delegatecalls MultiSendCallOnly, which undoes all of it if one fails.
// test-fork/LockFreeCutoverSafe.fork.test.js runs these same functions through the real Safe.
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers, artifacts } = hre;
const { SAFE, encodeMultiSend, txBuilderBatch } = require("./deploy-lib");
const { requireChain } = require("./chain-guard");
const { sleep } = require("./live-reads-lib");
const { EIP170_LIMIT } = require("./contract-sizes-lib");
const { TRACKED, BASELINE_DIR, layoutOf, diffLayout } = require("./storage-layout-lib");

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const INDEFINITE = 16777215;            // SatoriToken.LOCK_INDEFINITE
// Less than SatoriController.HOOK_GAS + HOOK_GAS / 16: with this little the controller turns
// the hub's failure to record a transfer into a revert, so an eth_call shows it.
const HOOK_STARVED_GAS = 1_000_000;
const LOG_PAGE = Number(process.env.LOG_PAGE || 50_000);   // blocks a getLogs call; a public RPC allows about this

// Safe's own MultiSendCallOnly per Safe version and its code hash (safe-global/safe-deployments,
// "canonical"). The safeTxHash printed here is the one the Safe UI shows only if the UI batches
// through the same address: the owners compare `to` and the hash before signing.
const MULTISEND_CALL_ONLY = {
  "1.4.1": { address: SAFE.multiSendCallOnly, codeHash: "0xecd5bd14a08c5d2122379900b2f272bdf107a7e92423c10dd5fe3254386c9939" },
  "1.5.0": { address: "0xA83c336B20401Af773B6219BA5027174338D1836", codeHash: "0xcdbdcec38d2f1c7d961b0029ff8416b7e86e9974d6f0e9c9580c7d17fcfb6663" },
};
const SAFE_ABI = [
  "function VERSION() view returns (string)",
  "function nonce() view returns (uint256)",
  "function getThreshold() view returns (uint256)",
  "function getOwners() view returns (address[])",
  "function getTransactionHash(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,uint256 _nonce) view returns (bytes32)",
];

// The three proxies, in the order their upgradeTo is sent both ways: the engine first
// (LockFreeRollback.fork.test.js: every other order lets a wallet act under half-old code).
const PROXIES = [["engine", "SatoriEngine"], ["rewards", "SatoriRewards"], ["hub", "SatoriHub"]];
const NEW = ["engineImpl", "rewardsImpl", "hubImpl", "controller"];

const iface = (name) => new ethers.Interface(artifacts.readArtifactSync(name).abi);
// On the provider, never a signer: nothing here can send.
const contractAt = (name, address) => new ethers.Contract(address, artifacts.readArtifactSync(name).abi, ethers.provider);
const TOKEN = iface("SatoriToken");
const CONTROLLER = iface("SatoriController");
const UUPS = iface("SatoriHub");
const ERRORS = {};
for (const name of ["SatoriToken", "SatoriHub", "SatoriEngine", "SatoriRewards", "SatoriController"]) {
  iface(name).forEachError((e) => { ERRORS[e.selector] = e.name; });
}
const why = (e) => ERRORS[String(e.data || "").slice(0, 10)] || e.shortMessage || e.message;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const must = (ok, message) => { if (!ok) throw new Error(message); };

async function retry(fn, tries = 5) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      const transient = /rate limit|429|too many requests|timeout|ETIMEDOUT|ECONNRESET|SERVER_ERROR|header not found/i.test(String(e?.message ?? e));
      if (!transient || i === tries - 1) throw e;
      await sleep(1000 * 2 ** i);
    }
  }
}

/// `fn` over `items` in order, a few at a time: a public RPC throttles a burst.
async function each(items, fn, width = 6) {
  const out = [];
  for (let i = 0; i < items.length; i += width) {
    out.push(...await Promise.all(items.slice(i, i + width).map((x) => retry(() => fn(x)))));
  }
  return out;
}

/// How far a scan's logs may be kept, and whether in the file: only a live chain's final
/// blocks go there (a block that is not final can still be replaced). A fork's blocks up to
/// its fork block are held for this run alone; its own blocks never.
async function cacheHorizon(provider) {
  let metadata;
  try { metadata = await provider.send("hardhat_metadata", []); }
  catch { return { keepThrough: (await provider.getBlock("finalized")).number, persist: true }; }
  return { keepThrough: metadata.forkedNetwork ? metadata.forkedNetwork.forkBlockNumber : -1, persist: false };
}

/// Every read is made at one block, so the lock list, the sums and the batch describe one state.
async function context(book, { cacheDir = path.join(hre.config.paths.cache, "lock-free") } = {}) {
  const provider = ethers.provider;
  const A = book.addresses;
  const block = await provider.getBlockNumber();
  const ov = { blockTag: block };
  const token = contractAt("SatoriToken", A.token);
  return {
    provider, book, A, block, ov, cacheDir, token,
    engine: contractAt("SatoriEngine", A.engine), rewards: contractAt("SatoriRewards", A.rewards), hub: contractAt("SatoriHub", A.hub),
    safe: await token.upgradeAuthority(ov),
    round: Number(await token.getCurrentRound(ov)),
    ...await cacheHorizon(provider),
  };
}

const scans = new Map();
/// A contract's logs of one event from `fromBlock` to ctx.block, in chain order. Paged, and
/// kept raw up to the cache horizon, so a second run reads only the new blocks.
async function scanLogs(ctx, contract, event, fromBlock, moreTopics = []) {
  const { provider, block, keepThrough, persist, cacheDir } = ctx;
  const filter = { address: contract.target, topics: [contract.interface.getEvent(event).topicHash, ...moreTopics] };
  const key = ethers.id(JSON.stringify([ctx.book.chainId, filter, fromBlock])).slice(2, 14);
  const file = path.join(cacheDir, `${event}-${key}.json`);
  let kept = scans.get(file);
  if (!kept) {
    kept = { chainId: ctx.book.chainId, ...filter, fromBlock, through: fromBlock - 1, logs: [] };
    try { kept = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first scan */ }
    scans.set(file, kept);
  }
  // What was kept stands only up to the horizon: a fork pinned below it has its own blocks there.
  const have = Math.max(fromBlock - 1, Math.min(kept.through, keepThrough));
  const logs = kept.logs.filter((l) => l.blockNumber <= Math.min(have, block));
  for (let from = have + 1; from <= block;) {
    // A page ends at the horizon, so each one is kept whole or not at all.
    const to = Math.min(from + LOG_PAGE - 1, block, from <= keepThrough ? keepThrough : block);
    const page = (await retry(() => provider.getLogs({ ...filter, fromBlock: from, toBlock: to })))
      .map((l) => ({ blockNumber: l.blockNumber, index: l.index, transactionHash: l.transactionHash, topics: [...l.topics], data: l.data }));
    logs.push(...page);
    if (to <= keepThrough) {
      kept.logs.push(...page);
      kept.through = to;
      if (persist) {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(file, JSON.stringify(kept));
      }
    }
    from = to + 1;
  }
  return logs;
}

/// From the token's LockSet logs in chain order: each wallet's last value per lane, and
/// whether it ever held the indefinite lock (the live hub sets one at every stake).
function locksFromLogs(logs) {
  const wallets = new Map();
  for (const log of logs) {
    const { user, lane, untilRound } = TOKEN.parseLog(log).args;
    const w = wallets.get(user) || { lanes: new Map(), everIndefinite: false };
    w.lanes.set(Number(lane), Number(untilRound));
    if (Number(untilRound) === INDEFINITE) w.everIndefinite = true;
    wallets.set(user, w);
  }
  return wallets;
}

/// Every lock in force at ctx.block as { wallet, lane, until }, in the order the wallets
/// were first locked, and every wallet the logs name. The logs find the wallets; the token
/// says what each holds.
async function lockList(ctx) {
  const { token, ov, round } = ctx;
  const wallets = locksFromLogs(await scanLogs(ctx, token, "LockSet", ctx.book.deploymentBlock));
  const off = [];
  const locked = (await each([...wallets], async ([wallet, { lanes }]) => {
    const logged = Math.max(...lanes.values());
    const until = Number(await token.transferLockedUntil(wallet, ov));
    // The token zeroes an expired lock at the wallet's next transfer and emits nothing.
    if (until !== logged && !(until === 0 && logged < round)) off.push(`${wallet}: logs ${logged}, token ${until}`);
    if (until < round) return [];
    const held = [];
    for (const [lane, value] of lanes) {
      if (value === 0) continue;
      const onChain = Number(await token.lockUntil(wallet, lane, ov));
      if (onChain !== value) off.push(`${wallet} lane ${lane}: logs ${value}, token ${onChain}`);
      held.push({ wallet, lane, until: onChain });
    }
    return held;
  })).flat();
  must(!off.length, `the LockSet logs and the token disagree: ${off.join("; ")}`);
  return { wallets, locked };
}

const isStake = (lock) => lock.lane === 0 && lock.until === INDEFINITE;
const unique = (xs) => [...new Set(xs)];

/// What SatoriRewards holds for each staked wallet and for each predictor's pool.
/// `_stakerSent` reverts on a pool or a pending bucket smaller than its stakers' records,
/// and the send that met it would go unrecorded. The pool and the bucket have no getter:
/// they are read by slot, from the layout recorded for the implementation the proxy runs.
async function readStakers(ctx, staked) {
  const { provider, book, A, block, ov, token, rewards, round } = ctx;
  const layout = book.implLayouts[(await rewards.implementation(ov)).toLowerCase()];
  must(layout, "no layout is recorded for the rewards implementation the proxy runs");
  const slotOf = (label, key) => ethers.keccak256(ethers.AbiCoder.defaultAbiCoder()
    .encode(["address", "uint256"], [key, layout.find((e) => e.label === label).slot]));

  const stakers = await each(staked, async (wallet) => {
    const s = { wallet, predictor: (await rewards.predictionDelegateInfo(wallet, ov)).delegate,
      marked: await token.hasParticipated(wallet, ov), balance: await token.balanceOf(wallet, ov) };
    const periods = await rewards.delegationPeriodsLength(wallet, ov);
    const p = periods === 0n ? null : await rewards.delegationPeriodAt(wallet, periods - 1n, ov);
    if (!p || p.endRound !== 0n || p.delegate !== s.predictor) return { ...s, fault: "no open staking period with its predictor" };
    // Rounds only increase and a receipt is stamped for the next round, so only the newest
    // checkpoint can lie ahead of today.
    const n = p.checkpointsLength;
    const cp = (j) => rewards.delegationCheckpointAt(wallet, periods - 1n, j, ov);
    const last = n === 0n ? null : await cp(n - 1n);
    s.recorded = last ? last.value : p.startBalance;
    s.effective = !last || Number(last.round) <= round ? s.recorded : n === 1n ? p.startBalance : (await cp(n - 2n)).value;
    return s;
  });

  const pools = await each(unique(stakers.map((s) => s.predictor)), async (predictor) => {
    const [pool, pending] = await Promise.all(["_delegatePowerForRate", "_delegatePoolPending"]
      .map(async (label) => BigInt(await provider.getStorage(A.rewards, slotOf(label, predictor), block))));
    // Pending packs uint224 amount, then uint24 activationRound; `_flushPool` folds it in once due.
    const amount = pending & ((1n << 224n) - 1n), activation = Number(pending >> 224n);
    const due = activation !== 0 && round >= activation;
    return { predictor, pool: pool + (due ? amount : 0n), pending: due ? 0n : amount };
  });
  return { stakers, pools };
}

/// The deployed code is the local build's, immutables aside (the caller reads those through
/// their getters), and within the code size limit.
async function requireLocalBuild(ctx, name, address) {
  const artifact = artifacts.readArtifactSync(name);
  const build = await artifacts.getBuildInfo(`${artifact.sourceName}:${name}`);
  const refs = Object.values(build.output.contracts[artifact.sourceName][name].evm.deployedBytecode.immutableReferences).flat();
  const blank = (code) => {
    const bytes = ethers.getBytes(code);
    for (const { start, length } of refs) bytes.fill(0, start, start + length);
    return ethers.hexlify(bytes);
  };
  const code = await ctx.provider.getCode(address, ctx.block);
  must(code !== "0x", `no code at ${address}`);
  must(ethers.dataLength(code) <= EIP170_LIMIT, `${ethers.dataLength(code)} bytes, over the ${EIP170_LIMIT} limit`);
  must(blank(code) === blank(artifact.deployedBytecode), `the code at ${address} is not this build's ${name}`);
  return `${ethers.dataLength(code)} bytes`;
}

async function multiSendOf(ctx) {
  const safe = new ethers.Contract(ctx.safe, SAFE_ABI, ctx.provider);
  const version = await safe.VERSION(ctx.ov);
  const multiSend = MULTISEND_CALL_ONLY[version];
  must(multiSend, `no MultiSendCallOnly is known for a Safe ${version}`);
  must(ethers.keccak256(await ctx.provider.getCode(multiSend.address, ctx.block)) === multiSend.codeHash,
    `the code at ${multiSend.address} is not Safe's MultiSendCallOnly ${version}`);
  return { safe, version, multiSend: multiSend.address };
}

const upgradeTo = (A, key, impl) => ({ to: A[key], data: UUPS.encodeFunctionData("upgradeTo", [impl]), label: `${key}.upgradeTo(${impl})` });
const tokenCall = (A, fn, args) => ({ to: A.token, data: TOKEN.encodeFunctionData(fn, args), label: `token.${fn}(${args.join(", ")})` });
const unlockCalls = (controller, wallets) => wallets.map((w) => (
  { to: controller, data: CONTROLLER.encodeFunctionData("unlock", [w]), label: `controller.unlock(${w})` }));

/// The cutover, in the only order sent: the three upgrades, the hook, the controller, then
/// an unlock for each locked wallet (the controller can clear a lock once it is the token's).
function cutoverCalls(A, next, wallets) {
  return [
    ...PROXIES.map(([key]) => upgradeTo(A, key, next[`${key}Impl`])),
    tokenCall(A, "setHook", [next.controller]),
    tokenCall(A, "setController", [next.controller]),
    ...unlockCalls(next.controller, wallets),
  ];
}

/// The locks the old code would hold now, which the rollback sets again
/// (LockFreeRollback.fork.test.js, "the rollback with its repairs in one batch"): the
/// indefinite lock on every staked wallet, since the old code has no way to follow a
/// staker's send; round+1 on every wallet that predicted or unstaked this round; and a timed
/// lock the cutover cleared that would still be in force, as recorded.
function rollbackLocks({ round, staked, acted, recorded }) {
  const locks = new Map();
  const put = (wallet, lane, until) => {
    const key = `${wallet.toLowerCase()}:${lane}`;
    if (!locks.has(key) || locks.get(key).until < until) locks.set(key, { wallet, lane, until });
  };
  for (const lock of recorded) if (lock.until !== INDEFINITE && lock.until >= round) put(lock.wallet, lock.lane, lock.until);
  for (const wallet of acted) put(wallet, 0, round + 1);
  for (const wallet of staked) put(wallet, 0, INDEFINITE);
  return [...locks.values()];
}

/// The rollback with its repair. Only the token's controller may set a lock, so the Safe
/// takes that slot for the length of the batch and hands it back to the old controller.
function rollbackCalls(A, before, safe, locks) {
  return [
    ...PROXIES.map(([key]) => upgradeTo(A, key, before[`${key}Impl`])),
    tokenCall(A, "setController", [safe]),
    ...locks.map((l) => tokenCall(A, "setLock", [l.wallet, l.lane, l.until])),
    tokenCall(A, "setController", [before.controller]),
    tokenCall(A, "setHook", [before.hook]),
  ];
}

/// `calls` as the one transaction the Safe executes, with the Safe's own hash of it.
async function safeTransaction(ctx, calls) {
  const { safe, multiSend } = await multiSendOf(ctx);
  const tx = { to: multiSend, value: 0, data: encodeMultiSend(calls), operation: 1, nonce: Number(await safe.nonce(ctx.ov)) };
  tx.safeTxHash = await safe.getTransactionHash(tx.to, 0, tx.data, 1, 0, 0, 0, ethers.ZeroAddress, ethers.ZeroAddress, tx.nonce, ctx.ov);
  return tx;
}

function checker() {
  const results = [];
  const check = async (name, probe) => {
    try { results.push({ name, ok: true, found: await probe() }); }
    catch (e) { results.push({ name, ok: false, found: why(e) }); }
  };
  return { results, check };
}

/// What nothing on chain checks, read before anyone signs. `next` holds the four new
/// addresses. Returns every check with what it found, the state a rollback goes back to,
/// and the locks in force.
async function preflight(ctx, next) {
  const { provider, book, A, block, ov, token, rewards, safe, round } = ctx;
  const { results, check } = checker();
  const given = (key) => {
    must(ethers.isAddress(next[key]), `${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()} is not set`);
    return next[key];
  };
  const before = { controller: await token.controller(ov), hook: await token.hook(ov) };
  for (const [key] of PROXIES) before[`${key}Impl`] = await ctx[key].implementation(ov);
  let drawn, stakers, pools;

  await check("the token's controller and hook are the hub proxy", () => {
    must(same(before.controller, A.hub) && same(before.hook, A.hub), `controller ${before.controller}, hook ${before.hook}; the hub is ${A.hub}`);
    return A.hub;
  });
  await check("neither the controller nor the hook pointer is frozen", async () => {
    const [controllerFrozen, hookFrozen] = await Promise.all([token.controllerFrozen(ov), token.hookFrozen(ov)]);
    must(!controllerFrozen && !hookFrozen, `controllerFrozen ${controllerFrozen}, hookFrozen ${hookFrozen}`);
    return "both open";
  });
  await check("the Safe may upgrade the three proxies and set the token's pointers", async () => {
    must(same(await token.wiringAuthority(ov), safe), `the token's wiring authority is not its upgrade authority ${safe}`);
    for (const [key] of PROXIES) {
      must(same(await ctx[key].upgradeGovernor(ov), safe), `${key}'s upgrade governor is not ${safe}`);
      must(!(await ctx[key].upgradesRenounced(ov)), `${key} has renounced upgrades`);
    }
    return safe;
  });
  await check("the Safe's version has its MultiSendCallOnly on this chain", async () => {
    const { safe: s, version, multiSend } = await multiSendOf(ctx);
    return `Safe ${version}, ${await s.getThreshold(ov)} of ${(await s.getOwners(ov)).length}, nonce ${await s.nonce(ov)}; MultiSendCallOnly ${multiSend}`;
  });

  for (const [key, name] of PROXIES) {
    await check(`the new ${key} implementation is the local build's code, under the size limit, and knows its own address`, async () => {
      const size = await requireLocalBuild(ctx, name, given(`${key}Impl`));
      // SatoriUUPS.__self: proxiableUUID answers only at the address compiled in.
      must(await contractAt(name, next[`${key}Impl`]).proxiableUUID(ov) === IMPL_SLOT, "proxiableUUID is not the ERC-1967 slot");
      return size;
    });
    await check(`${name}'s storage layout is append-only against its pinned baseline and against the implementation the proxy runs`, async () => {
      const current = await layoutOf(TRACKED.find((t) => t.endsWith(`:${name}`)));
      const live = before[`${key}Impl`];
      const recorded = book.implLayouts && book.implLayouts[live.toLowerCase()];
      must(recorded, `the book records no layout for the live implementation ${live}`);
      const baseline = JSON.parse(fs.readFileSync(path.join(BASELINE_DIR, `${name}.json`), "utf8"));
      const moved = [...diffLayout(baseline, current), ...diffLayout(recorded, current)];
      must(!moved.length, `moved: ${JSON.stringify(moved)}`);
      return `${recorded.length} live entries, ${current.length} in this build`;
    });
  }
  await check("the new hub implementation is built against the live token and the engine PROXY", async () => {
    const impl = contractAt("SatoriHub", given("hubImpl"));
    const [t, e] = await Promise.all([impl.token(ov), impl.engine(ov)]);
    must(same(t, A.token) && same(e, A.engine), `token() ${t}, engine() ${e}; the token is ${A.token} and the engine proxy ${A.engine}`);
    return `token ${t}, engine ${e}`;
  });
  await check("the controller is the local build's code", () => requireLocalBuild(ctx, "SatoriController", given("controller")));
  await check("the controller is built against the live token and the hub PROXY", async () => {
    const c = contractAt("SatoriController", given("controller"));
    const [t, h] = await Promise.all([c.token(ov), c.hub(ov)]);
    must(same(t, A.token) && same(h, A.hub), `token() ${t}, hub() ${h}; the token is ${A.token} and the hub proxy ${A.hub}`);
    return `token ${t}, hub ${h}`;
  });
  await check("each of the five calls succeeds alone, simulated from the Safe", async () => {
    NEW.forEach(given);
    for (const call of cutoverCalls(A, next, [])) {
      try { await provider.call({ from: safe, to: call.to, data: call.data, blockTag: block }); }
      catch (e) { throw new Error(`${call.label}: ${why(e)}`); }
    }
    return "5 of 5";
  });

  await check("the lock list: the token's LockSet logs since its deployment agree with the token", async () => {
    drawn = await lockList(ctx);
    const holders = unique(drawn.locked.map((l) => l.wallet)).length, stakes = drawn.locked.filter(isStake).length;
    return `${drawn.wallets.size} wallets ever locked; ${holders} locked in round ${round}: ${stakes} indefinite, ${holders - stakes} timed`;
  });
  await check("the staked wallets' records in rewards are read", async () => {
    must(drawn, "the lock list was not drawn");
    const everStaked = [...drawn.wallets].filter(([, w]) => w.everIndefinite).map(([wallet]) => wallet);
    const delegates = await each(everStaked, async (w) => (await rewards.predictionDelegateInfo(w, ov)).delegate);
    ({ stakers, pools } = await readStakers(ctx, everStaked.filter((_, i) => delegates[i] !== ethers.ZeroAddress)));
    return `${stakers.length} staked wallets, ${pools.length} predictors`;
  });
  const staking = (name, probe) => check(name, () => { must(stakers, "the staked wallets were not read"); return probe(); });
  const none = (bad, total) => { must(!bad.length, bad.join("; ")); return `${total} of ${total}`; };
  await staking("the wallets holding the indefinite lock are exactly the staked wallets", () => {
    const indefinite = drawn.locked.filter(isStake).map((l) => l.wallet);
    const staked = stakers.map((s) => s.wallet);
    return none([
      ...indefinite.filter((w) => !staked.includes(w)).map((w) => `${w} is locked and not staked`),
      ...staked.filter((w) => !indefinite.includes(w)).map((w) => `${w} is staked and not locked`),
    ], staked.length);
  });
  await staking("every staked wallet is marked participated", () =>
    none(stakers.filter((s) => !s.marked).map((s) => s.wallet), stakers.length));
  await staking("every staked wallet's newest checkpoint is its balance", () =>
    none(stakers.filter((s) => s.fault || s.recorded !== s.balance)
      .map((s) => `${s.wallet}: ${s.fault || `recorded ${s.recorded}, balance ${s.balance}`}`), stakers.length));
  const sum = (predictor, of) => stakers.filter((s) => s.predictor === predictor && !s.fault).reduce((a, s) => a + of(s), 0n);
  await staking("every predictor's pool is the sum of its stakers' effective stakes", () =>
    none(pools.filter((p) => p.pool !== sum(p.predictor, (s) => s.effective))
      .map((p) => `${p.predictor}: pool ${p.pool}, stakers ${sum(p.predictor, (s) => s.effective)}`), pools.length));
  await staking("every predictor's pending is the sum of what its stakers have recorded for the next round", () =>
    none(pools.filter((p) => p.pending !== sum(p.predictor, (s) => s.recorded - s.effective))
      .map((p) => `${p.predictor}: pending ${p.pending}, stakers ${sum(p.predictor, (s) => s.recorded - s.effective)}`), pools.length));

  return { results, ok: results.every((r) => r.ok), before, locked: drawn ? drawn.locked : [] };
}

/// The pre-flight, then the one transaction and the record a rollback needs. Nothing is
/// built on a failed check.
async function planCutover(ctx, given) {
  const next = Object.fromEntries(NEW.map((key) => [key, ethers.isAddress(given[key]) ? ethers.getAddress(given[key]) : given[key]]));
  const flight = await preflight(ctx, next);
  if (!flight.ok) return flight;
  const calls = cutoverCalls(ctx.A, next, unique(flight.locked.map((l) => l.wallet)));
  const tx = await safeTransaction(ctx, calls);
  const record = {
    chainId: ctx.book.chainId, block: ctx.block, round: ctx.round, safe: ctx.safe,
    before: flight.before,
    after: next,
    unlocks: flight.locked,
    safeTx: { to: tx.to, operation: tx.operation, nonce: tx.nonce, safeTxHash: tx.safeTxHash },
  };
  return { ...flight, calls, tx, record };
}

/// After the batch has run: the effects, never the receipt (a Safe reports success for
/// some inner calls that did nothing). `locked` is every wallet still or newly locked;
/// `calls` unlocks them once the controller is the token's, and anyone may send those.
async function verifyCutover(ctx, record) {
  const { ov, token, hub, rewards, safe } = ctx;
  const { results, check } = checker();
  const staked = record.unlocks.filter(isStake).map((l) => l.wallet);
  let locked = [], unlockable = false;

  await check("the three proxies run the new implementations", async () => {
    for (const [key] of PROXIES) {
      const impl = await ctx[key].implementation(ov);
      must(same(impl, record.after[`${key}Impl`]), `${key} runs ${impl}, not ${record.after[`${key}Impl`]}`);
    }
    return PROXIES.map(([key]) => record.after[`${key}Impl`]).join(", ");
  });
  await check("the token's controller and hook are the new controller", async () => {
    const [controller, hook] = await Promise.all([token.controller(ov), token.hook(ov)]);
    unlockable = same(controller, record.after.controller);
    must(unlockable && same(hook, record.after.controller),
      `controller ${controller}, hook ${hook}; want ${record.after.controller}`);
    return record.after.controller;
  });
  await check("no wallet is locked: every one on the list, and any locked since it was drawn", async () => {
    const drawn = await lockList(ctx);
    const listed = unique(record.unlocks.map((l) => l.wallet));
    const cleared = await each(listed, async (w) => Number(await token.transferLockedUntil(w, ov)) === 0);
    locked = unique([...listed.filter((_, i) => !cleared[i]), ...drawn.locked.map((l) => l.wallet)]);
    must(!locked.length, `${locked.length} locked: ${locked.join(", ")}`);
    return `${listed.length} listed, ${drawn.wallets.size} ever locked`;
  });
  await check("every staked wallet's send is recorded (eth_call of 1 wei, with too little gas for a failed record to pass)", async () => {
    const tried = (await each(staked, async (w) => {
      if (locked.includes(w) || (await token.balanceOf(w, ov)) === 0n) return null;
      try { await token.transfer.staticCall(safe, 1n, { from: w, gasLimit: HOOK_STARVED_GAS, ...ov }); return ""; }
      catch (e) { return `${w}: ${why(e)}`; }
    })).filter((x) => x !== null);
    must(tried.length, "no staked wallet could be tried");
    must(tried.every((x) => x === ""), tried.filter(Boolean).join("; "));
    return `${tried.length} of ${staked.length} tried`;
  });
  await check("claims are paid (eth_call of claim() by every staked wallet and its predictor)", async () => {
    const predictors = await each(staked, async (w) => (await rewards.predictionDelegateInfo(w, ov)).delegate);
    const paid = await each(unique([...staked, ...predictors]).filter((w) => w !== ethers.ZeroAddress), async (w) => {
      try { return await hub["claim()"].staticCall({ from: w, ...ov }); }
      catch (e) { return `${w}: ${why(e)}`; }
    });
    const failed = paid.filter((x) => typeof x === "string");
    must(!failed.length, failed.join("; "));
    must(paid.some((x) => x > 0n), "no wallet among them has anything to claim: the mint was not tried");
    return `${paid.length} claims, ${paid.filter((x) => x > 0n).length} that mint`;
  });

  return { results, ok: results.every((r) => r.ok), locked, calls: unlockable ? unlockCalls(record.after.controller, locked) : [] };
}

/// The way back as one transaction, from the record the cutover's plan left.
async function planRollback(ctx, record) {
  const { A, ov, token, hub, engine, rewards, safe, round } = ctx;
  const [controllerFrozen, hookFrozen] = await Promise.all([token.controllerFrozen(ov), token.hookFrozen(ov)]);
  must(!controllerFrozen && !hookFrozen,
    `no rollback: the token's ${[controllerFrozen && "controller", hookFrozen && "hook"].filter(Boolean).join(" and ")} pointer is frozen ` +
    "and cannot go back to the hub, and the old code can do nothing that needs the token while SatoriController holds it " +
    "(LockFreeRollback.fork.test.js, \"after freezeController and freezeHook\"). Go forward with a new implementation instead.");
  must(same(await token.controller(ov), record.after.controller), "the token's controller is not the cutover's: there is nothing to roll back");
  must(same(await token.wiringAuthority(ov), safe), `the token's wiring authority is not its upgrade authority ${safe}`);

  // Under the new code a stake sets no lock, so the stakes since the record come from rewards' own logs.
  const delegated = (await scanLogs(ctx, rewards, "PredictionDelegated", record.block + 1))
    .map((l) => rewards.interface.parseLog(l).args.delegator);
  const everStaked = unique([...record.unlocks.filter(isStake).map((l) => l.wallet), ...delegated]);
  const delegates = await each(everStaked, async (w) => (await rewards.predictionDelegateInfo(w, ov)).delegate);
  const staked = everStaked.filter((_, i) => delegates[i] !== ethers.ZeroAddress);
  const unstaked = (await each(everStaked.filter((w) => !staked.includes(w)), async (w) =>
    (Number((await hub.lastPredictionDelegation(w, ov)).undelegatedRound) === round ? w : null))).filter(Boolean);
  const predicted = (await scanLogs(ctx, engine, "PredictionMade", record.block + 1, [null, null, ethers.toBeHex(round, 32)]))
    .map((l) => engine.interface.parseLog(l).args.predictor);

  const locks = rollbackLocks({ round, staked, acted: unique([...predicted, ...unstaked]), recorded: record.unlocks });
  const calls = rollbackCalls(A, record.before, safe, locks);
  return { locks, calls, tx: await safeTransaction(ctx, calls) };
}

function print(results) {
  for (const r of results) console.log(`  ${r.ok ? "ok  " : "FAIL"} ${r.name}: ${r.found}`);
}

/// The batch for the Safe UI's Transaction Builder, and the same transaction raw.
function hand(ctx, file, name, calls, tx) {
  fs.writeFileSync(file, JSON.stringify(txBuilderBatch({ chainId: ctx.book.chainId, safe: ctx.safe, name, calls }), null, 2) + "\n");
  console.log(`\n  ${name}: ${calls.length} calls as ONE Safe transaction`);
  for (const c of calls) console.log(`    ${c.label}`);
  console.log(`\n  Transaction Builder file  ${file}`);
  console.log(`  safe        ${ctx.safe}`);
  console.log(`  to          ${tx.to}  (MultiSendCallOnly)`);
  console.log(`  operation   ${tx.operation} (delegatecall)`);
  console.log(`  nonce       ${tx.nonce}`);
  console.log(`  safeTxHash  ${tx.safeTxHash}`);
  console.log(`  data        ${tx.data}\n`);
}

async function main() {
  // Everything here is a check of what the chain says, so not over a connection whose
  // certificate goes unchecked (this box's shell sets it: env -u NODE_TLS_REJECT_UNAUTHORIZED).
  must(hre.network.name === "hardhat" || process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
    "NODE_TLS_REJECT_UNAUTHORIZED=0 is set: unset it, the RPC's certificate must be checked");
  const bookPath = process.env.ADDRESS_BOOK || path.join(__dirname, "..", "deployments", `${hre.network.name}.json`);
  const book = JSON.parse(fs.readFileSync(bookPath, "utf8"));
  await requireChain(ethers.provider, book);
  const beside = (suffix) => bookPath.replace(/\.json$/, "") + suffix;
  const recordPath = beside(".lock-free.json");
  const ctx = await context(book);
  console.log(`\n  ${book.network}, block ${ctx.block}, round ${ctx.round}, Safe ${ctx.safe}\n`);

  if (process.env.VERIFY) {
    const seen = await verifyCutover(ctx, JSON.parse(fs.readFileSync(recordPath, "utf8")));
    print(seen.results);
    if (seen.calls.length) hand(ctx, beside(".safe-lock-free-unlock.json"), "Satori lock-free: unlock the wallets still locked", seen.calls, await safeTransaction(ctx, seen.calls));
    if (!seen.ok) throw new Error("the cutover is not as intended: see FAIL above");
    console.log("\n  the cutover is live as intended.\n");
  } else if (process.env.ROLLBACK) {
    const back = await planRollback(ctx, JSON.parse(fs.readFileSync(recordPath, "utf8")));
    hand(ctx, beside(".safe-lock-free-rollback.json"), "Satori lock-free: roll back, with its locks", back.calls, back.tx);
  } else {
    const next = { engineImpl: process.env.ENGINE_IMPL, rewardsImpl: process.env.REWARDS_IMPL, hubImpl: process.env.HUB_IMPL, controller: process.env.CONTROLLER };
    const plan = await planCutover(ctx, next);
    print(plan.results);
    if (!plan.ok) throw new Error("pre-flight failed: see FAIL above. Nothing was written.");
    fs.writeFileSync(recordPath, JSON.stringify(plan.record, null, 2) + "\n");
    hand(ctx, beside(".safe-lock-free.json"), "Satori lock-free cutover", plan.calls, plan.tx);
    console.log(`  rollback record  ${recordPath}`);
    console.log("  After the Safe has executed it: VERIFY=1, which also finds any wallet locked since this list was drawn.\n");
  }
}

module.exports = {
  INDEFINITE, MULTISEND_CALL_ONLY, context, locksFromLogs, lockList, preflight, cutoverCalls, rollbackLocks,
  rollbackCalls, safeTransaction, planCutover, verifyCutover, planRollback,
};

if (require.main === module) {
  main().catch((e) => { console.error(`\n  ERR: ${e.message}\n`); process.exit(1); });
}
