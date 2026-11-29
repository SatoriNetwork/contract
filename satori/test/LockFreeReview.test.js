// What the independent review of lock-free (2026-11-28) found, and the rule each
// fix keeps. (The same file on the review's own commit, full-pot 1f8610f4,
// asserts the two faults as the code then stood.)
//   1. A stake that leaves inside its predictor's own batch (an adapter game's
//      record calls out) was taken off twice: each game's commit snapshotted the
//      live pool and settle subtracted the round's whole lostDel again. The
//      staked side now comes from the batch's pin (SatoriRewards._roundStake).
//   2. A claim to the owner's own wallet (anyone may make it: claimFor) turned
//      unclaimed rewards, which count as power at once, into a receipt, which
//      counts from the next round. They now go on counting
//      (SatoriEngine.claimedToSelf): a predictor's only, and never above what
//      the wallet holds.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixtureOpts, pack1, voteFor } = require("./fixtures");

const E = (n) => ethers.parseEther(String(n));
const UP = 1;

async function nextRound() {
  const now = await time.latest();
  await time.increaseTo(Math.floor(now / 86400) * 86400 + 86400 + 1);
}
function eventOf(receipt, iface, name) {
  const out = [];
  for (const log of receipt.logs) {
    try { const p = iface.parseLog(log); if (p && p.name === name) out.push(p.args); } catch {}
  }
  return out;
}
async function markAsHub(fix, user) {
  const hubAddr = await fix.hub.getAddress();
  await network.provider.send("hardhat_impersonateAccount", [hubAddr]);
  await network.provider.send("hardhat_setBalance", [hubAddr, "0x56BC75E2D63100000"]);
  await fix.engine.connect(await ethers.getSigner(hubAddr)).markParticipated(user.address);
  await network.provider.send("hardhat_stopImpersonatingAccount", [hubAddr]);
}

