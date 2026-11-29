// Rehearsal of the lock-free cutover on a fork of live Base.
//
// FORK TEST: outside satori/test/ so `npm test` never runs it. It forks Base
// over a public RPC, stands in for the Safe, and runs the cutover the Safe would
// sign as one batch: upgrade engine, rewards and hub, then point the token's
// controller and hook at SatoriController. Then real wallets do what they do: a
// staker that held the indefinite lock is unlocked and sends, a predictor
// predicts on its staked-in power, a new wallet predicts with no step before
// it, one stake fails to count twice, and a broken hub holds no transfer.
//
// Run:   cd satori && HARDHAT_CHAIN_ID=8453 npx hardhat test test-fork/LockFreeCutover.fork.test.js
//        (the token's home-chain gate needs the fork to answer as Base)
// RPC:   BASE_RPC overrides the default public endpoint.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const book = require("../deployments/base.json");

const BASE_RPC = process.env.BASE_RPC || "https://base-rpc.publicnode.com";
const A = book.addresses;
const E = (n) => ethers.parseEther(String(n));
const fmt = (x) => Number(ethers.formatEther(x)).toFixed(2);
const INDEFINITE = 16777215n;

// Live on 2026-11-26: wallets staked 1:1 to their own predicting wallet.
const IDLE_STAKER = "0x33f8d5a01866a2609c4b324134c789d1320f8942";   // the holder Blockaid names
const STAKER = "0x34d88c92253806aaa31362d0b8648c6da9b14ef8";        // its predictor predicts daily
const STAKER2 = "0x9acf92b35c41840fae8814b7de173fe4a02b20b6";
const DEFAULT_GAME = 1;

