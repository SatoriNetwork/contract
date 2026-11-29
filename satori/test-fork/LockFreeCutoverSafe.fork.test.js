// Rehearsal of the lock-free cutover exactly as it will run: through the REAL Safe, as ONE
// transaction, built and checked by scripts/upgrade-lock-free.js's own functions.
//
// FORK TEST: outside satori/test/ so `npm test` never runs it. It forks Base over a public
// RPC and deploys the three new implementations and SatoriController on the fork (on Base
// the owner's own process deploys them and the script checks them). The Safe's owners are
// impersonated only to approve the transaction's hash (the Safe's approveHash route: no
// owner key is held); the Safe itself then runs its own execTransaction.
//
// It covers: the pre-flight on live state and what it refuses, a batch with a call
// missing, the cutover with a wallet locked after the list was drawn, what wallets do
// under the new code for four rounds, and the rollback with its locks, also as one Safe
// transaction. LockFreeCutover.fork.test.js and LockFreeRollback.fork.test.js hold the
// findings this builds on; they send the calls one by one, standing in for the Safe.
//
// Run:   cd satori && HARDHAT_CHAIN_ID=8453 npx hardhat test test-fork/LockFreeCutoverSafe.fork.test.js
// RPC:   BASE_RPC overrides the default public endpoint; FORK_BLOCK pins the block.
// Logs:  the script's plan mode keeps its LockSet scan in cache/lock-free/; run it once
//        and this reads only the blocks since.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const book = require("../deployments/base.json");
const { encodeMultiSend, txBuilderBatch } = require("../scripts/deploy-lib");
const lockFree = require("../scripts/upgrade-lock-free");

const BASE_RPC = process.env.BASE_RPC || "https://base-rpc.publicnode.com";
const A = book.addresses;
const E = (n) => ethers.parseEther(String(n));
const fmt = (x) => Number(ethers.formatEther(x)).toFixed(2);
const { INDEFINITE } = lockFree;
const DAY = 86400;
const UP = "0x01";
const GAS = { gasLimit: 12_000_000 };

// Live on 2026-11-26: wallets staked 1:1 to their own predicting wallet.
const IDLE_STAKER = "0x33f8d5a01866a2609c4b324134c789d1320f8942";
const STAKER = "0x34d88c92253806aaa31362d0b8648c6da9b14ef8";
const STAKER2 = "0x9acf92b35c41840fae8814b7de173fe4a02b20b6";
const DEFAULT_GAME = 1;   // the Sentiment game "satori"
const POOL_GAME = 2;      // SATORI/USDC: a daily Uniswap stream, pays every right prediction
const POOL_STREAM = 2;

const SAFE_ABI = [
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function approveHash(bytes32 hashToApprove)",
  "function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) payable returns (bool)",
];