describe("Lock-free review: what it found, fixed", function () {
  let fix, satori, token, hub, engine, rewards, registry, games, owner;
  let alice, bob, carol, pete, sink;
  let game;

  const power = (u) => rewards.getPredictionPower(u.address);
  const predict = (u) => engine.connect(u).predictMultipleWithPayloads([{ gameId: game, payload: pack1(UP) }]);

  beforeEach(async function () {
    fix = await deploySatoriFixtureOpts(2000, { still: true });
    ({ satori, token, hub, engine, rewards, registry, games, owner } = fix);
    [, alice, bob, carol, pete, sink] = fix.signers;
    const tx = await satori["createSimpleDataStream(string,address,uint24)"]("S", owner.address, 2880);
    game = eventOf(await tx.wait(), satori.interface, "DataStreamCreated")[0].streamId;
    await voteFor(satori, owner, game);
  });

  // alice, marked and holding 100 since an earlier round, wins once: `won` unclaimed, and a new round
  async function aliceWithRewards() {
    await token.transfer(alice.address, E(100));
    await markAsHub(fix, alice);
    await nextRound();
    await registry.setValue(game, 100);
    await predict(alice);
    await nextRound();
    await nextRound();
    await registry.setValue(game, 150);
    await engine.settlePrediction(alice.address, game);
    const won = await rewards.unclaimedRewards(alice.address);
    expect(won).to.be.gt(0n);
    await nextRound();
    expect(await power(alice)).to.equal(E(100) + won);
    return won;
  }

  // an adapter game whose record() calls out, on a stream of its own
  async function adapterGame() {
    const Omni = await ethers.getContractFactory("OmniReentryAdapter");
    const mal = await Omni.deploy(await engine.getAddress());
    await token.transfer(carol.address, E(100));   // registering an adapter burns a fee
    const typeId = eventOf(await (await satori.connect(carol).registerCommunityGameAdapter(await mal.getAddress(), "Omni")).wait(),
      games.interface, "GameAdapterRegistered")[0].gameTypeId;
    const s1 = eventOf(await (await satori["createSimpleDataStream(string,address,uint24)"]("A", owner.address, 2880)).wait(),
      satori.interface, "DataStreamCreated")[0].streamId;
    const id = eventOf(await (await satori.createGame(s1, typeId, "0x", "G")).wait(), games.interface, "GameCreated")[0].gameId;
    return { mal, s1, id };
  }
  const batch = (u, adapterId) => engine.connect(u).predictMultipleWithPayloads([
    { gameId: adapterId, payload: pack1(UP) }, { gameId: game, payload: pack1(UP) }]);
  // two rounds on UP was right: pete's prediction of the voted game is paid; → its RewardSplit
  async function settlePete() {
    await nextRound();
    await nextRound();
    await registry.setValue(game, 150);
    return eventOf(await (await engine.settlePrediction(pete.address, game)).wait(), rewards.interface, "RewardSplit")[0];
  }
  // what the stakers collect of it
  async function collected(stakers) {
    let credited = 0n;
    for (const u of stakers) {
      const got = eventOf(await (await hub.connect(u)["claim()"]()).wait(), rewards.interface, "DelegatorRewardsAccrued");
      for (const a of got) credited += a.amount;
    }
    return credited;
  }
  const allOf = (credited, funded) => {
    expect(funded).to.be.gt(0n);
    expect(credited).to.be.lte(funded);
    expect(funded - credited, `${credited} of ${funded}`).to.be.lt(funded / 1000000n);
  };
  // alice and bob stake 100 each with pete in this round; the next round the streams have their values
  async function staked(mal, s1) {
    for (const u of [alice, bob]) {
      await token.transfer(u.address, E(100));
      await hub.connect(u).delegatePredictionPower(pete.address);
    }
    await nextRound();
    await registry.setValue(game, 100);
    await registry.setValue(s1, 100);
  }
  const takes = async (mal, from, amount) => {
    await token.connect(from).approve(await mal.getAddress(), amount);
    await mal.armRecord(await token.getAddress(),
      token.interface.encodeFunctionData("transferFrom", [from.address, sink.address, amount]), true);
  };

  it("1. a stake that leaves inside its predictor's batch is taken off once: the stakers who stayed are credited what the win gave them, no more", async function () {
    const { mal, s1, id } = await adapterGame();
    await staked(mal, s1);
    expect(await power(pete)).to.equal(E(200));
    await takes(mal, alice, E(40));              // the adapter's record() takes 40 of alice's stake out, mid-batch
    await batch(pete, id);
    expect(await token.balanceOf(alice.address)).to.equal(E(60));
    const round = await satori.getCurrentRound();
    const split = await settlePete();
    expect(split.round).to.equal(round);
    allOf(await collected([alice, bob]), split.delegatorAmount);   // alice's 60 and bob's 100: all of it, not a wei more
  });

  it("1. a whole stake that leaves mid-batch: the staker who stayed takes the stakers' whole share, the predictor none of it", async function () {
    const { mal, s1, id } = await adapterGame();
    await staked(mal, s1);
    await takes(mal, alice, E(100));
    await batch(pete, id);
    const split = await settlePete();
    allOf(await collected([bob]), split.delegatorAmount);
    // pete holds nothing: his part is his fee on the stake that stayed, a tenth of it
    expect(split.predictorAmount * 9n - split.delegatorAmount).to.be.lt(split.delegatorAmount / 1000000n + 10n);
  });

  it("1. with the predictor's own tokens beside the stake: each side is paid on what stayed of it", async function () {
    const { mal, s1, id } = await adapterGame();
    await token.transfer(pete.address, E(100));
    await markAsHub(fix, pete);
    await staked(mal, s1);
    expect(await power(pete)).to.equal(E(300));
    await takes(mal, alice, E(40));
    await batch(pete, id);
    const split = await settlePete();
    allOf(await collected([alice, bob]), split.delegatorAmount);
    // own 100 and staked 160 stayed; the predictor keeps a tenth of the staked part: 116 to 144
    const [p, d] = [split.predictorAmount * 144n, split.delegatorAmount * 116n];
    expect(p > d ? p - d : d - p, `${split.predictorAmount} : ${split.delegatorAmount}`).to.be.lt(d / 1000000n + 1000n);
  });

  it("1. a staker that unstakes mid-batch: the same, by the other road out", async function () {
    const { mal, s1, id } = await adapterGame();
    await token.transfer(await mal.getAddress(), E(100));          // the adapter is itself a staker
    await token.transfer(bob.address, E(100));
    await hub.connect(bob).delegatePredictionPower(pete.address);
    await nextRound();
    await registry.setValue(game, 100);
    await registry.setValue(s1, 100);
    await mal.armRecord(await hub.getAddress(), hub.interface.encodeFunctionData("delegatePredictionPower", [pete.address]), true);
    await engine.connect(carol).predictMultipleWithPayloads([{ gameId: id, payload: pack1(UP) }]);   // its record() stakes the adapter with pete
    await nextRound();
    await nextRound();
    await registry.setValue(game, 110);
    await registry.setValue(s1, 110);
    expect(await power(pete)).to.equal(E(200));
    await mal.armRecord(await hub.getAddress(), hub.interface.encodeFunctionData("delegatePredictionPower", [ethers.ZeroAddress]), true);
    await batch(pete, id);                                          // its record() unstakes the adapter, mid-batch
    expect(await power(pete)).to.equal(E(100));
    const split = await settlePete();
    allOf(await collected([bob]), split.delegatorAmount);
  });

  it("2. a stranger's claimFor before a wallet predicts leaves its power as it was", async function () {
    const won = await aliceWithRewards();
    await hub.connect(bob).claimFor(alice.address, alice.address);   // anyone
    expect(await rewards.unclaimedRewards(alice.address)).to.equal(0n);
    expect(await token.balanceOf(alice.address)).to.equal(E(100) + won);
    expect(await power(alice)).to.equal(E(100) + won);
    await nextRound();
    expect(await power(alice)).to.equal(E(100) + won);
  });

  it("2. its own claim leaves its power as it was, before predicting and after", async function () {
    const won = await aliceWithRewards();
    await hub.connect(alice)["claim()"]();
    expect(await power(alice)).to.equal(E(100) + won);
    await nextRound();                                   // the stream's next value is due
    await registry.setValue(game, 160);
    await predict(alice);
    expect(await power(alice)).to.equal(E(100) + won);
    // the claimed tokens then sent away stop counting, like any others
    await token.connect(alice).transfer(sink.address, won);
    expect(await power(alice)).to.equal(E(100));
  });

  it("2. only the rewards count on: tokens that arrived this round do not ride along with a claim", async function () {
    const won = await aliceWithRewards();
    await token.transfer(alice.address, E(50));                       // arrived this round
    expect(await power(alice)).to.equal(E(100) + won);
    await hub.connect(bob).claimFor(alice.address, alice.address);
    expect(await token.balanceOf(alice.address)).to.equal(E(150) + won);
    expect(await power(alice)).to.equal(E(100) + won);                // not 150 + won
    await token.connect(alice).transfer(sink.address, E(50));
    expect(await power(alice)).to.equal(E(100) + won);
    await token.connect(alice).transfer(sink.address, E(10));
    expect(await power(alice)).to.equal(E(90) + won);
  });

  it("2. a wallet that moved this round: the claim counts on, capped at what it holds", async function () {
    const won = await aliceWithRewards();
    await token.connect(alice).transfer(sink.address, E(30));         // its lowest this round: 70
    expect(await power(alice)).to.equal(E(70) + won);
    await hub.connect(bob).claimFor(alice.address, alice.address);
    expect(await power(alice)).to.equal(E(70) + won);
    expect(await engine.stillBalance(alice.address)).to.equal(await token.balanceOf(alice.address));
  });

  it("2. a staker's claim stays a receipt: its stake grows from the next round, as before", async function () {
    await token.transfer(alice.address, E(100));
    await hub.connect(alice).delegatePredictionPower(pete.address);
    await nextRound();
    await registry.setValue(game, 100);
    await predict(pete);
    await nextRound();
    await nextRound();
    await registry.setValue(game, 150);
    await engine.settlePrediction(pete.address, game);
    await nextRound();
    const stakedBefore = await power(pete) - await rewards.unclaimedRewards(pete.address);
    expect(stakedBefore).to.equal(E(100));
    const got = eventOf(await (await hub.connect(alice)["claim()"]()).wait(), rewards.interface, "DelegatorRewardsAccrued");
    const earned = got.reduce((s, a) => s + a.amount, 0n);
    expect(earned).to.be.gt(0n);
    expect(await token.balanceOf(alice.address)).to.be.gt(E(100));
    expect(await engine.stillBalance(alice.address)).to.equal(E(100));               // the mint is a receipt
    expect(await power(pete) - await rewards.unclaimedRewards(pete.address)).to.equal(E(100));
    await nextRound();
    expect(await power(pete) - await rewards.unclaimedRewards(pete.address)).to.equal(await token.balanceOf(alice.address));
  });

  it("2. nobody but the hub tells the engine of a claim", async function () {
    await expect(engine.connect(alice).claimedToSelf(alice.address, E(1))).to.be.revertedWithCustomError(engine, "Unauthorized");
  });
});
