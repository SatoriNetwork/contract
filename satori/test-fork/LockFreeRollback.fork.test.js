// Rehearsal of UNDOING the lock-free cutover on a fork of live Base: what a
// rollback takes, what it restores and what it leaves broken.
//
// FORK TEST: outside satori/test/ so `npm test` never runs it. It forks Base
// over a public RPC, stands in for the Safe, runs the cutover as
// LockFreeCutover.fork.test.js does, lets real wallets act under the new code
// for three rounds, then puts the three proxies back on the implementations
// that are live today and the token's controller and hook back on the hub.
// Each `it` states one thing found. Where the thing is a breakage, a comment
// beginning "Repair:" says what it would take. Two further parts start again
// from the moment before the rollback: the rollback with its repairs in one
// batch, and the rollback tried after freezeController and freezeHook.
//
// The new build is this branch's: lock-free, and the engine that pays a pool
// game's slice to its right predictions alone and holds a win until its round
// is decided. The held wins found below come from that engine.
//
// The clock is moved to the start of the next round before the cutover, and
// the SATORI/USDC pool's tick is raised by hand before each of its stream's
// daily values, so the run does not depend on the hour it is started or on the
// market: every prediction on that game here is UP and is right.
//
// Run:   cd satori && HARDHAT_CHAIN_ID=8453 npx hardhat test test-fork/LockFreeRollback.fork.test.js
// RPC:   BASE_RPC overrides the default public endpoint; FORK_BLOCK pins the block.

const { expect } = require("chai");
const { ethers, network, artifacts } = require("hardhat");
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const book = require("../deployments/base.json");

const BASE_RPC = process.env.BASE_RPC || "https://base-rpc.publicnode.com";
const A = book.addresses;
const E = (n) => ethers.parseEther(String(n));
const fmt = (x) => Number(ethers.formatEther(x)).toFixed(2);
const INDEFINITE = 16777215n;
const DAY = 86400;
const UP = "0x01";
const GAS = { gasLimit: 5_000_000 };

// Live on 2026-11-26: wallets staked 1:1 to their own predicting wallet.
const IDLE_STAKER = "0x33f8d5a01866a2609c4b324134c789d1320f8942";
const STAKER = "0x34d88c92253806aaa31362d0b8648c6da9b14ef8";
const STAKER2 = "0x9acf92b35c41840fae8814b7de173fe4a02b20b6";
const DEFAULT_GAME = 1;   // the Sentiment game "satori": hourly stream, pays one side against the other
const DEFAULT_STREAM = 1;
const POOL_GAME = 2;      // SATORI/USDC: a daily Uniswap stream, pays every right prediction
const POOL_STREAM = 2;

// Calls of the hub that is live today which the new build no longer has.
const OLD_HUB = [
  "function engineLock(address user, uint24 untilRound)",
  "function lockUntilUndelegation(address user)",
  "function setVoteLockGovernor(address g)",
  "function voteLock(address user, uint256 untilRound)",
];

// What a tried call did (see `probe`).
const NO_DATA = "reverts with no data";
const REFUSED = "Unauthorized";
const FREE = "ok, not locked";
const LOCKED = "ok, locked";
const BLIND = "ok, not locked, not marked";   // staked, and the hook will never report its sends
const FOLLOWS = "sent, pool follows";   // the new rewards took the tokens out of the predictor's pool
const KEEPS = "sent, pool keeps it";    // the old rewards saw the send and left the pool as it was
const UNSEEN = "sent, unseen";          // the hook's call failed and was let through: no bookkeeping at all
const row = (markedPredicts, newPredicts, newStakes, lateStake, stakerLeaves, nextRoundAccrues, stakerSends) =>
  ({ markedPredicts, newPredicts, newStakes, lateStake, stakerLeaves, nextRoundAccrues, stakerSends });
const NEW_CODE = row(FREE, FREE, FREE, FREE, "ok", "ok", FOLLOWS);
const OLD_CODE = row(LOCKED, LOCKED, LOCKED, LOCKED, "ok", "ok", KEEPS);
const SHUT = row(REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, REFUSED, UNSEEN);

// The rollback's five calls, and every order they can be sent in.
const CALLS = ["engine", "rewards", "hub", "controller", "hook"];
const setOf = (calls) => CALLS.filter((x) => calls.includes(x)).join("+") || "none";
const orderings = (xs) => (xs.length < 2 ? [xs] : xs.flatMap((x) => orderings(xs.filter((y) => y !== x)).map((rest) => [x, ...rest])));