async function as(addr) {
  await network.provider.send("hardhat_impersonateAccount", [addr]);
  await network.provider.send("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
  return ethers.getSigner(addr);
}

// A wallet with no history on Base.
const fresh = (name) => as(ethers.getAddress("0x" + ethers.id("LockFreeCutoverSafe " + name).slice(26)));

async function clock(round, hh, mm) {
  const target = Number(round) * DAY + hh * 3600 + mm * 60;
  if ((await time.latest()) < target) await time.increaseTo(target);
  expect(Math.floor((await time.latest()) / 3600)).to.equal(Number(round) * 24 + hh);
}

const logs = (receipt, contract, name) => receipt.logs
  .filter((l) => l.address.toLowerCase() === String(contract.target).toLowerCase())
  .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
  .filter((l) => l && l.name === name);

describe("upgrade-lock-free: the pure parts", function () {
  const [w1, w2, w3] = [1, 2, 3].map((n) => ethers.getAddress(ethers.zeroPadValue(ethers.toBeHex(n), 20)));
  const next = { engineImpl: w1, rewardsImpl: w2, hubImpl: w3, controller: ethers.getAddress(ethers.zeroPadValue("0x0c", 20)) };
  const decode = (name, call) => new ethers.Interface(require("hardhat").artifacts.readArtifactSync(name).abi).parseTransaction({ data: call.data });

  it("the cutover's calls: engine, rewards and hub upgradeTo, the hook, the controller, then an unlock for each wallet", function () {
    const calls = lockFree.cutoverCalls(A, next, [w1, w2]);
    expect(calls.map((c) => c.to)).to.deep.equal([A.engine, A.rewards, A.hub, A.token, A.token, next.controller, next.controller]);
    expect(calls.slice(0, 3).map((c) => decode("SatoriHub", c).args[0])).to.deep.equal([w1, w2, w3]);
    expect(calls.slice(0, 3).every((c) => decode("SatoriHub", c).name === "upgradeTo")).to.equal(true);
    expect(calls.slice(3, 5).map((c) => decode("SatoriToken", c).name)).to.deep.equal(["setHook", "setController"]);
    expect(calls.slice(3, 5).map((c) => decode("SatoriToken", c).args[0])).to.deep.equal([next.controller, next.controller]);
    expect(calls.slice(5).map((c) => [decode("SatoriController", c).name, decode("SatoriController", c).args[0]]))
      .to.deep.equal([["unlock", w1], ["unlock", w2]]);
  });

  it("the lock list reads each wallet's last value per lane from the logs, and remembers who ever held the indefinite lock", function () {
    const token = new ethers.Interface(require("hardhat").artifacts.readArtifactSync("SatoriToken").abi);
    const log = (user, lane, until) => token.encodeEventLog("LockSet", [user, lane, until]);
    const wallets = lockFree.locksFromLogs([
      log(w1, 0, INDEFINITE), log(w2, 0, 20786), log(w1, 0, 20787), log(w2, 1, 20800), log(w2, 0, 20790), log(w3, 0, 0),
    ]);
    expect([...wallets.keys()]).to.deep.equal([w1, w2, w3]);
    expect([...wallets.get(w1).lanes]).to.deep.equal([[0, 20787]]);
    expect(wallets.get(w1).everIndefinite).to.equal(true);
    expect([...wallets.get(w2).lanes]).to.deep.equal([[0, 20790], [1, 20800]]);
    expect(wallets.get(w2).everIndefinite).to.equal(false);
  });

  it("the rollback's locks: indefinite on a staked wallet, round+1 on one that predicted or unstaked this round, a cleared timed lock as recorded while it would still hold", function () {
    const round = 20790;
    const lock = (wallet, lane, until) => ({ wallet, lane, until });
    const recorded = [lock(w1, 0, INDEFINITE), lock(w2, 0, 20789), lock(w3, 0, 20790), lock(w3, 1, 20800)];
    // w1 unstaked long ago and w2's timed lock has run out: neither is locked again.
    expect(lockFree.rollbackLocks({ round, staked: [], acted: [], recorded }))
      .to.deep.equal([lock(w3, 0, 20790), lock(w3, 1, 20800)]);
    // Acting this round raises a recorded lock, and a stake outranks both.
    expect(lockFree.rollbackLocks({ round, staked: [w1], acted: [w1, w2, w3], recorded }))
      .to.deep.equal([lock(w3, 0, 20791), lock(w3, 1, 20800), lock(w1, 0, INDEFINITE), lock(w2, 0, 20791)]);
  });

  it("the rollback's calls: the three upgradeTo back, the controller slot to the Safe, the locks, the slot and the hook back", function () {
    const before = { engineImpl: w1, rewardsImpl: w2, hubImpl: w3, controller: A.hub, hook: A.hub };
    const safe = ethers.getAddress(ethers.zeroPadValue("0x5a", 20));
    const calls = lockFree.rollbackCalls(A, before, safe, [{ wallet: w1, lane: 0, until: INDEFINITE }]);
    expect(calls.map((c) => c.to)).to.deep.equal([A.engine, A.rewards, A.hub, A.token, A.token, A.token, A.token]);
    expect(calls.slice(0, 3).map((c) => decode("SatoriHub", c).args[0])).to.deep.equal([w1, w2, w3]);
    expect(calls.slice(3).map((c) => [decode("SatoriToken", c).name, ...decode("SatoriToken", c).args.map(String)])).to.deep.equal([
      ["setController", safe], ["setLock", w1, "0", String(INDEFINITE)], ["setController", A.hub], ["setHook", A.hub],
    ]);
  });
});

describe("[fork] the lock-free cutover as one Safe transaction, on live Base state", function () {
  this.timeout(3_600_000);

  let token, hub, engine, rewards, registry, controller, safe, safeAddress;
  let predictor, idlePredictor, poolAddress;
  let R, R1, R2, R3, R4, record;
  const next = {}, live = {}, pre = {}, c = {}, kept = {};
  const report = [];
  const say = (k, v = "") => report.push([k, v]);
  const sayChecks = (title, results) => {
    say(title);
    for (const r of results) say(`  ${r.ok ? "ok  " : "FAIL"} ${r.name}`, `\n         ${String(r.found).slice(0, 150)}`);
  };

  const power = (who) => rewards.getPredictionPower(who.address || who);
  const lockOf = (who) => token.lockUntil(who.address || who, 0);
  const send = (from, to, amount) => token.connect(from).transfer(to.address || to, amount);
  const stake = (who, to) => hub.connect(who).delegatePredictionPower(to.address || to);
  const unstake = (who) => hub.connect(who).delegatePredictionPower(ethers.ZeroAddress);
  async function predict(who, ...games) {
    const tx = await engine.connect(who).predictMultipleWithPayloads(games.map((gameId) => ({ gameId, payload: UP })));
    return logs(await tx.wait(), engine, "PredictionMade").map((l) => l.args);
  }
  const failed = (run) => run.results.filter((r) => !r.ok).map((r) => r.name);

  // The Safe's own execTransaction. Each owner approves the hash on chain, which the Safe
  // takes for a signature (v = 1, r = the owner); anyone then sends the one transaction.
  async function execBySafe(tx) {
    const owners = [...await safe.getOwners()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
      .slice(0, Number(await safe.getThreshold()));
    for (const owner of owners) await safe.connect(await as(owner)).approveHash(tx.safeTxHash);
    const signatures = ethers.concat(owners.map((o) => ethers.concat([ethers.zeroPadValue(o, 32), ethers.ZeroHash, "0x01"])));
    return safe.connect(c.anyone).execTransaction(tx.to, 0, tx.data, tx.operation, 0, 0, 0,
      ethers.ZeroAddress, ethers.ZeroAddress, signatures, GAS);
  }

  // Sent, mined alone in its block, and from nobody but the Safe's relayer to the Safe.
  async function oneTransaction(tx) {
    const receipt = await (await execBySafe(tx)).wait();
    expect((await ethers.provider.getBlock(receipt.blockNumber)).transactions).to.deep.equal([receipt.hash]);
    expect(receipt.to).to.equal(safeAddress);
    return receipt;
  }

  const implementations = async () => [await engine.implementation(), await rewards.implementation(), await hub.implementation()];

  // The pool's tick, written straight into its slot0 (Uniswap v3: sqrtPrice in 160 bits, then the tick in 24),
  // so the stream's next value is above its last and a prediction of UP is right whatever the market did.
  // Each round's value lands 30 minutes earlier than the last: the registry takes a daily value 23.5 hours
  // after it last looked, and a prediction made before then does not pull one (LockFreeRollback.fork.test.js).
  async function landPoolValue(round, hh, mm) {
    await clock(round, hh, mm);
    const [, , , , , latest] = await registry.getLatestUpdateInfo(POOL_STREAM);
    const raw = BigInt(await ethers.provider.getStorage(poolAddress, 0));
    const tick = BigInt.asIntN(24, (raw >> 160n) & 0xffffffn);
    const up = (tick > latest ? tick : latest) + 100n;
    const moved = (raw & ~(0xffffffn << 160n)) | (BigInt.asUintN(24, up) << 160n);
    await network.provider.send("hardhat_setStorageAt", [poolAddress, "0x0", ethers.toBeHex(moved, 32)]);
    await registry.updateValues([POOL_STREAM]);
    const [, hour, , , , value] = await registry.getLatestUpdateInfo(POOL_STREAM);
    expect(hour).to.equal(BigInt(round) * 24n + BigInt(hh));
    expect(value).to.equal(up);
  }

  // A predictor's pool zeroed in rewards' storage: the record out of step on which
  // SatoriRewards._stakerSent reverts, so that its staker's send goes unrecorded.
  async function zeroPool(of) {
    const { slot } = require("../storage-layouts/SatoriRewards.json").find((e) => e.label === "_delegatePowerForRate");
    const at = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [of, slot]));
    await network.provider.send("hardhat_setStorageAt", [A.rewards, ethers.toQuantity(at), ethers.ZeroHash]);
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
    engine = await ethers.getContractAt("SatoriEngine", A.engine);
    rewards = await ethers.getContractAt("SatoriRewards", A.rewards);
    registry = await ethers.getContractAt("SatoriRegistry", A.registry);
    safeAddress = await token.upgradeAuthority();
    safe = new ethers.Contract(safeAddress, SAFE_ABI, ethers.provider);
    [, poolAddress] = await registry.getDataStreamInfo(POOL_STREAM);

    [live.engineImpl, live.rewardsImpl, live.hubImpl] = await implementations();
    predictor = (await rewards.predictionDelegateInfo(STAKER)).delegate;
    idlePredictor = (await rewards.predictionDelegateInfo(IDLE_STAKER)).delegate;
    for (const p of [predictor, idlePredictor]) expect(p).to.not.equal(ethers.ZeroAddress);
    for (const name of ["anyone", "rich", "late", "M", "N", "P", "W", "F", "G"]) c[name] = await fresh(name);

    // On Base the owner's own process deploys these four; here the rehearsal does.
    const deployed = async (name, ...args) => {
      const x = await (await ethers.getContractFactory(name)).deploy(...args);
      await x.waitForDeployment();
      return x.getAddress();
    };
    next.engineImpl = await deployed("SatoriEngine");
    next.rewardsImpl = await deployed("SatoriRewards", A.voting, await rewards.admin(), await rewards.marketingFeeRecipient());
    next.hubImpl = await deployed("SatoriHub", A.token, A.engine, A.voting, A.rewards, A.registry, A.games, A.bounties);
    next.controller = await deployed("SatoriController", A.token, A.hub);
    controller = await ethers.getContractAt("SatoriController", next.controller);
    // The two builds the pre-flight must refuse: nothing on chain does.
    kept.hubOnEngineImpl = await deployed("SatoriHub", A.token, live.engineImpl, A.voting, A.rewards, A.registry, A.games, A.bounties);
    kept.controllerOnHubImpl = await deployed("SatoriController", A.token, live.hubImpl);

    R = Number(await token.getCurrentRound());
    [R1, R2, R3, R4] = [R + 1, R + 2, R + 3, R + 4];
    pre.idlePower = await power(idlePredictor);
    pre.power = await power(predictor);
    say("fork block; live round", `${await ethers.provider.getBlockNumber()}; ${R}`);
    say("the Safe", `${safeAddress}, ${await safe.getThreshold()} of ${(await safe.getOwners()).length}, nonce ${await safe.nonce()}`);
  });

  after(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [] });
    console.log("\n  -- lock-free cutover through the Safe --");
    for (const [k, v] of report) console.log(`  ${String(k).padEnd(v.startsWith("\n") ? 0 : 66)} ${v}`);
    console.log("");
  });

  it("before: a staked wallet cannot send", async function () {
    expect(await lockOf(STAKER)).to.equal(INDEFINITE);
    await expect(send(await as(STAKER), safeAddress, E(1))).to.be.revertedWithCustomError(token, "Locked");
  });

  it("the pre-flight passes on live state with this build's four contracts", async function () {
    const flight = await lockFree.preflight(await lockFree.context(book), next);
    sayChecks("the pre-flight", flight.results);
    expect(failed(flight)).to.deep.equal([]);
    expect(flight.before).to.deep.equal({ controller: ethers.getAddress(A.hub), hook: ethers.getAddress(A.hub), ...live });
    const wallets = flight.locked.map((l) => l.wallet);
    for (const w of [IDLE_STAKER, STAKER, STAKER2]) expect(wallets).to.include(ethers.getAddress(w));
    expect(new Set(wallets).size).to.equal(wallets.length);     // one lane each on live state
  });

  it("the pre-flight refuses a hub implementation built against the engine's implementation, and builds nothing", async function () {
    // The token pin passes and so does upgradeTo: only the read finds it.
    const plan = await lockFree.planCutover(await lockFree.context(book), { ...next, hubImpl: kept.hubOnEngineImpl });
    expect(failed(plan)).to.deep.equal(["the new hub implementation is built against the live token and the engine PROXY"]);
    expect(plan.tx).to.equal(undefined);
    expect(plan.record).to.equal(undefined);
  });

  it("the pre-flight refuses a controller built against the hub's implementation, and builds nothing", async function () {
    const plan = await lockFree.planCutover(await lockFree.context(book), { ...next, controller: kept.controllerOnHubImpl });
    expect(failed(plan)).to.deep.equal(["the controller is built against the live token and the hub PROXY"]);
    expect(plan.tx).to.equal(undefined);
  });

  it("the pre-flight refuses a predictor's pool that is not the sum of its stakers, and builds nothing", async function () {
    const snap = await takeSnapshot();
    await zeroPool(predictor);
    const plan = await lockFree.planCutover(await lockFree.context(book), next);
    expect(failed(plan)).to.deep.equal(["every predictor's pool is the sum of its stakers' effective stakes"]);
    expect(plan.results.find((r) => !r.ok).found).to.include(predictor);
    expect(plan.tx).to.equal(undefined);
    await snap.restore();
  });

  it("a batch with any one call missing is either refused by the Safe or leaves a state VERIFY reports as wrong", async function () {
    const plan = await lockFree.planCutover(await lockFree.context(book), next);
    expect(failed(plan)).to.deep.equal([]);
    say("a batch with one call missing");
    const outcomes = [];
    for (const missing of [0, 1, 2, 3, 4, plan.calls.length - 1]) {
      const snap = await takeSnapshot();
      const tx = await lockFree.safeTransaction(await lockFree.context(book), plan.calls.filter((_, i) => i !== missing));
      let ran = true;
      try { await (await execBySafe(tx)).wait(); } catch { ran = false; }
      if (ran) {
        const seen = await lockFree.verifyCutover(await lockFree.context(book), plan.record);
        expect(seen.ok).to.equal(false);
        outcomes.push(`VERIFY: ${failed(seen)[0]}`);
        if (missing > 4) expect(seen.locked).to.deep.equal([plan.record.unlocks.at(-1).wallet]);
      } else {
        // An unlock by a controller the token does not answer to reverts, and with it the whole batch.
        expect(await implementations()).to.deep.equal([live.engineImpl, live.rewardsImpl, live.hubImpl]);
        expect(await token.controller()).to.equal(ethers.getAddress(A.hub));
        expect(await lockOf(STAKER)).to.equal(INDEFINITE);
        outcomes.push("refused by the Safe, nothing moved");
      }
      say(`  without ${plan.calls[missing].label.split("(")[0]}`, outcomes.at(-1));
      await snap.restore();
    }
    expect(outcomes[0]).to.match(/three proxies/);
    expect(outcomes[3]).to.match(/controller and hook/);
    expect(outcomes[4]).to.match(/refused by the Safe/);
    expect(outcomes[5]).to.match(/no wallet is locked/);
  });

  it("the cutover is ONE Safe transaction: three upgrades, the hook, the controller and every unlock, with nothing moved before it", async function () {
    const plan = await lockFree.planCutover(await lockFree.context(book), next);
    expect(failed(plan)).to.deep.equal([]);
    record = JSON.parse(JSON.stringify(plan.record));           // as the rollback will read it from its file
    expect(plan.calls.map((x) => x.label.split("(")[0])).to.deep.equal([
      "engine.upgradeTo", "rewards.upgradeTo", "hub.upgradeTo", "token.setHook", "token.setController",
      ...record.unlocks.map(() => "controller.unlock"),
    ]);
    // The file the owners import holds the same calls, and batched they are this transaction.
    const file = txBuilderBatch({ chainId: book.chainId, safe: safeAddress, name: "rehearsal", calls: plan.calls });
    expect(encodeMultiSend(file.transactions)).to.equal(plan.tx.data);
    expect(plan.tx.to).to.equal(lockFree.MULTISEND_CALL_ONLY["1.5.0"].address);
    expect(plan.tx.operation).to.equal(1);
    expect(plan.tx.nonce).to.equal(Number(await safe.nonce()));

    // After the list is drawn and before the Safe executes, one more wallet is locked by the live code.
    await predict(c.late, DEFAULT_GAME);
    expect(await lockOf(c.late)).to.equal(R1);
    expect(await implementations()).to.deep.equal([live.engineImpl, live.rewardsImpl, live.hubImpl]);

    const receipt = await oneTransaction(plan.tx);
    kept.cutoverGas = receipt.gasUsed;

    // The effects, each from that one receipt and from the chain.
    expect(await implementations()).to.deep.equal([next.engineImpl, next.rewardsImpl, next.hubImpl]);
    expect(await token.controller()).to.equal(next.controller);
    expect(await token.hook()).to.equal(next.controller);
    for (const proxy of [engine, rewards, hub]) expect(logs(receipt, proxy, "Upgraded")).to.have.length(1);
    expect(logs(receipt, token, "HookSet").map((l) => l.args[0])).to.deep.equal([next.controller]);
    expect(logs(receipt, token, "ControllerSet").map((l) => l.args[0])).to.deep.equal([next.controller]);
    expect(logs(receipt, token, "LockSet").map((l) => [l.args.user, Number(l.args.lane), Number(l.args.untilRound)]))
      .to.deep.equal(record.unlocks.map((l) => [l.wallet, l.lane, 0]));
    for (const l of record.unlocks) expect(await token.transferLockedUntil(l.wallet)).to.equal(0);
    expect(await safe.nonce()).to.equal(plan.tx.nonce + 1);
    expect(await power(predictor)).to.equal(pre.power);

    say("the cutover transaction", `${plan.calls.length} calls: 3 upgradeTo, setHook, setController, ${record.unlocks.length} unlocks ` +
      `(${record.unlocks.filter((l) => l.until === INDEFINITE).length} indefinite, ${record.unlocks.filter((l) => l.until !== INDEFINITE).length} timed)`);
    say("  its data; its gas", `${ethers.dataLength(plan.tx.data)} bytes; ${receipt.gasUsed}`);
  });

  it("the second look finds the wallet locked after the list was drawn; its unlock is anyone's to send, and then nobody is locked", async function () {
    const seen = await lockFree.verifyCutover(await lockFree.context(book), record);
    expect(failed(seen)).to.deep.equal(["no wallet is locked: every one on the list, and any locked since it was drawn"]);
    expect(seen.locked).to.deep.equal([c.late.address]);
    expect(seen.calls.map((x) => x.label)).to.deep.equal([`controller.unlock(${c.late.address})`]);
    for (const call of seen.calls) await c.anyone.sendTransaction({ to: call.to, data: call.data });

    const again = await lockFree.verifyCutover(await lockFree.context(book), record);
    sayChecks("VERIFY, after the late wallet's unlock", again.results);
    expect(failed(again)).to.deep.equal([]);
    expect(again.locked).to.deep.equal([]);
    const round = await token.getCurrentRound();
    const drawn = await lockFree.lockList(await lockFree.context(book));
    expect(drawn.locked).to.deep.equal([]);
    for (const wallet of drawn.wallets.keys()) expect(await token.transferLockedUntil(wallet)).to.be.lt(round);
  });

  it("rolled back in the round of the cutover, every lock it cleared is back as it was, and the late wallet's", async function () {
    const snap = await takeSnapshot();
    const back = await lockFree.planRollback(await lockFree.context(book), record);
    await oneTransaction(back.tx);
    const byWallet = (x, y) => (x.wallet < y.wallet ? -1 : 1);
    const drawn = await lockFree.lockList(await lockFree.context(book));
    expect(drawn.locked.sort(byWallet))
      .to.deep.equal([...record.unlocks, { wallet: c.late.address, lane: 0, until: R1 }].sort(byWallet));
    await snap.restore();
  });

  it("VERIFY names a staked wallet whose send the new code would let through unrecorded", async function () {
    const snap = await takeSnapshot();
    await zeroPool(predictor);
    // Sent with gas to spare, the transfer goes through and only an event says its record failed.
    await expect(token.connect(await as(STAKER)).transfer(c.anyone.address, 1n, GAS)).to.emit(controller, "TransferHookFailed");
    const seen = await lockFree.verifyCutover(await lockFree.context(book), record);
    expect(failed(seen)).to.deep.equal(["every staked wallet's send is recorded (eth_call of 1 wei, with too little gas for a failed record to pass)"]);
    expect(seen.results.find((r) => !r.ok).found).to.equal(`${ethers.getAddress(STAKER)}: HookFailedWithoutReason`);
    await snap.restore();
  });

  it("a staked wallet sends while staked and its predictor's power follows; a new wallet stakes in one transaction", async function () {
    await send(await as(IDLE_STAKER), c.rich, E(6000));
    expect((await rewards.predictionDelegateInfo(IDLE_STAKER)).delegate).to.equal(idlePredictor);
    expect(await power(idlePredictor)).to.equal(pre.idlePower - E(6000));
    say("a staked wallet sent 6000 while staked: its predictor's power", `${fmt(pre.idlePower)} -> ${fmt(await power(idlePredictor))}`);
    for (const [who, amount] of [["N", 1000], ["M", 100], ["W", 500], ["F", 300], ["G", 200]]) await send(c.rich, c[who], E(amount));

    // N has never staked or predicted: one transaction, no step before it, and no lock after.
    expect(await token.hasParticipated(c.N.address)).to.equal(false);
    await stake(c.N, c.P);
    expect((await rewards.predictionDelegateInfo(c.N.address)).delegate).to.equal(c.P.address);
    expect(await token.hasParticipated(c.N.address)).to.equal(true);
    expect(await token.transferLockedUntil(c.N.address)).to.equal(0);
    expect(await power(c.P)).to.equal(0);                       // it counts from the next round

    // M's first prediction marks it; its own tokens count from the next round.
    const [made] = await predict(c.M, DEFAULT_GAME);
    expect(made.predictionPower).to.equal(0);
    expect(await token.transferLockedUntil(c.M.address)).to.equal(0);
  });

  it("the next round: emission is reported, a live predictor predicts on its stake and the new stake counts", async function () {
    await clock(R1, 0, 1);
    const accrued = await token.generalAccrued();
    await hub.syncEmission();
    expect(await token.generalAccrued()).to.be.gt(accrued);

    const staked = await token.balanceOf(STAKER);
    expect(await power(predictor)).to.be.gte(staked);
    const [made] = await predict(await as(predictor), DEFAULT_GAME);
    expect(made.predictionPower).to.equal(await power(predictor));
    expect(await token.transferLockedUntil(predictor)).to.equal(0);
    say("a live predictor predicted on its staked-in power", `${fmt(made.predictionPower)} (its staker holds ${fmt(staked)})`);

    expect(await power(c.P)).to.equal(E(1000));
    await landPoolValue(R1, 23, 40);
  });

  it("a wallet predicts with its own tokens, is paid for a right prediction, claims to itself, and its power is unchanged by the claim", async function () {
    await clock(R2, 0, 1);
    const [own] = await predict(c.M, POOL_GAME);
    expect(own.predictionPower).to.equal(E(100));
    await landPoolValue(R2, 23, 10);
    await landPoolValue(R3, 22, 40);
    const receipt = await (await engine.settlePrediction(c.M.address, POOL_GAME)).wait();
    const scored = logs(receipt, engine, "PredictionScored").find((l) => l.args.round === BigInt(R2));
    expect(scored && scored.args.correct).to.equal(true);
    const owed = await rewards.unclaimedRewards(c.M.address);
    expect(owed).to.be.gt(0);

    const [had, before] = [await token.balanceOf(c.M.address), await power(c.M)];
    expect(before).to.equal(had + owed);
    await hub.connect(c.M)["claim()"]();
    const claimed = (await token.balanceOf(c.M.address)) - had;
    expect(claimed).to.be.gt(0);
    expect(claimed + (await rewards.unclaimedRewards(c.M.address))).to.equal(owed);
    expect(await power(c.M)).to.equal(before);
    say("a wallet claimed to itself: its power before and after", `${fmt(before)} = ${fmt(await power(c.M))} (claimed ${fmt(claimed)})`);
  });

  it("the rollback is refused once the controller pointer is frozen", async function () {
    const snap = await takeSnapshot();
    await token.connect(await as(safeAddress)).freezeController();
    let refusal;
    try { await lockFree.planRollback(await lockFree.context(book), record); } catch (e) { refusal = e.message; }
    expect(refusal).to.match(/^no rollback: the token's controller pointer is frozen/);
    await snap.restore();
  });

  it("the rollback is ONE Safe transaction: the three upgrades back, the Safe's locks, the controller and the hook back; no staked wallet can send, nor one that predicted or unstaked this round", async function () {
    // This round under the new code: W predicts and STAKER2 unstakes, both free of any lock.
    await predict(c.W, DEFAULT_GAME);
    await unstake(await as(STAKER2));
    for (const w of [c.W.address, STAKER2, STAKER, c.N.address]) expect(await token.transferLockedUntil(w)).to.equal(0);

    const back = await lockFree.planRollback(await lockFree.context(book), record);
    const stillStaked = record.unlocks.filter((l) => l.until === INDEFINITE).map((l) => l.wallet)
      .filter((w) => w !== ethers.getAddress(STAKER2));
    const lockAt = (until) => back.locks.filter((l) => l.until === until).map((l) => l.wallet).sort();
    expect(lockAt(INDEFINITE)).to.deep.equal([...stillStaked, c.N.address].sort());
    expect(lockAt(R4)).to.deep.equal([c.W.address, ethers.getAddress(STAKER2)].sort());
    expect(back.locks.every((l) => l.lane === 0)).to.equal(true);
    expect(back.locks).to.have.length(stillStaked.length + 3);
    expect(back.calls.map((x) => x.label.split("(")[0])).to.deep.equal([
      "engine.upgradeTo", "rewards.upgradeTo", "hub.upgradeTo", "token.setController",
      ...back.locks.map(() => "token.setLock"), "token.setController", "token.setHook",
    ]);

    const receipt = await oneTransaction(back.tx);
    kept.rollbackGas = receipt.gasUsed;

    expect(await implementations()).to.deep.equal([live.engineImpl, live.rewardsImpl, live.hubImpl]);
    expect(await token.controller()).to.equal(ethers.getAddress(A.hub));
    expect(await token.hook()).to.equal(ethers.getAddress(A.hub));
    expect(logs(receipt, token, "ControllerSet").map((l) => l.args[0])).to.deep.equal([safeAddress, ethers.getAddress(A.hub)]);
    expect(logs(receipt, token, "LockSet")).to.have.length(back.locks.length);

    // No staked wallet can send while staked: the old code would not follow it.
    for (const w of [...stillStaked, c.N.address]) {
      expect(await lockOf(w)).to.equal(INDEFINITE);
      expect((await rewards.predictionDelegateInfo(w)).delegate).to.not.equal(ethers.ZeroAddress);
      await expect(token.connect(ethers.provider).transfer.staticCall(c.rich.address, 1n, { from: w }))
        .to.be.revertedWithCustomError(token, "Locked");
    }
    for (const w of [IDLE_STAKER, STAKER, c.N.address, c.W.address, STAKER2]) {
      await expect(send(await as(w), c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");
    }
    for (const w of [c.W.address, STAKER2]) expect(await lockOf(w)).to.equal(R4);
    await expect(engine.connect(await as(STAKER2)).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: UP }]))
      .to.be.revertedWithCustomError(engine, "Locked");
    await expect(engine.stillBalance(c.N.address)).to.be.reverted;      // the new engine's view is gone

    say("the rollback transaction", `${back.calls.length} calls: 3 upgradeTo, setController(Safe), ${back.locks.length} setLock ` +
      `(${lockAt(INDEFINITE).length} indefinite, ${lockAt(R4).length} for the round), setController(hub), setHook(hub)`);
    say("  its data; its gas", `${ethers.dataLength(back.tx.data)} bytes; ${receipt.gasUsed}`);
    say("gas: the cutover; the rollback", `${kept.cutoverGas}; ${kept.rollbackGas}`);
  });

  it("under the old code again a fresh wallet's round is ordinary: predicting locks it through the next round, staking locks and marks, unstaking locks for a round and unmarks, emission is reported", async function () {
    const [made] = await predict(c.F, DEFAULT_GAME);
    expect(made.predictionPower).to.equal(E(300));                      // counted at once, as before
    expect(await lockOf(c.F)).to.equal(R4);
    expect(await token.hasParticipated(c.F.address)).to.equal(false);
    await expect(send(c.F, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");

    await clock(R4, 0, 1);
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
    expect(await lockOf(c.G)).to.equal(R4 + 1);
    expect(await token.hasParticipated(c.G.address)).to.equal(false);
    expect(await power(c.F)).to.equal(E(300));
    await expect(engine.connect(c.G).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: UP }]))
      .to.be.revertedWithCustomError(engine, "Locked");
  });
});