async function as(addr) {
  await network.provider.send("hardhat_impersonateAccount", [addr]);
  await network.provider.send("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
  return ethers.getSigner(addr);
}

async function nextRound() {
  const now = await time.latest();
  await time.increaseTo(Math.floor(now / 86400) * 86400 + 86400 + 60);
}

describe("[fork] lock-free cutover on live Base state", function () {
  this.timeout(1_800_000);

  let token, hub, engine, rewards, controller, safe;
  let predictor, predictor2, idlePredictor;
  const pre = {};
  const report = [];
  const say = (k, v) => report.push([k, v]);

  before(async function () {
    if (network.config.chainId !== 8453) throw new Error("run with HARDHAT_CHAIN_ID=8453");
    await network.provider.request({
      method: "hardhat_reset",
      params: [{ forking: { jsonRpcUrl: BASE_RPC } }],
    });
    // Reads at the fork block itself need Base's hardfork history, which hardhat
    // does not have; one local block on top and every read is a local one.
    await network.provider.send("hardhat_mine", ["0x1"]);
    token = await ethers.getContractAt("SatoriToken", A.token);
    hub = await ethers.getContractAt("SatoriHub", A.hub);
    engine = await ethers.getContractAt("SatoriEngine", A.engine);
    rewards = await ethers.getContractAt("SatoriRewards", A.rewards);
    safe = await as(await token.upgradeAuthority());

    predictor = (await rewards.predictionDelegateInfo(STAKER)).delegate;
    predictor2 = (await rewards.predictionDelegateInfo(STAKER2)).delegate;
    idlePredictor = (await rewards.predictionDelegateInfo(IDLE_STAKER)).delegate;
    expect(predictor).to.not.equal(ethers.ZeroAddress);
    expect(idlePredictor).to.not.equal(ethers.ZeroAddress);

    pre.round = await token.getCurrentRound();
    pre.supply = await token.totalSupply();
    pre.onChainMinted = await hub.onChainMinted();
    pre.merkleMinted = await hub.merkleMinted();
    pre.reserve = await hub.merkleReserveCumulative();
    pre.emission = await hub.emission();
    pre.allowance = await hub.onChainAllowance();
    pre.accrued = await token.generalAccrued();
    pre.power = await rewards.getPredictionPower(predictor);
    pre.idlePower = await rewards.getPredictionPower(idlePredictor);
    pre.stakerBal = await token.balanceOf(STAKER);
    pre.idleBal = await token.balanceOf(IDLE_STAKER);
    pre.predictedGames = await engine.predictedStreamsCount(predictor, pre.round);
    say("fork block", await ethers.provider.getBlockNumber());
    say("round", pre.round);
  });

  after(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [] });
    console.log("\n  -- lock-free cutover rehearsal --");
    for (const [k, v] of report) console.log(`  ${String(k).padEnd(58)} ${v}`);
    console.log("");
  });

  it("before: the staker Blockaid names cannot send", async function () {
    expect(await token.lockUntil(IDLE_STAKER, 0)).to.equal(INDEFINITE);
    const s = await as(IDLE_STAKER);
    await expect(token.connect(s).transfer(safe.address, E(1)))
      .to.be.revertedWithCustomError(token, "Locked");
  });

  it("the cutover: three upgrades, then the controller and the hook, as the Safe", async function () {
    const engineImpl = await (await ethers.getContractFactory("SatoriEngine")).deploy();
    const rewardsImpl = await (await ethers.getContractFactory("SatoriRewards"))
      .deploy(A.voting, await rewards.admin(), await rewards.marketingFeeRecipient());
    const hubImpl = await (await ethers.getContractFactory("SatoriHub"))
      .deploy(A.token, A.engine, A.voting, A.rewards, A.registry, A.games, A.bounties);
    controller = await (await ethers.getContractFactory("SatoriController")).deploy(A.token, A.hub);
    for (const c of [engineImpl, rewardsImpl, hubImpl, controller]) await c.waitForDeployment();

    await engine.connect(safe).upgradeTo(await engineImpl.getAddress());
    await rewards.connect(safe).upgradeTo(await rewardsImpl.getAddress());
    await hub.connect(safe).upgradeTo(await hubImpl.getAddress());
    await token.connect(safe).setController(await controller.getAddress());
    await token.connect(safe).setHook(await controller.getAddress());

    expect(await token.controller()).to.equal(await controller.getAddress());
    expect(await token.hook()).to.equal(await controller.getAddress());
    expect(await hub.implementation()).to.equal(await hubImpl.getAddress());
    expect(await engine.implementation()).to.equal(await engineImpl.getAddress());
    expect(await rewards.implementation()).to.equal(await rewardsImpl.getAddress());
  });

  it("nothing the old code stored has moved", async function () {
    expect(await token.totalSupply()).to.equal(pre.supply);
    expect(await hub.onChainMinted()).to.equal(pre.onChainMinted);
    expect(await hub.merkleMinted()).to.equal(pre.merkleMinted);
    expect(await hub.merkleReserveCumulative()).to.equal(pre.reserve);
    expect(await hub.onChainAllowance()).to.equal(pre.allowance);
    expect((await hub.emission()).toString()).to.equal(pre.emission.toString());
    expect(await hub.rewards()).to.equal(A.rewards);
    expect(await hub.merkle()).to.equal(A.merkle);
    expect(await engine.hub()).to.equal(A.hub);
    expect(await engine.predictedStreamsCount(predictor, pre.round)).to.equal(pre.predictedGames);
    expect((await rewards.predictionDelegateInfo(STAKER)).delegate).to.equal(predictor);
    expect(await rewards.satoriCore()).to.equal(A.hub);
    // A staked wallet was marked participated when it staked, so its stake still counts.
    expect(await token.hasParticipated(STAKER)).to.equal(true);
    expect(await rewards.getPredictionPower(predictor)).to.equal(pre.power);
    expect(await rewards.getPredictionPower(idlePredictor)).to.equal(pre.idlePower);
    say("predictor's power, before and after the cutover", `${fmt(pre.power)} = ${fmt(await rewards.getPredictionPower(predictor))}`);
  });

  it("the hub can no longer lock anyone, nor reach the token but through the controller", async function () {
    const asHub = await as(A.hub);
    await expect(token.connect(asHub).setLock(STAKER, 0, INDEFINITE))
      .to.be.revertedWithCustomError(token, "Unauthorized");
    await expect(token.connect(asHub).markParticipated(safe.address))
      .to.be.revertedWithCustomError(token, "Unauthorized");
    // Lock voting is gone from the hub the deployed governor calls.
    const gov = await as(A.lockVoteGovernor);
    await expect(gov.sendTransaction({
      to: A.hub,
      data: new ethers.Interface(["function voteLock(address,uint256)"])
        .encodeFunctionData("voteLock", [STAKER, pre.round + 10n]),
    })).to.be.reverted;
  });

  it("anyone unlocks the staker Blockaid names; it sends, unstakes and sends the rest", async function () {
    const anyone = (await ethers.getSigners())[5];
    await controller.connect(anyone).unlock(IDLE_STAKER);
    expect(await token.transferLockedUntil(IDLE_STAKER)).to.equal(0);

    const s = await as(IDLE_STAKER);
    await token.connect(s).transfer(anyone.address, E(1000));
    expect(await token.balanceOf(anyone.address)).to.equal(E(1000));
    // Its predictor's power fell by what left, at once.
    expect(await rewards.getPredictionPower(idlePredictor)).to.equal(pre.idlePower - E(1000));
    say("idle staker sent 1000: its predictor's power", `${fmt(pre.idlePower)} -> ${fmt(await rewards.getPredictionPower(idlePredictor))}`);

    await hub.connect(s).delegatePredictionPower(ethers.ZeroAddress);
    const rest = await token.balanceOf(IDLE_STAKER);
    await token.connect(s).transfer(anyone.address, rest);      // same round: no wait
    expect(await token.balanceOf(IDLE_STAKER)).to.equal(0);
    expect(await rewards.getPredictionPower(idlePredictor)).to.equal(pre.idlePower - pre.idleBal);
    say("then unstaked and sent the rest, same round", `${fmt(rest)} SATORI moved`);
  });

  it("minting still flows: the hub mints through the controller, and nobody else can", async function () {
    const asRewards = await as(A.rewards);
    const headroom = (await token.generalAccrued()) - (await hub.onChainMinted()) - (await hub.merkleReserveCumulative());
    say("on-chain lane headroom", `${fmt(headroom)} SATORI`);
    if (headroom > 0n) {
      const to = (await ethers.getSigners())[6];
      await hub.connect(asRewards).rewardMint(to.address, 1n);
      expect(await token.balanceOf(to.address)).to.equal(1n);
    }
    await expect(controller.connect(safe).rewardMint(safe.address, 1n))
      .to.be.revertedWithCustomError(controller, "Unauthorized");
  });

  it("next round: emission is reported through the controller, and the predictor predicts on its stake", async function () {
    await nextRound();
    const accruedBefore = await token.generalAccrued();
    await hub.syncEmission();
    const accruedAfter = await token.generalAccrued();
    expect(accruedAfter).to.be.gt(accruedBefore);
    say("a round's Merkle reserve reported to the token", `+${fmt(accruedAfter - accruedBefore)} SATORI`);

    const p = await as(predictor);
    const power = await rewards.getPredictionPower(predictor);
    expect(power).to.be.gte(pre.stakerBal);
    const tx = await engine.connect(p).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: "0x01" }]);
    const receipt = await tx.wait();
    const made = receipt.logs.map((l) => { try { return engine.interface.parseLog(l); } catch { return null; } })
      .find((l) => l && l.name === "PredictionMade");
    expect(made.args.predictionPower).to.be.gt(0);
    say("predictor predicted the default game with power", `${fmt(made.args.predictionPower)} (stake ${fmt(pre.stakerBal)})`);

    // Its staker still carries the old indefinite lock until someone calls
    // unlock for it (the cutover does, for every locked wallet). Then it is
    // free: it sends half, and the pool follows at once.
    const s = await as(STAKER);
    const half = pre.stakerBal / 2n;
    await expect(token.connect(s).transfer(safe.address, half))
      .to.be.revertedWithCustomError(token, "Locked");
    await controller.connect(p).unlock(STAKER);
    await token.connect(s).transfer(safe.address, half);
    expect(await rewards.getPredictionPower(predictor)).to.equal(power - half);
    say("its staker sent half after the prediction: pool", `${fmt(power)} -> ${fmt(power - half)}`);
  });

  it("predictions made before the cutover still settle after it", async function () {
    await nextRound();
    await ethers.getContractAt("SatoriRegistry", A.registry)
      .then((r) => r.updateValuesStrict([DEFAULT_GAME]).catch(() => {}));
    let settled = 0;
    const games = await ethers.getContractAt("SatoriGames", A.games);
    for (let g = 1; g <= 12; g++) {
      if (!(await games.gameExists(g))) break;
      for (const who of [predictor, predictor2]) {
        await engine.settlePrediction(who, g);
        settled++;
      }
    }
    say("settle calls on pre-cutover and post-cutover predictions", `${settled} ok`);
  });

  it("a new wallet predicts with no step before it, counts from the next round, and one stake does not count twice", async function () {
    const [, , , , , rich, , w1, w2] = await ethers.getSigners();
    await token.connect(rich).transfer(w1.address, E(500));
    expect(await token.hasParticipated(w1.address)).to.equal(false);
    await engine.connect(w1).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: "0x01" }]);
    expect(await token.hasParticipated(w1.address)).to.equal(true);   // marked by its own prediction
    expect(await rewards.getPredictionPower(w1.address)).to.equal(0);
    await nextRound();
    expect(await rewards.getPredictionPower(w1.address)).to.equal(E(500));

    await engine.connect(w1).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: "0x01" }]);
    await token.connect(w1).transfer(w2.address, E(500));         // not locked
    expect(await rewards.getPredictionPower(w2.address)).to.equal(0);
    await engine.connect(w2).predictMultipleWithPayloads([{ gameId: DEFAULT_GAME, payload: "0x01" }]);
    const round = await token.getCurrentRound();
    expect((await engine.predictions(w2.address, DEFAULT_GAME, round)).rawPredictionPower).to.equal(0);
    expect((await engine.predictions(w1.address, DEFAULT_GAME, round)).rawPredictionPower).to.be.gt(0);
    await nextRound();
    expect(await rewards.getPredictionPower(w2.address)).to.equal(E(500));
    say("w1 predicted with 500, passed them to w2: w2's power that round", "0, then 500 the next round");
  });

  it("a broken hub holds no transfer: rewards down, a participating wallet still sends", async function () {
    const [, , , , , , , w1, w2] = await ethers.getSigners();
    const good = await ethers.provider.getCode(A.rewards);
    const broken = await (await ethers.getContractFactory("RevertsWithMessage")).deploy();
    await network.provider.send("hardhat_setCode", [A.rewards, await ethers.provider.getCode(await broken.getAddress())]);
    await expect(token.connect(w2).transfer(w1.address, E(1)))
      .to.emit(controller, "TransferHookFailed").withArgs(w2.address, w1.address, E(1));
    expect(await token.balanceOf(w1.address)).to.equal(E(1));
    await network.provider.send("hardhat_setCode", [A.rewards, good]);
  });

  it("the freezes Blockaid asks for: the controller and hook pointers stop moving", async function () {
    await token.connect(safe).freezeController();
    await token.connect(safe).freezeHook();
    expect(await token.controllerFrozen()).to.equal(true);
    expect(await token.hookFrozen()).to.equal(true);
    await expect(token.connect(safe).setController(A.hub))
      .to.be.revertedWithCustomError(token, "Frozen");
    await expect(token.connect(safe).setHook(A.hub))
      .to.be.revertedWithCustomError(token, "Frozen");
    // The hub stays upgradeable behind it, and still cannot lock.
    expect(await hub.upgradesRenounced()).to.equal(false);
  });
});