async function as(addr) {
  await network.provider.send("hardhat_impersonateAccount", [addr]);
  await network.provider.send("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
  return ethers.getSigner(addr);
}

// A wallet with no history on Base.
const fresh = (name) => as(ethers.getAddress("0x" + ethers.id("LockFreeRollback " + name).slice(26)));

async function clock(round, hh, mm) {
  const target = Number(round) * DAY + hh * 3600 + mm * 60;
  if ((await time.latest()) < target) await time.increaseTo(target);
  expect(Math.floor((await time.latest()) / 3600)).to.equal(Number(round) * 24 + hh);
}

const word = async (addr, slot) => BigInt(await ethers.provider.getStorage(addr, slot));
const layout = (name, label) => BigInt(require(`../storage-layouts/${name}.json`).find((e) => e.label === label).slot);
const under = (base, ...keys) => keys.reduce(
  (s, k) => BigInt(ethers.solidityPackedKeccak256(["uint256", "uint256"], [BigInt(k), s])), base);
const low128 = (x) => x & ((1n << 128n) - 1n);

const logs = (receipt, contract, name) => receipt.logs
  .filter((l) => l.address.toLowerCase() === String(contract.target).toLowerCase())
  .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
  .filter((l) => l && l.name === name);

describe("[fork] rolling the lock-free cutover back on live Base state", function () {
  this.timeout(1_800_000);

  let token, hub, oldHub, engine, rewards, registry, controller, safe;
  let predictor, predictor2, idlePredictor, poolAddress;
  let R0, R1, R2, R3, R4;
  let beforeRollback;
  const live = {}, next = {}, pre = {}, c = {}, kept = {};
  const errors = {};
  const report = [];
  const say = (k, v) => report.push([k, v]);

  // ---- reads the contracts have no getter for (the layouts are append-only: one slot under either code) ----
  const poolOf = (p) => word(A.rewards, under(layout("SatoriRewards", "_delegatePowerForRate"), p));
  const waitingOf = async (p) =>
    (await word(A.rewards, under(layout("SatoriRewards", "_delegatePoolPending"), p))) & ((1n << 224n) - 1n);
  const unsettled = (user, round) =>
    word(A.rewards, under(layout("SatoriRewards", "_unsettledPredictionCount"), user, round));
  const roundStake = async (user, round) => {
    const s = under(layout("SatoriRewards", "_roundStake"), user, round);
    const [w0, w1] = [await word(A.rewards, s), await word(A.rewards, s + 1n)];
    return { power: low128(w0), own: w0 >> 128n, lostOwn: low128(w1), lostDel: w1 >> 128n };
  };
  const still = async (user) => {
    const w = await word(A.engine, under(layout("SatoriEngine", "_still"), user));
    return { round: w & 0xffffffn, low: w >> 24n };
  };
  // SatoriEngine.PR_UNPAID_OFFSET (50) in either of the two 119-bit prediction slots.
  const holdsWin = async (user, game) => {
    const w = await word(A.engine, under(layout("SatoriEngine", "userPredictions"), user, game));
    return ((w >> 50n) & 1n) === 1n || ((w >> 169n) & 1n) === 1n;
  };
  // Predictions in a wallet's two slots for a game that are made and not scored (SatoriEngine PR_*).
  const pendingOf = async (user, game) => {
    const w = await word(A.engine, under(layout("SatoriEngine", "userPredictions"), user, game));
    return [w, w >> 119n].filter((pred) => (pred & 3n) !== 0n && ((pred >> 3n) & 1n) === 0n).length;
  };
  const power = (who) => rewards.getPredictionPower(who.address || who);
  const lockOf = (who) => token.lockUntil(who.address || who, 0);

  // ---- acts ----
  async function predict(who, ...games) {
    const tx = await engine.connect(who).predictMultipleWithPayloads(games.map((gameId) => ({ gameId, payload: UP })));
    return logs(await tx.wait(), engine, "PredictionMade").map((l) => l.args);
  }
  const send = (from, to, amount) => token.connect(from).transfer(to.address || to, amount);
  const stake = (who, to) => hub.connect(who).delegatePredictionPower(to.address || to);
  const unstake = (who) => hub.connect(who).delegatePredictionPower(ethers.ZeroAddress);

  // Settles a wallet's predictions of a game and answers, for a round, what was scored and
  // what was paid in all (the predictor's part and its stakers').
  async function settle(who, game) {
    const receipt = await (await engine.settlePrediction(who.address || who, game)).wait();
    return (round) => {
      const scored = logs(receipt, engine, "PredictionScored").find((l) => l.args.round === round);
      const split = logs(receipt, rewards, "RewardSplit").find((l) => l.args.round === round);
      return {
        scored: !!scored,
        right: !!scored && scored.args.correct,
        paid: split ? split.args.predictorAmount + split.args.delegatorAmount : 0n,
        toPredictor: split ? split.args.predictorAmount : 0n,
      };
    };
  }

  // Claims and checks the mint against the token and the hub. A reward is credited less 5% (REFERRAL_BPS).
  async function claimAll(who) {
    const owed = await rewards.unclaimedRewards(who.address);
    const [had, supply, minted] = [await token.balanceOf(who.address), await token.totalSupply(), await hub.onChainMinted()];
    await hub.connect(who)["claim()"]();
    expect(await token.balanceOf(who.address)).to.equal(had + owed);
    expect(await token.totalSupply()).to.equal(supply + owed);
    expect(await hub.onChainMinted()).to.equal(minted + owed);
    return owed;
  }

  // The pool's tick, written straight into its slot0 (Uniswap v3: sqrtPrice in 160 bits, then the tick in 24).
  // No swap has happened since the fork, so the stream's TWAP reads exactly this tick.
  async function landPoolValue(round, hh, mm) {
    await clock(round, hh, mm);
    const [, , , , , latest] = await registry.getLatestUpdateInfo(POOL_STREAM);
    const raw = await word(poolAddress, 0);
    const tick = BigInt.asIntN(24, (raw >> 160n) & 0xffffffn);
    const up = (tick > latest ? tick : latest) + 100n;
    const moved = (raw & ~(0xffffffn << 160n)) | (BigInt.asUintN(24, up) << 160n);
    await network.provider.send("hardhat_setStorageAt", [poolAddress, "0x0", ethers.toBeHex(moved, 32)]);
    await registry.updateValues([POOL_STREAM]);
    const [, hour, , , , value] = await registry.getLatestUpdateInfo(POOL_STREAM);
    expect(hour).to.equal(BigInt(round) * 24n + BigInt(hh));
    expect(value).to.equal(up);
  }

  // ---- what a call does, tried and undone ----
  function why(e) {
    let data;
    for (const x of [e, e && e.error, e && e.info && e.info.error, e && e.cause]) {
      if (x && typeof x.data === "string") { data = x.data; break; }
      if (x && x.data && typeof x.data.data === "string") { data = x.data.data; break; }
    }
    if (data === undefined) {
      const m = /return data: (0x[0-9a-fA-F]*)/.exec(String(e && e.message));
      if (m) data = m[1];
    }
    if (data === undefined) {
      const n = /custom error '([A-Za-z0-9_]+)\(/.exec(String(e && e.message));
      return n ? n[1] : "?? " + String(e && e.message).slice(0, 160);
    }
    if (data === "0x" || data === "") return NO_DATA;
    return errors[data.slice(0, 10)] || data.slice(0, 10);
  }

  async function tried(act, then) {
    const snap = await takeSnapshot();
    try {
      await (await act()).wait();
      return then ? await then() : "ok";
    } catch (e) {
      return why(e);
    } finally {
      await snap.restore();
    }
  }

  // What the people in this rehearsal can do right now. M is marked participated and has
  // not predicted this round; U has never predicted or staked and stakes with P, which has
  // not predicted this round, or (lateStake) with W1, which has; N is staked with P.
  async function probe() {
    const game = [{ gameId: DEFAULT_GAME, payload: UP }];
    const lockAfter = (who) => async () => ((await token.transferLockedUntil(who.address)) === 0n ? FREE : LOCKED);
    const stakeAfter = async () => (await lockAfter(c.U)()) + ((await token.hasParticipated(c.U.address)) ? "" : ", not marked");
    const out = {};
    out.markedPredicts = await tried(() => engine.connect(c.M).predictMultipleWithPayloads(game, GAS), lockAfter(c.M));
    out.newPredicts = await tried(() => engine.connect(c.U).predictMultipleWithPayloads(game, GAS), lockAfter(c.U));
    out.newStakes = await tried(() => hub.connect(c.U).delegatePredictionPower(c.P.address, GAS), stakeAfter);
    out.lateStake = await tried(() => hub.connect(c.U).delegatePredictionPower(c.W1.address, GAS), stakeAfter);
    out.stakerLeaves = await tried(() => hub.connect(c.N).delegatePredictionPower(ethers.ZeroAddress, GAS));
    out.nextRoundAccrues = await tried(async () => {
      await time.increaseTo((Number(await token.getCurrentRound()) + 1) * DAY + 60);
      return hub.syncEmission(GAS);
    });
    const figure = async () => (await rewards.predictionDelegateInfo(c.P.address)).power;
    const [poolBefore, figureBefore] = [await poolOf(c.P.address), await figure()];
    out.stakerSends = await tried(() => token.connect(c.N).transfer(c.rich.address, E(1), GAS), async () => {
      if ((await poolOf(c.P.address)) === poolBefore - E(1)) return FOLLOWS;
      return (await figure()) === figureBefore - E(1) ? KEEPS : UNSEEN;
    });
    return out;
  }

  const rollbackCall = {
    engine: () => engine.connect(safe).upgradeTo(live.engineImpl),
    rewards: () => rewards.connect(safe).upgradeTo(live.rewardsImpl),
    hub: () => hub.connect(safe).upgradeTo(live.hubImpl),
    controller: () => token.connect(safe).setController(live.controller),
    hook: () => token.connect(safe).setHook(live.hook),
  };

  async function cutover() {
    await engine.connect(safe).upgradeTo(next.engineImpl);
    await rewards.connect(safe).upgradeTo(next.rewardsImpl);
    await hub.connect(safe).upgradeTo(next.hubImpl);
    await token.connect(safe).setController(await controller.getAddress());
    await token.connect(safe).setHook(await controller.getAddress());
  }

  before(async function () {
    if (network.config.chainId !== 8453) throw new Error("run with HARDHAT_CHAIN_ID=8453");
    const forking = { jsonRpcUrl: BASE_RPC };
    if (process.env.FORK_BLOCK) forking.blockNumber = Number(process.env.FORK_BLOCK);
    await network.provider.request({ method: "hardhat_reset", params: [{ forking }] });
    // Reads at the fork block itself need Base's hardfork history, which hardhat
    // does not have; one local block on top and every read is a local one.
    await network.provider.send("hardhat_mine", ["0x1"]);
    token = await ethers.getContractAt("SatoriToken", A.token);
    hub = await ethers.getContractAt("SatoriHub", A.hub);
    oldHub = new ethers.Contract(A.hub, OLD_HUB, ethers.provider);
    engine = await ethers.getContractAt("SatoriEngine", A.engine);
    rewards = await ethers.getContractAt("SatoriRewards", A.rewards);
    registry = await ethers.getContractAt("SatoriRegistry", A.registry);
    for (const name of ["SatoriToken", "SatoriHub", "SatoriEngine", "SatoriRewards", "SatoriController", "SatoriRegistry"]) {
      new ethers.Interface(artifacts.readArtifactSync(name).abi).forEachError((e) => { errors[e.selector] = e.name; });
    }

    // The Safe holds every authority the rollback and its repairs need.
    safe = await as(await token.upgradeAuthority());
    expect(await token.wiringAuthority()).to.equal(safe.address);
    expect(await token.freezeAuthority()).to.equal(safe.address);

    // What is live, read from the proxies and the token, not from the book.
    live.engineImpl = await engine.implementation();
    live.rewardsImpl = await rewards.implementation();
    live.hubImpl = await hub.implementation();
    live.controller = await token.controller();
    live.hook = await token.hook();
    if (live.controller !== ethers.getAddress(A.hub) || live.hook !== ethers.getAddress(A.hub)) {
      throw new Error("the token's controller or hook is no longer the hub: the cutover is live, and this rehearses the state before it");
    }
    say("fork block", await ethers.provider.getBlockNumber());
    say("live implementations: engine, rewards, hub", `${live.engineImpl} ${live.rewardsImpl} ${live.hubImpl}`);
    say("  the book has the same three",
      live.engineImpl === A.engineImpl && live.rewardsImpl === A.rewardsImpl && live.hubImpl === A.hubImpl);

    predictor = (await rewards.predictionDelegateInfo(STAKER)).delegate;
    predictor2 = (await rewards.predictionDelegateInfo(STAKER2)).delegate;
    idlePredictor = (await rewards.predictionDelegateInfo(IDLE_STAKER)).delegate;
    for (const p of [predictor, predictor2, idlePredictor]) expect(p).to.not.equal(ethers.ZeroAddress);
    [, poolAddress] = await registry.getDataStreamInfo(POOL_STREAM);

    for (const name of ["rich", "anyone", "N", "P", "W1", "W2", "M", "U", "mule", "F", "G"]) c[name] = await fresh(name);

    // The next round begins, still under the live code; everything is recorded here.
    pre.round = await token.getCurrentRound();
    R0 = pre.round + 1n;
    [R1, R2, R3, R4] = [R0 + 1n, R0 + 2n, R0 + 3n, R0 + 4n];
    await clock(R0, 0, 1);
    say("live round at the fork; the rehearsal's five rounds", `${pre.round}; ${R0} to ${R4}`);

    pre.supply = await token.totalSupply();
    pre.onChainMinted = await hub.onChainMinted();
    pre.merkleMinted = await hub.merkleMinted();
    pre.reserve = await hub.merkleReserveCumulative();
    pre.accrued = await token.generalAccrued();
    pre.power = await rewards.getPredictionPower(predictor);
    pre.power2 = await rewards.getPredictionPower(predictor2);
    pre.idlePower = await rewards.getPredictionPower(idlePredictor);
    pre.stakerBal = await token.balanceOf(STAKER);
    pre.staker2Bal = await token.balanceOf(STAKER2);
    pre.stakerPool = await poolOf(predictor);
    // What the staker received since it staked (a claim) is in its balance and not in the pool
    // until its first send books the wallet's balance: the pool follows the balance from then.
    pre.unbooked = pre.stakerBal - pre.stakerPool;
    pre.predictedGames = await engine.predictedStreamsCount(predictor, pre.round);
    pre.lock = {};
    pre.marked = {};
    for (const w of [IDLE_STAKER, STAKER, STAKER2]) {
      pre.lock[w] = await lockOf(w);
      pre.marked[w] = await token.hasParticipated(w);
    }
    // Every pointer the three proxies hold, as raw storage: engine slots 2-9, rewards 1-8, hub 0-5.
    pre.pointers = [];
    for (const [addr, from, to] of [[A.engine, 2, 9], [A.rewards, 1, 8], [A.hub, 0, 5]]) {
      for (let s = from; s <= to; s++) pre.pointers.push([addr, s, await word(addr, s)]);
    }
    // The live predictor's packed predictions on the pool game, with what it has pending.
    pre.poolGameSlot = await word(A.engine, under(layout("SatoriEngine", "userPredictions"), predictor, POOL_GAME));
    pre.pending = await pendingOf(predictor, POOL_GAME);
  });

  after(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [] });
    console.log("\n  -- lock-free rollback rehearsal --");
    for (const [k, v] of report) console.log(`  ${String(k).padEnd(64)} ${v}`);
    console.log("");
  });

  it("before: the three live stakers hold the indefinite lock and cannot send", async function () {
    for (const w of [IDLE_STAKER, STAKER, STAKER2]) {
      expect(pre.lock[w]).to.equal(INDEFINITE);
      expect(pre.marked[w]).to.equal(true);
    }
    await expect(send(await as(STAKER), safe, E(1))).to.be.revertedWithCustomError(token, "Locked");
  });

  it("the cutover, as the Safe: three upgrades, then the controller and the hook", async function () {
    const engineImpl = await (await ethers.getContractFactory("SatoriEngine")).deploy();
    const rewardsImpl = await (await ethers.getContractFactory("SatoriRewards"))
      .deploy(A.voting, await rewards.admin(), await rewards.marketingFeeRecipient());
    const hubImpl = await (await ethers.getContractFactory("SatoriHub"))
      .deploy(A.token, A.engine, A.voting, A.rewards, A.registry, A.games, A.bounties);
    controller = await (await ethers.getContractFactory("SatoriController")).deploy(A.token, A.hub);
    for (const x of [engineImpl, rewardsImpl, hubImpl, controller]) await x.waitForDeployment();
    next.engineImpl = await engineImpl.getAddress();
    next.rewardsImpl = await rewardsImpl.getAddress();
    next.hubImpl = await hubImpl.getAddress();

    await cutover();

    expect(await token.controller()).to.equal(await controller.getAddress());
    expect(await token.hook()).to.equal(await controller.getAddress());
    expect(await hub.implementation()).to.equal(next.hubImpl);
    expect(await engine.implementation()).to.equal(next.engineImpl);
    expect(await rewards.implementation()).to.equal(next.rewardsImpl);
    expect(await power(predictor)).to.equal(pre.power);
  });

  it("round one under the new code: live stakers are unlocked and send while staked, a new wallet stakes and is not locked, wallets predict with their own tokens and are not locked", async function () {
    for (const w of [IDLE_STAKER, STAKER, STAKER2]) {
      await controller.connect(c.anyone).unlock(w);
      expect(await token.transferLockedUntil(w)).to.equal(0);
    }

    // A live staker sends 6,000 while staked; they fund everyone else here.
    await send(await as(IDLE_STAKER), c.rich, E(6000));
    expect((await rewards.predictionDelegateInfo(IDLE_STAKER)).delegate).to.equal(idlePredictor);
    expect(await power(idlePredictor)).to.equal(pre.idlePower - E(6000));
    for (const [who, amount] of [["N", 1000], ["W1", 500], ["M", 100], ["U", 100]]) await send(c.rich, c[who], E(amount));

    // N has never been marked. It stakes with P, which holds nothing.
    expect(await token.hasParticipated(c.N.address)).to.equal(false);
    await stake(c.N, c.P);
    expect(await token.hasParticipated(c.N.address)).to.equal(true);
    expect(await token.transferLockedUntil(c.N.address)).to.equal(0);
    expect(await power(c.P)).to.equal(0);                       // it counts from the next round

    // W1 and M predict with their own tokens: marked, not locked, nothing counted in their first round.
    for (const w of [c.W1, c.M]) {
      const [made] = await predict(w, DEFAULT_GAME);
      expect(made.predictionPower).to.equal(0);
      expect(await token.hasParticipated(w.address)).to.equal(true);
      expect(await token.transferLockedUntil(w.address)).to.equal(0);
    }

    // The live predictor predicts on its staked-in power, then its staker sends half.
    const [made] = await predict(await as(predictor), DEFAULT_GAME);
    expect(made.predictionPower).to.equal(pre.power);
    kept.half = pre.stakerBal / 2n;
    await send(await as(STAKER), c.rich, kept.half);
    expect(await power(predictor)).to.equal(pre.power - kept.half);
    expect((await roundStake(predictor, R0)).lostDel).to.equal(kept.half);
    say("live staker sent half while staked: its predictor's power", `${fmt(pre.power)} -> ${fmt(pre.power - kept.half)}`);

    await landPoolValue(R0, 23, 40);
  });

  it("round two under the new code: the new stake counts, last round's predictions are settled, three wallets predict the pool game, one of them hours after the others", async function () {
    await clock(R1, 0, 1);
    const accrued = await token.generalAccrued();
    await hub.syncEmission();
    expect(await token.generalAccrued()).to.be.gt(accrued);

    // N's 1,000 count now: P predicts the pool game with exactly that. M predicts it with its own 100.
    expect(await power(c.P)).to.equal(E(1000));
    const [early] = await predict(c.P, POOL_GAME);
    expect(early.predictionPower).to.equal(E(1000));
    expect(early.hour).to.equal(R1 * 24n);
    const [own] = await predict(c.M, POOL_GAME);
    expect(own.predictionPower).to.equal(E(100));
    // M sends 40 away after predicting: the new code will pay that prediction on the 60 that stayed.
    await send(c.M, c.rich, E(40));
    expect(await roundStake(c.M.address, R1)).to.deep.equal({ power: E(100), own: E(100), lostOwn: E(40), lostDel: 0n });

    // Settled under the new code: last round's default-game predictions.
    await registry.updateValues([DEFAULT_STREAM]);
    for (const who of [c.W1.address, c.M.address, predictor]) {
      await engine.settlePrediction(who, DEFAULT_GAME);
      expect((await engine.predictions(who, DEFAULT_GAME, R0)).scored).to.equal(true);
      expect(await unsettled(who, R0)).to.equal(0);
    }

    // The pool stream's value for this round lands, and W1 predicts the same game after it
    // with its own 500: its two scoring values are the next two rounds'.
    await landPoolValue(R1, 23, 10);
    await clock(R1, 23, 15);
    expect(await power(c.W1)).to.equal(E(500));
    const [late] = await predict(c.W1, POOL_GAME);
    expect(late.predictionPower).to.equal(E(500));
    expect(late.hour).to.equal(R1 * 24n + 23n);
    expect(await token.transferLockedUntil(c.W1.address)).to.equal(0);
  });

  it("round three under the new code: a wallet predicts and stays free, a staker leaves, and a right prediction is scored with its payment held", async function () {
    await clock(R2, 0, 1);

    const [own] = await predict(c.W1, DEFAULT_GAME);
    expect(own.predictionPower).to.equal(E(500));
    expect(await token.transferLockedUntil(c.W1.address)).to.equal(0);
    expect(await roundStake(c.W1.address, R2)).to.deep.equal({ power: E(500), own: E(500), lostOwn: 0n, lostDel: 0n });

    // predictor2 predicts on STAKER2's stake, then STAKER2 unstakes: under the new code that
    // takes its stake out of the prediction and bars it from predicting this round.
    const [staked] = await predict(await as(predictor2), DEFAULT_GAME);
    expect(staked.predictionPower).to.equal(pre.power2);
    const s2 = await as(STAKER2);
    await unstake(s2);
    expect((await roundStake(predictor2, R2)).lostDel).to.equal(pre.staker2Bal);
    expect(await token.transferLockedUntil(STAKER2)).to.equal(0);
    await expect(engine.connect(s2).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: UP }]))
      .to.be.revertedWithCustomError(engine, "Locked");

    // The pool stream's next value: P's call of last round is right. W1 predicted the same
    // game in a later hour of that round and that hour is not decided yet, so the new engine
    // scores P's prediction and holds its payment (SatoriEngine._rightWeightOf).
    await landPoolValue(R2, 22, 40);
    const held = (await settle(c.P, POOL_GAME))(R1);
    expect(held).to.deep.equal({ scored: true, right: true, paid: 0n, toPredictor: 0n });
    expect(await holdsWin(c.P.address, POOL_GAME)).to.equal(true);
    expect(await rewards.unclaimedRewards(c.P.address)).to.equal(0);
    expect(await unsettled(c.P.address, R1)).to.equal(1);

    beforeRollback = await takeSnapshot();
  });

  it("the rollback's five calls end in the same place in any order; sent one by one, 12 of the 120 orders let nobody predict or stake unlocked on the way: the engine first, and rewards before the hub", async function () {
    // What each of the 32 sets of calls leaves people able to do. The calls do not depend
    // on each other, so what a set leaves does not depend on the order it was sent in.
    const after = {};
    for (let mask = 0; mask < 32; mask++) {
      const sent = CALLS.filter((_, i) => mask & (1 << i));
      for (const call of sent) await rollbackCall[call]();
      after[setOf(sent)] = await probe();
      await beforeRollback.restore();
    }
    expect(after.none).to.deep.equal(NEW_CODE);
    expect(after[setOf(CALLS)]).to.deep.equal(OLD_CODE);

    const between = (order) => [1, 2, 3, 4].map((n) => after[setOf(order.slice(0, n))]);
    // The order used below. Shut from the first call: the old engine asks the new rewards
    // and the new hub for what they no longer have. After the third the old hub is refused
    // by the token until it is the controller again; until the hook is back, transfers go unseen.
    expect(between(CALLS)).to.deep.equal([
      row(NO_DATA, NO_DATA, NO_DATA, NO_DATA, "ok", "ok", UNSEEN),
      row(NO_DATA, NO_DATA, NO_DATA, NO_DATA, NO_DATA, "ok", UNSEEN),
      SHUT,
      row(LOCKED, LOCKED, LOCKED, LOCKED, "ok", "ok", UNSEEN),
    ]);
    // The cutover undone back to front: a marked wallet predicts with no lock at every step,
    // and once the old hub is in a new staker goes in unlocked and unmarked.
    expect(between(["hook", "controller", "hub", "rewards", "engine"])).to.deep.equal([
      row(FREE, FREE, FREE, FREE, "ok", "ok", UNSEEN),
      row(FREE, REFUSED, REFUSED, REFUSED, "ok", NO_DATA, UNSEEN),
      row(FREE, REFUSED, BLIND, BLIND, "ok", "ok", FOLLOWS),
      row(FREE, REFUSED, LOCKED, LOCKED, "ok", "ok", KEEPS),
    ]);

    // A set is open when someone predicts or stakes under it and comes out unlocked, with
    // the code half old: every set without the engine, and the hub back without rewards.
    const comesOutUnlocked = (p) => [p.markedPredicts, p.newPredicts, p.newStakes, p.lateStake].some((x) => x === FREE || x === BLIND);
    const sets = Object.keys(after).filter((set) => set !== "none" && set !== setOf(CALLS));
    const has = (set, call) => set.split("+").includes(call);
    expect(sets.filter((set) => comesOutUnlocked(after[set])))
      .to.deep.equal(sets.filter((set) => !has(set, "engine") || (has(set, "hub") && !has(set, "rewards"))));
    const safe = orderings(CALLS).filter((order) => !between(order).some(comesOutUnlocked));
    expect(safe).to.have.length(12);
    expect(safe.every((order) => order[0] === "engine" && order.indexOf("rewards") < order.indexOf("hub"))).to.equal(true);
    expect(safe).to.deep.include(CALLS);

    CALLS.slice(0, 4).forEach((call, i) =>
      say(i ? "" : "between the calls, in the order used", `after ${call}: ${Object.values(between(CALLS)[i]).join(" | ")}`));
  });

  it("the rollback, as the Safe: engine, rewards and hub back on the live implementations, then the controller and the hook back on the hub", async function () {
    for (const step of ["engine", "rewards", "hub", "controller", "hook"]) await rollbackCall[step]();

    expect(await engine.implementation()).to.equal(live.engineImpl);
    expect(await rewards.implementation()).to.equal(live.rewardsImpl);
    expect(await hub.implementation()).to.equal(live.hubImpl);
    expect(await token.controller()).to.equal(live.controller);
    expect(await token.hook()).to.equal(live.hook);
    await expect(engine.stillBalance(c.N.address)).to.be.reverted;      // the new engine's view is gone
    expect(await probe()).to.deep.equal(OLD_CODE);
  });

  it("after the rollback what was recorded before the cutover reads as it did (every pointer of the three proxies, the supply, the mint counters, pending predictions, who is staked with whom); the locks the cutover cleared stay cleared", async function () {
    for (const [addr, slot, value] of pre.pointers) expect(await word(addr, slot), `${addr} slot ${slot}`).to.equal(value);
    expect(await token.totalSupply()).to.equal(pre.supply);
    expect(await hub.onChainMinted()).to.equal(pre.onChainMinted);
    expect(await hub.merkleMinted()).to.equal(pre.merkleMinted);
    expect(await engine.predictedStreamsCount(predictor, pre.round)).to.equal(pre.predictedGames);
    expect(await word(A.engine, under(layout("SatoriEngine", "userPredictions"), predictor, POOL_GAME))).to.equal(pre.poolGameSlot);
    for (const [w, p] of [[STAKER, predictor], [IDLE_STAKER, idlePredictor]]) {
      expect((await rewards.predictionDelegateInfo(w)).delegate).to.equal(p);
      expect(await token.hasParticipated(w)).to.equal(true);
    }
    // Moved by what the wallets did and by three rounds passing, not by the two upgrades.
    expect(await power(predictor)).to.equal(pre.power - kept.half);
    expect(await power(idlePredictor)).to.equal(pre.idlePower - E(6000));
    expect(await hub.merkleReserveCumulative()).to.be.gt(pre.reserve);
    expect(await token.generalAccrued()).to.be.gt(pre.accrued);

    // Not restored: the rollback sets no lock.
    // Repair: the Safe's batch further down, in the same batch as the rollback.
    for (const w of [STAKER, IDLE_STAKER]) {
      expect(pre.lock[w]).to.equal(INDEFINITE);
      expect(await lockOf(w)).to.equal(0);
    }
  });

  it("a prediction made under the new code and not yet scored settles under the old code and is paid, on all it was made with: the old code does not read what the new code recorded as gone", async function () {
    expect((await roundStake(c.M.address, R1)).lostOwn).to.equal(E(40));
    const win = (await settle(c.M, POOL_GAME))(R1);
    expect(win.scored && win.right).to.equal(true);
    expect(win.paid).to.be.gt(0);
    expect(win.toPredictor).to.equal(win.paid);                          // M has no stakers
    expect(await rewards.unclaimedRewards(c.M.address)).to.equal(win.paid - win.paid * 500n / 10000n);
    await claimAll(c.M);
    kept.paidM = win.paid;
    say("M's 100 on the pool game, made new, settled old: paid", `${fmt(win.paid)} SATORI`);
  });

  it("after the rollback a wallet unlocked at the cutover and still staked is free: it sends 1,000 and its predictor's pool still counts them; the old lock calls answer nobody, the Safe included", async function () {
    expect(await lockOf(STAKER)).to.equal(0);
    expect(await poolOf(predictor)).to.equal(pre.stakerPool + pre.unbooked - kept.half);
    await send(await as(STAKER), c.rich, E(1000));
    expect(await token.balanceOf(STAKER)).to.equal(pre.stakerBal - kept.half - E(1000));
    expect(await poolOf(predictor)).to.equal(pre.stakerPool + pre.unbooked - kept.half);
    expect(await power(predictor)).to.equal(pre.power - kept.half);

    for (const who of [c.anyone, safe]) {
      await expect(oldHub.connect(who).lockUntilUndelegation(STAKER)).to.be.revertedWithCustomError(hub, "Unauthorized");
      await expect(oldHub.connect(who).engineLock(STAKER, INDEFINITE)).to.be.revertedWithCustomError(hub, "Unauthorized");
      await expect(token.connect(who).setLock(STAKER, 0, INDEFINITE)).to.be.revertedWithCustomError(token, "Unauthorized");
    }
  });

  it("after the rollback a wallet staked under the new code sends 600 of its 1,000 while staked and its predictor's pool still counts 1,000; passed back and sent out again, the same 600 add 1,800 to the pool", async function () {
    expect(await lockOf(c.N)).to.equal(0);
    expect(await poolOf(c.P.address)).to.equal(E(1000));
    await send(c.N, c.mule, E(600));
    expect(await token.balanceOf(c.N.address)).to.equal(E(400));
    expect(await power(c.P)).to.equal(E(1000));

    // The old code books what a staker receives and has only a stub for what it sends
    // (SatoriRewards.syncPredictionDelegation, live: the lock was what made a send impossible).
    // Repair: lock every staked wallet in the rollback's own batch (the Safe, below). A pool
    // that has already grown comes down only when its staker unstakes.
    for (let i = 0; i < 3; i++) {
      await send(c.mule, c.N, E(600));
      if (i < 2) await send(c.N, c.mule, E(600));
    }
    expect(await token.balanceOf(c.N.address)).to.equal(E(1000));
    expect(await token.balanceOf(c.mule.address)).to.equal(0);
    expect(await poolOf(c.P.address)).to.equal(E(1000));
    expect(await waitingOf(c.P.address)).to.equal(E(1800));             // counts from the next round
  });

  it("after the rollback a wallet that predicted under the new code this round sends its 500 and a second wallet predicts with them the same round", async function () {
    const counted = (await engine.predictions(c.W1.address, DEFAULT_GAME, R2)).rawPredictionPower;
    expect(counted).to.be.closeTo(E(500), 1n << 40n);                   // the engine keeps power to 2^40 wei
    expect(await lockOf(c.W1)).to.equal(0);
    expect(await token.hasParticipated(c.W1.address)).to.equal(true);   // the new engine's mark stays: harmless

    // Repair: in the rollback's batch the Safe sets the lock the old engine would have set,
    // round+1, on every wallet that predicted under the new code this round or the last.
    const repaired = await takeSnapshot();
    await token.connect(safe).setController(safe.address);
    await token.connect(safe).setLock(c.W1.address, 0, R2 + 1n);
    await token.connect(safe).setController(live.controller);
    await expect(send(c.W1, c.W2, E(500))).to.be.revertedWithCustomError(token, "Locked");
    await repaired.restore();

    await send(c.W1, c.W2, E(500));
    const [second] = await predict(c.W2, DEFAULT_GAME);
    expect(second.predictionPower).to.equal(E(500));
    expect((await engine.predictions(c.W1.address, DEFAULT_GAME, R2)).rawPredictionPower).to.equal(counted);
    expect((await engine.predictions(c.W2.address, DEFAULT_GAME, R2)).rawPredictionPower).to.equal(counted);
    expect(await lockOf(c.W2)).to.equal(R2 + 1n);                       // the chain stops at the second wallet
  });

  it("after the rollback a wallet that unstaked under the new code this round predicts with the tokens its predictor already predicted with", async function () {
    const viaPredictor = (await engine.predictions(predictor2, DEFAULT_GAME, R2)).rawPredictionPower;
    expect(viaPredictor).to.be.closeTo(pre.power2, 1n << 40n);
    const own = await power(STAKER2);
    expect(own).to.be.gte(pre.staker2Bal);

    // Repair: the same lock as above, round+1, on every wallet that unstaked under the new code this round.
    const [made] = await predict(await as(STAKER2), DEFAULT_GAME);
    expect(made.predictionPower).to.equal(own);
    expect(await lockOf(STAKER2)).to.equal(R2 + 1n);
  });

  it("applied again in the round of the rollback, the new code counts tokens that arrived while the old code was in", async function () {
    const again = await takeSnapshot();
    const had = await token.balanceOf(c.M.address);
    await send(c.rich, c.M, E(400));
    const held = had + E(400);
    await cutover();
    // Under the new code alone a receipt counts from the next round. The engine's record of
    // the round's lowest balance has a gap where the old code ran.
    // Repair: put the new code back at the start of a round, not in the rollback's round.
    expect(await engine.stillBalance(c.M.address)).to.equal(held);
    await send(c.rich, c.M, E(50));                                     // a receipt the new code does see
    expect(await token.balanceOf(c.M.address)).to.equal(held + E(50));
    expect(await engine.stillBalance(c.M.address)).to.equal(held);
    const [made] = await predict(c.M, DEFAULT_GAME);
    expect(made.predictionPower).to.equal(held);
    await again.restore();
  });

  it("under the old code again a fresh wallet's round is ordinary: predicting locks it through the next round, staking locks and marks, unstaking locks for a round and unmarks, emission is reported", async function () {
    await send(c.rich, c.F, E(300));
    await send(c.rich, c.G, E(200));
    const [made] = await predict(c.F, POOL_GAME);
    expect(made.predictionPower).to.equal(E(300));                      // counted at once, as before
    expect(await lockOf(c.F)).to.equal(R2 + 1n);
    expect(await token.hasParticipated(c.F.address)).to.equal(false);
    await expect(send(c.F, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");

    await clock(R3, 0, 1);
    const accrued = await token.generalAccrued();
    await hub.syncEmission();
    expect(await token.generalAccrued()).to.be.gt(accrued);
    await expect(send(c.F, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");

    await stake(c.G, c.F);
    expect(await lockOf(c.G)).to.equal(INDEFINITE);
    expect(await token.hasParticipated(c.G.address)).to.equal(true);
    expect(await power(c.F)).to.equal(E(500));
    await expect(send(c.G, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");
    await unstake(c.G);
    expect(await lockOf(c.G)).to.equal(R3 + 1n);
    expect(await token.hasParticipated(c.G.address)).to.equal(false);
    expect(await power(c.F)).to.equal(E(300));
    await expect(engine.connect(c.G).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: UP }]))
      .to.be.revertedWithCustomError(engine, "Locked");
  });

  it("the round after, the predictor of the wallet that passed 600 back and forth predicts with 2,800 on its staker's 1,000 tokens", async function () {
    expect(await token.balanceOf(c.N.address)).to.equal(E(1000));
    expect(await power(c.P)).to.equal(E(2800));
    const made = await predict(c.P, DEFAULT_GAME, POOL_GAME);
    expect(made.map((m) => m.predictionPower)).to.deep.equal([E(1400), E(1400)]);
  });

  it("a win the new engine held is not paid by the old engine: settling does nothing and the wallet's round stays open", async function () {
    expect(await holdsWin(c.P.address, POOL_GAME)).to.equal(true);
    const win = (await settle(c.P, POOL_GAME))(R1);
    expect(win).to.deep.equal({ scored: false, right: false, paid: 0n, toPredictor: 0n });
    expect(await rewards.unclaimedRewards(c.P.address)).to.equal(0);
    // Repair: none under the old code. Roll back only when no win is held, or put the new
    // engine back before the wallet predicts that game twice more (both shown below).
    expect(await unsettled(c.P.address, R1)).to.equal(1);
    const asOldCodeReadsIt = await engine.predictions(c.P.address, POOL_GAME, R1);
    expect(asOldCodeReadsIt.scored).to.equal(true);
    expect(asOldCodeReadsIt.multiplier).to.equal(1n + (1n << 46n));     // the held flag, read as the multiplier's top bit
  });

  it("a prediction made under the new code whose values come after the rollback settles under the old code and is paid", async function () {
    await landPoolValue(R3, 22, 10);
    const win = (await settle(c.W1, POOL_GAME))(R1);
    expect(win.scored && win.right).to.equal(true);
    // Five times M's: 500 against M's whole 100, not the 60 that stayed its round.
    expect(win.paid).to.be.closeTo(5n * kept.paidM, kept.paidM / 10n ** 6n);
    await claimAll(c.W1);
    kept.paidW1 = win.paid;
    say("W1's 500 on the pool game, made new, settled old: paid", `${fmt(win.paid)} SATORI`);

    // And what the live predictor had pending on this game before the cutover, through all of it.
    expect(await pendingOf(predictor, POOL_GAME)).to.equal(pre.pending);
    await engine.settlePrediction(predictor, POOL_GAME);
    expect(await pendingOf(predictor, POOL_GAME)).to.equal(0);
    say("the live predictor's pool-game predictions pending since before the cutover", `${pre.pending}, settled under the old code`);
  });

  it("the old engine writes the wallet's second later prediction of that game over the held win: then not even the new engine pays it", async function () {
    await clock(R4, 0, 1);
    const lost = await takeSnapshot();
    await predict(c.P, POOL_GAME);
    expect(await holdsWin(c.P.address, POOL_GAME)).to.equal(false);
    expect((await engine.predictions(c.P.address, POOL_GAME, R1)).direction).to.equal(0);
    await cutover();
    expect((await settle(c.P, POOL_GAME))(R1).paid).to.equal(0);
    // Repair: an engine upgrade written for it; nothing that exists clears this count.
    expect(await unsettled(c.P.address, R1)).to.equal(1);
    await lost.restore();
  });

  it("the fresh wallet's prediction made under the old code is paid two rounds on, it claims, and its lock is over", async function () {
    await landPoolValue(R4, 21, 40);
    const win = (await settle(c.F, POOL_GAME))(R2);
    expect(win.scored && win.right).to.equal(true);
    expect(win.paid).to.be.gt(0);
    const claimed = await claimAll(c.F);
    await send(c.F, c.rich, E(300) + claimed);
    expect(await token.balanceOf(c.F.address)).to.equal(0);
  });

  it("the repair only the Safe can send: take the token's controller slot, set each staked wallet's lock, hand the slot back to the hub", async function () {
    const stakedWallets = [IDLE_STAKER, STAKER, c.N.address];
    await token.connect(safe).setController(safe.address);
    for (const w of stakedWallets) await token.connect(safe).setLock(w, 0, INDEFINITE);
    await token.connect(safe).setController(live.controller);
    for (const w of stakedWallets) {
      expect(await lockOf(w)).to.equal(INDEFINITE);
      await expect(send(await as(w), c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");
    }
    expect(await probe()).to.deep.equal(row(LOCKED, LOCKED, LOCKED, LOCKED, "ok", "ok", "Locked"));

    // It shuts the door; it does not take back what went through it.
    expect(await poolOf(c.P.address)).to.equal(E(2800));
    expect(await token.balanceOf(c.N.address)).to.equal(E(1000));
    expect(await poolOf(predictor)).to.equal(pre.stakerPool + pre.unbooked - kept.half);
    expect(await token.balanceOf(STAKER)).to.equal(pre.stakerBal - kept.half - E(1000));

    // That is the staker's own to do: it unstakes and restakes, the pool is its balance
    // again and the old code locks it as it always did.
    const s = await as(STAKER);
    await unstake(s);
    expect(await lockOf(STAKER)).to.equal(R4 + 1n);
    await stake(s, predictor);
    expect(await lockOf(STAKER)).to.equal(INDEFINITE);
    expect((await poolOf(predictor)) + (await waitingOf(predictor))).to.equal(await token.balanceOf(STAKER));

    // The one other lock the old hub has: the Safe names a vote-lock governor, which may
    // lock any wallet on lane B for 90 rounds a call. A timed lock, not the stake's.
    const laneB = await takeSnapshot();
    await oldHub.connect(safe).setVoteLockGovernor(safe.address);
    await oldHub.connect(safe).voteLock(c.rich.address, R4 + 90n);
    expect(await token.lockUntil(c.rich.address, 1)).to.equal(R4 + 90n);
    await expect(send(c.rich, c.F, E(1))).to.be.revertedWithCustomError(token, "Locked");
    await laneB.restore();
  });

  it("applied a second time, the new code pays the held win and reads none of its old per-round records, and it inherits the pool the old code let grow until that staker sends", async function () {
    await cutover();
    expect(await token.controller()).to.equal(await controller.getAddress());

    // The lowest-balance record is per round: STAKER's is four rounds old and is not read.
    expect(await still(STAKER)).to.deep.equal({ round: R0, low: pre.stakerBal - kept.half });
    expect(await engine.stillBalance(STAKER)).to.equal(await token.balanceOf(STAKER));

    // The record of W1's prediction in the rollback round never heard that its 500 left
    // under the old code, so settle will scale that prediction by nothing.
    expect(await token.balanceOf(c.W2.address)).to.equal(E(500));
    expect(await roundStake(c.W1.address, R2)).to.deep.equal({ power: E(500), own: E(500), lostOwn: 0n, lostDel: 0n });

    // The held win is paid now, on its round's right weight: P's 1,000 against W1's 500 and
    // M's 100, which the old code paid on both sides' weight. The round's slice goes out once.
    const settled = await settle(c.P, POOL_GAME);
    const win = settled(R1);
    expect(win.paid).to.be.closeTo(2n * kept.paidW1, kept.paidW1 / 10n ** 6n);
    // P's prediction of the round after the rollback was made under the old code, which keeps
    // no weight by the hour: the new engine sees that and pays it on both sides' weight.
    expect(settled(R3).paid).to.be.gt(0);
    expect(await holdsWin(c.P.address, POOL_GAME)).to.equal(false);
    expect(await unsettled(c.P.address, R1)).to.equal(0);
    say("P's held win, paid at the second cutover", `${fmt(win.paid)} SATORI`);

    // The pool that grew under the old code is still 2,800 against the 1,000 its staker holds.
    // Repair: the staker's next send brings it down to its balance; nobody else can.
    expect(await poolOf(c.P.address)).to.equal(E(2800));
    await controller.connect(c.anyone).unlock(c.N.address);
    await send(c.N, c.rich, E(1));
    expect(await poolOf(c.P.address)).to.equal(E(999));
  });

  describe("the rollback with its repairs in one batch", function () {
    before(async function () {
      await beforeRollback.restore();
    });

    it("engine, rewards, hub, the controller slot to the Safe, a lock on each staked wallet and on each wallet that predicted or unstaked this round, the slot to the hub, the hook: no wallet above can send or predict twice, and the held win is still unpaid", async function () {
      const staked = [IDLE_STAKER, STAKER, c.N.address];
      const actedThisRound = [c.W1.address, predictor2, STAKER2];
      for (const step of ["engine", "rewards", "hub"]) await rollbackCall[step]();
      await token.connect(safe).setController(safe.address);
      expect(await probe()).to.deep.equal(SHUT);                        // sent one by one, still shut here
      for (const w of staked) await token.connect(safe).setLock(w, 0, INDEFINITE);
      for (const w of actedThisRound) await token.connect(safe).setLock(w, 0, R2 + 1n);
      await rollbackCall.controller();
      await rollbackCall.hook();

      for (const w of [...staked, c.W1.address, STAKER2]) {
        await expect(send(await as(w), c.mule, E(1))).to.be.revertedWithCustomError(token, "Locked");
      }
      await expect(engine.connect(await as(STAKER2)).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: UP }]))
        .to.be.revertedWithCustomError(engine, "Locked");
      expect(await probe()).to.deep.equal(row(LOCKED, LOCKED, LOCKED, LOCKED, "ok", "ok", "Locked"));
      expect(await poolOf(c.P.address)).to.equal(await token.balanceOf(c.N.address));

      // Not repaired by any of it (see the held win above).
      expect(await holdsWin(c.P.address, POOL_GAME)).to.equal(true);
      expect((await settle(c.P, POOL_GAME))(R1).paid).to.equal(0);
      expect(await unsettled(c.P.address, R1)).to.equal(1);

      // The round locks run out as the old engine's own would: free the round after next.
      await clock(R4, 0, 1);
      await send(c.W1, c.W2, E(500));
      await expect(send(await as(STAKER), c.mule, E(1))).to.be.revertedWithCustomError(token, "Locked");
    });
  });

  describe("after freezeController and freezeHook", function () {
    before(async function () {
      await beforeRollback.restore();
      await token.connect(safe).freezeController();
      await token.connect(safe).freezeHook();
    });

    it("the two pointers cannot go back to the hub; the three proxies can, and then the old code can do nothing that needs the token, until the proxies go forward again", async function () {
      await expect(rollbackCall.controller()).to.be.revertedWithCustomError(token, "Frozen");
      await expect(rollbackCall.hook()).to.be.revertedWithCustomError(token, "Frozen");
      await expect(token.connect(safe).setController(safe.address)).to.be.revertedWithCustomError(token, "Frozen");
      expect(await probe()).to.deep.equal(NEW_CODE);

      for (const step of ["engine", "rewards", "hub"]) await rollbackCall[step]();
      expect(await engine.implementation()).to.equal(live.engineImpl);
      expect(await rewards.implementation()).to.equal(live.rewardsImpl);
      expect(await hub.implementation()).to.equal(live.hubImpl);
      expect(await token.controller()).to.equal(await controller.getAddress());
      expect(await token.hook()).to.equal(await controller.getAddress());

      // Nobody predicts, stakes or leaves a stake, and no round's emission is reported.
      // A transfer still goes through: SatoriController lets it pass when the hub refuses it.
      expect(await probe()).to.deep.equal(SHUT);

      // The old hub asks the token directly, and the token answers only its controller.
      const asHub = await as(A.hub);
      await expect(token.connect(asHub).setLock(c.N.address, 0, INDEFINITE)).to.be.revertedWithCustomError(token, "Unauthorized");
      await expect(token.connect(asHub).markParticipated(c.U.address)).to.be.revertedWithCustomError(token, "Unauthorized");
      await expect(token.connect(asHub).unmarkParticipated(c.N.address)).to.be.revertedWithCustomError(token, "Unauthorized");
      await expect(token.connect(asHub).rewardMint(c.U.address, 1n)).to.be.revertedWithCustomError(token, "Unauthorized");
      await expect(token.connect(asHub).accrueRewards(1n)).to.be.revertedWithCustomError(token, "Unauthorized");
      await expect(oldHub.connect(await as(A.lockVoteGovernor)).voteLock(c.N.address, R2 + 90n))
        .to.be.revertedWithCustomError(token, "Unauthorized");
      // A right prediction cannot be settled: crediting it reports to the token.
      await expect(engine.settlePrediction(c.M.address, POOL_GAME)).to.be.revertedWithCustomError(token, "Unauthorized");
      // From the next round no stream takes a value: its first one prices the round.
      await clock(R3, 0, 1);
      await expect(registry.updateValues([DEFAULT_STREAM])).to.be.revertedWithCustomError(token, "Unauthorized");
      // What it still does: reads, and anyone's unlock at the controller.
      expect(await power(c.P)).to.equal(E(1000));
      await controller.connect(c.anyone).unlock(c.N.address);

      // Repair: the proxies go forward again, the Safe's three upgradeTo. No build brings the
      // old lock rules back after the freezes: SatoriController raises no lock for anyone.
      await engine.connect(safe).upgradeTo(next.engineImpl);
      await rewards.connect(safe).upgradeTo(next.rewardsImpl);
      await hub.connect(safe).upgradeTo(next.hubImpl);
      expect(await probe()).to.deep.equal(NEW_CODE);
      expect((await settle(c.M, POOL_GAME))(R1).scored).to.equal(true);
    });
  });
});
