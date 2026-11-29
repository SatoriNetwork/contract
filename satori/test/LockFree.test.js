// No wallet is ever locked. One token still cannot count as power twice in a
// round, because only tokens that STAYED count:
//   - SatoriController is the token's controller and its transfer hook: it
//     mints for the hub, has no call that raises a lock, and passes a transfer
//     on to the hub without ever holding it. So the hub marks a wallet
//     participated by itself, at the wallet's first stake or prediction.
//   - A participating wallet's power is the lowest balance it held this round
//     (SatoriRewards._stillBalance); a prediction keeps only the power that
//     stayed to the round's end (_roundStake).
//   - A staker's stake follows its balance down at once (_stakerSent) and up
//     from the next round.
// These run on the real SatoriRewards (fixture opts.still), not the harness.

const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixtureOpts, pack1, voteFor } = require("./fixtures");

const E = (n) => ethers.parseEther(String(n));
const UP = 1, DOWN = 2;
const INDEFINITE = 16777215;

async function nextRound() {
  const now = await time.latest();
  await time.increaseTo(Math.floor(now / 86400) * 86400 + 86400 + 1);
}

async function streamIdOf(tx, satori) {
  const receipt = await tx.wait();
  for (const log of receipt.logs) {
    try {
      const parsed = satori.interface.parseLog(log);
      if (parsed && parsed.name === "DataStreamCreated") return parsed.args.streamId;
    } catch {}
  }
  throw new Error("DataStreamCreated not found");
}

// What the hub does at a wallet's first stake (SatoriEngine.markParticipated),
// without the stake: the wallet is marked participated in this round.
async function markAsHub(fix, user) {
  const hubAddr = await fix.hub.getAddress();
  await network.provider.send("hardhat_impersonateAccount", [hubAddr]);
  await network.provider.send("hardhat_setBalance", [hubAddr, "0x56BC75E2D63100000"]);
  await fix.engine.connect(await ethers.getSigner(hubAddr)).markParticipated(user.address);
  await network.provider.send("hardhat_stopImpersonatingAccount", [hubAddr]);
}

const near = (a, b, bps = 5n) => {
  const d = a > b ? a - b : b - a;
  const m = a > b ? a : b;
  expect(d * 10000n <= m * bps, `${a} vs ${b}`).to.equal(true);
};

describe("Lock-free: the controller", function () {
  let fix, token, hub, controller, owner, alice, bob, carol;

  beforeEach(async function () {
    fix = await deploySatoriFixtureOpts(2000, { still: true });
    ({ token, hub, controller, owner } = fix);
    [, alice, bob, carol] = fix.signers;
  });

  it("is the token's controller and its hook, and the hub is neither", async function () {
    expect(await token.controller()).to.equal(await controller.getAddress());
    expect(await token.hook()).to.equal(await controller.getAddress());
    expect(await controller.hub()).to.equal(await hub.getAddress());
    await network.provider.send("hardhat_impersonateAccount", [await hub.getAddress()]);
    await network.provider.send("hardhat_setBalance", [await hub.getAddress(), "0x56BC75E2D63100000"]);
    const asHub = await ethers.getSigner(await hub.getAddress());
    await expect(token.connect(asHub).setLock(alice.address, 0, INDEFINITE))
      .to.be.revertedWithCustomError(token, "Unauthorized");
    await expect(token.connect(asHub).markParticipated(alice.address))
      .to.be.revertedWithCustomError(token, "Unauthorized");
  });

  it("offers nothing that raises a lock", async function () {
    const names = [];
    controller.interface.forEachFunction((f) => names.push(f.name));
    expect(names.sort()).to.deep.equal([
      "HOOK_GAS", "accrueRewards", "hub", "markParticipated", "onTokenTransfer",
      "rewardMint", "token", "unlock", "unmarkParticipated",
    ]);
    expect(hub.interface.getFunction("voteLock")).to.equal(null);
    expect(hub.interface.getFunction("engineLock")).to.equal(null);
    expect(hub.interface.getFunction("lockUntilUndelegation")).to.equal(null);
    expect(hub.interface.getFunction("lockUntilNextRound")).to.equal(null);
  });

  it("mints and marks only for the hub, and takes the hook's call only from the token", async function () {
    await expect(controller.connect(alice).accrueRewards(1))
      .to.be.revertedWithCustomError(controller, "Unauthorized");
    await expect(controller.connect(alice).rewardMint(alice.address, 1))
      .to.be.revertedWithCustomError(controller, "Unauthorized");
    await expect(controller.connect(alice).markParticipated(bob.address))
      .to.be.revertedWithCustomError(controller, "Unauthorized");
    await expect(controller.connect(alice).unmarkParticipated(bob.address))
      .to.be.revertedWithCustomError(controller, "Unauthorized");
    await expect(controller.connect(alice).onTokenTransfer(alice.address, bob.address, 1))
      .to.be.revertedWithCustomError(controller, "Unauthorized");
    // The hub marks only on the engine's word (a wallet's own stake or prediction).
    await expect(hub.connect(alice).markParticipated(bob.address))
      .to.be.revertedWithCustomError(hub, "Unauthorized");
  });

  it("anyone can unlock a wallet locked before the controller, and nobody can lock one", async function () {
    await token.transfer(alice.address, E(100));
    // A lock from the old days: only reachable here by standing in as controller.
    await token.connect(owner).setController(owner.address);
    const round = await token.getCurrentRound();
    await token.connect(owner).setLock(alice.address, 0, INDEFINITE);
    await token.connect(owner).setLock(alice.address, 1, round + 50n);
    await token.connect(owner).setController(await controller.getAddress());

    await expect(token.connect(alice).transfer(bob.address, E(1)))
      .to.be.revertedWithCustomError(token, "Locked");
    await controller.connect(carol).unlock(alice.address);
    expect(await token.lockUntil(alice.address, 0)).to.equal(0);
    expect(await token.lockUntil(alice.address, 1)).to.equal(0);
    expect(await token.transferLockedUntil(alice.address)).to.equal(0);
    await token.connect(alice).transfer(bob.address, E(1));
    expect(await token.balanceOf(bob.address)).to.equal(E(1));
  });

  describe("with a hub that misbehaves", function () {
    let t, mock, ctl;

    beforeEach(async function () {
      const chainId = (await ethers.provider.getNetwork()).chainId;
      t = await (await ethers.getContractFactory("SatoriToken")).deploy(owner.address, owner.address, chainId);
      mock = await (await ethers.getContractFactory("ControllerHubMock")).deploy();
      ctl = await (await ethers.getContractFactory("SatoriController"))
        .deploy(await t.getAddress(), await mock.getAddress());
      await t.connect(owner).setController(await ctl.getAddress());
    });

    it("forwards the hub's mint, inside the token's ceiling", async function () {
      await mock.accrue(await ctl.getAddress(), E(100));
      await mock.mint(await ctl.getAddress(), alice.address, E(100));
      expect(await t.balanceOf(alice.address)).to.equal(E(100));
      await expect(mock.mint(await ctl.getAddress(), alice.address, 1)).to.be.revertedWith("mint");
      await expect(mock.accrue(await ctl.getAddress(), E(100000))).to.be.revertedWith("accrue");
    });

    // Alice is marked participated and holds 100; every transfer of hers runs the hook.
    async function marked() {
      await t.connect(owner).setHook(await ctl.getAddress());
      await mock.accrue(await ctl.getAddress(), E(100));
      await mock.mint(await ctl.getAddress(), alice.address, E(100));
      await mock.mark(await ctl.getAddress(), alice.address, true);
      expect(await t.hasParticipated(alice.address)).to.equal(true);
    }

    it("marks and unmarks a wallet for the hub", async function () {
      await mock.mark(await ctl.getAddress(), alice.address, true);
      expect(await t.hasParticipated(alice.address)).to.equal(true);
      await mock.mark(await ctl.getAddress(), alice.address, false);
      expect(await t.hasParticipated(alice.address)).to.equal(false);
    });

    it("tells the hub of a marked wallet's transfer, at an ordinary gas limit", async function () {
      await marked();
      await t.connect(alice).transfer(bob.address, E(1), { gasLimit: 200000 });
      expect(await mock.told()).to.equal(1);
      await t.connect(bob).transfer(carol.address, E(1));          // neither side marked
      expect(await mock.told()).to.equal(1);
    });

    for (const [mode, what] of [[1, "reverts with a message"], [3, "reverts with none"], [2, "burns all its gas"]]) {
      it(`a transfer goes through though the hub ${what}`, async function () {
        await marked();
        await mock.setMode(mode);
        await expect(t.connect(alice).transfer(bob.address, E(1), { gasLimit: 1300000 }))
          .to.emit(ctl, "TransferHookFailed").withArgs(alice.address, bob.address, E(1));
        expect(await t.balanceOf(bob.address)).to.equal(E(1));
        // And at whatever gas a wallet's own estimate picks.
        await t.connect(alice).transfer(bob.address, E(1));
        expect(await t.balanceOf(bob.address)).to.equal(E(2));
      });
    }

    it("with less than the hub's full share of gas, a failing hub reverts the transfer", async function () {
      await marked();
      await mock.setMode(1);
      await expect(t.connect(alice).transfer(bob.address, E(1), { gasLimit: 300000 }))
        .to.be.revertedWithCustomError(t, "HookFailedWithoutReason");
    });

    it("no gas limit sends a transfer through with a working hub untold", async function () {
      await marked();
      let told = 0n, went = 0;
      for (let gasLimit = 40000; gasLimit <= 1300000; gasLimit += 15000) {
        let ok = true;
        try { await (await t.connect(alice).transfer(bob.address, 1, { gasLimit })).wait(); }
        catch { ok = false; }
        if (ok) { told += 1n; went += 1; }
        expect(await mock.told(), `gas ${gasLimit}`).to.equal(told);
        expect(await t.balanceOf(bob.address), `gas ${gasLimit}`).to.equal(told);
      }
      expect(went).to.be.gt(50);
    });
  });
});

describe("Lock-free: only tokens that stayed count", function () {
  let fix, satori, token, hub, engine, rewards, registry, controller;
  let owner, alice, bob, carol, dave, pete, quin;
  let game;

  const power = (u) => rewards.getPredictionPower(u.address);
  const predict = (u, dir = UP) =>
    engine.connect(u).predictMultipleWithPayloads([{ gameId: game, payload: pack1(dir) }]);
  const unclaimed = (u) => rewards.unclaimedRewards(u.address);

  // Round 0: the stream, the wallets funded and marked participated, the game voted in.
  // Round 1: the anchor value. The wallets' tokens have stayed since round 0.
  beforeEach(async function () {
    fix = await deploySatoriFixtureOpts(2000, { still: true });
    ({ satori, token, hub, engine, rewards, registry, controller, owner } = fix);
    [, alice, bob, carol, dave, pete, quin] = fix.signers;

    const tx = await satori["createSimpleDataStream(string,address,uint24)"]("S", owner.address, 2880);
    game = await streamIdOf(tx, satori);
    await voteFor(satori, owner, game);
    for (const u of [alice, bob, carol]) {
      await token.transfer(u.address, E(100));
      await markAsHub(fix, u);
    }
    await nextRound();
    await registry.setValue(game, 100);
  });

  // Two rounds on, the value has risen: UP was right.
  async function settleUp(users) {
    await nextRound();
    await nextRound();
    await registry.setValue(game, 150);
    for (const u of users) await engine.settlePrediction(u.address, game);
  }

  describe("power", function () {
    it("a wallet not marked participated has none from its balance", async function () {
      await token.transfer(dave.address, E(100));
      expect(await power(dave)).to.equal(0);
      expect(await engine.stillBalance(dave.address)).to.equal(0);
      await nextRound();
      expect(await power(dave)).to.equal(0);
    });

    it("a wallet's first prediction marks it participated, and its balance counts from the next round", async function () {
      await token.transfer(dave.address, E(100));
      expect(await token.hasParticipated(dave.address)).to.equal(false);
      await predict(dave);                       // no step before it
      await predict(alice);
      expect(await token.hasParticipated(dave.address)).to.equal(true);
      expect(await power(dave)).to.equal(0);
      await nextRound();
      expect(await power(dave)).to.equal(E(100));
      // The first round's prediction carried no power, so it earns nothing.
      await nextRound();
      await registry.setValue(game, 150);
      await engine.settlePrediction(dave.address, game);
      await engine.settlePrediction(alice.address, game);
      expect(await unclaimed(dave)).to.equal(0);
      expect(await unclaimed(alice)).to.be.gt(0);
    });

    it("a wallet's first prediction starts its streak when right, on its whole balance, though its power is 0 that round", async function () {
      await token.transfer(dave.address, E(100));
      await token.transfer(pete.address, E(1) / 2n);   // under the 1 SATORI farming threshold
      await predict(dave);                              // marked by this prediction
      await predict(pete);
      expect(await power(dave)).to.equal(0);
      await settleUp([dave, pete]);
      expect(await engine.streaks(dave.address, game)).to.equal(1n);
      expect(await engine.streaks(pete.address, game)).to.equal(0n);
      expect(await unclaimed(dave)).to.equal(0);       // its power was 0: nothing earned
    });

    it("only the first: a wallet marked before, whose tokens arrived this round, is under the threshold", async function () {
      await markAsHub(fix, dave);                       // marked, holding nothing
      await nextRound();
      await token.transfer(dave.address, E(100));       // arrived this round: not still
      await predict(dave);
      expect(await power(dave)).to.equal(0);
      await settleUp([dave]);
      expect(await engine.streaks(dave.address, game)).to.equal(0n);
    });

    it("tokens received count from the next round", async function () {
      expect(await power(alice)).to.equal(E(100));
      await token.transfer(alice.address, E(40));
      expect(await power(alice)).to.equal(E(100));
      await nextRound();
      expect(await power(alice)).to.equal(E(140));
    });

    it("tokens sent stop counting at once, and coming back does not restore them this round", async function () {
      await token.connect(alice).transfer(dave.address, E(30));
      expect(await power(alice)).to.equal(E(70));
      await token.connect(dave).transfer(alice.address, E(30));
      expect(await power(alice)).to.equal(E(70));
      await nextRound();
      expect(await power(alice)).to.equal(E(100));
    });

    it("nobody is locked: a predictor sends right after predicting", async function () {
      await predict(alice);
      await token.connect(alice).transfer(dave.address, E(100));
      expect(await token.balanceOf(dave.address)).to.equal(E(100));
      expect(await token.transferLockedUntil(alice.address)).to.equal(0);
    });

    it("one stake cannot predict from two wallets in a round", async function () {
      await predict(alice);
      // Alice passes her tokens to Bob, who held 100 of his own since round 0.
      await token.connect(alice).transfer(bob.address, E(100));
      expect(await power(bob)).to.equal(E(100));       // his own, not 200
      await token.connect(bob).transfer(carol.address, E(200));
      expect(await power(bob)).to.equal(0);
      expect(await power(carol)).to.equal(E(100));     // hers, not 300
      // Everything any wallet can predict with this round is at most what the
      // three held when it began.
      expect((await power(alice)) + (await power(bob)) + (await power(carol))).to.be.lte(E(300));
      await nextRound();
      expect(await power(carol)).to.equal(E(300));
    });

    it("two wallets passing tokens back and forth each round gain nothing", async function () {
      // The point-sample trick: each holds the tokens at its own moment.
      for (let i = 0; i < 3; i++) {
        const a = await power(alice);
        await token.connect(alice).transfer(bob.address, E(100));
        const b = await power(bob);
        expect(a + b).to.be.lte(E(200));
        await token.connect(bob).transfer(alice.address, E(100));
        await nextRound();
      }
      expect(await power(alice)).to.equal(E(100));
      expect(await power(bob)).to.equal(E(100));
    });
  });

  describe("held to the round's end", function () {
    it("a prediction keeps only the power that stayed", async function () {
      await predict(alice);
      await predict(carol);
      await token.connect(alice).transfer(dave.address, E(50));
      await settleUp([alice, carol]);
      const a = await unclaimed(alice), c = await unclaimed(carol);
      expect(c).to.be.gt(0);
      near(a * 2n, c);
    });

    it("a prediction whose whole stake left earns nothing, and takes nothing from the others", async function () {
      await predict(alice);
      await predict(carol);
      await predict(bob);
      await token.connect(alice).transfer(dave.address, E(100));
      await settleUp([alice, carol, bob]);
      expect(await unclaimed(alice)).to.equal(0);
      near(await unclaimed(carol), await unclaimed(bob));
    });

    it("selling in a later round costs the earlier prediction nothing", async function () {
      await predict(alice);
      await predict(carol);
      await nextRound();
      await token.connect(alice).transfer(dave.address, E(100));
      await nextRound();
      await registry.setValue(game, 150);
      await engine.settlePrediction(alice.address, game);
      await engine.settlePrediction(carol.address, game);
      near(await unclaimed(alice), await unclaimed(carol));
    });

    it("rewards claimed to the wallet and sent on are counted as left", async function () {
      await predict(alice);
      await predict(carol);
      await settleUp([alice, carol]);              // both hold the same unclaimed now
      const u = await unclaimed(alice);
      expect(u).to.be.gt(0);
      near(u, await unclaimed(carol));

      // Same round as the settle: both predict again, with balance + unclaimed.
      expect(await power(alice)).to.equal(E(100) + u);
      await predict(alice);
      await predict(carol);
      await hub.connect(alice)["claim()"]();        // to herself: allowed after predicting
      await token.connect(alice).transfer(dave.address, u + E(50));

      await nextRound();
      await nextRound();
      await registry.setValue(game, 200);
      await engine.settlePrediction(alice.address, game);
      await engine.settlePrediction(carol.address, game);
      const gainA = await unclaimed(alice);
      const gainC = (await unclaimed(carol)) - u;
      // Alice kept 50 of 100 + u.
      near(gainA * (E(100) + u), gainC * E(50), 20n);
    });
  });

  describe("round rules without a lock", function () {
    it("no staking in the round you predicted", async function () {
      await predict(alice);
      await expect(hub.connect(alice).delegatePredictionPower(pete.address))
        .to.be.revertedWithCustomError(hub, "Locked");
      await nextRound();
      await hub.connect(alice).delegatePredictionPower(pete.address);
    });

    it("no predicting, and no other predictor, in the round you unstaked; the same one takes you back", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      await hub.connect(alice).delegatePredictionPower(ethers.ZeroAddress);
      await expect(predict(alice)).to.be.revertedWithCustomError(engine, "Locked");
      await expect(hub.connect(alice).delegatePredictionPower(quin.address))
        .to.be.revertedWithCustomError(hub, "Locked");
      await hub.connect(alice).delegatePredictionPower(pete.address);
      await hub.connect(alice).delegatePredictionPower(ethers.ZeroAddress);
      // Unstaked, her tokens move at once.
      await token.connect(alice).transfer(dave.address, E(100));
      await nextRound();
      await token.connect(dave).transfer(alice.address, E(100));
      await nextRound();
      await registry.setValue(game, 120);
      await predict(alice);
    });
  });

  describe("staking", function () {
    it("a wallet's first stake marks it participated, and the stake counts from the next round", async function () {
      await token.transfer(dave.address, E(100));
      expect(await token.hasParticipated(dave.address)).to.equal(false);
      await hub.connect(dave).delegatePredictionPower(pete.address);   // no step before it
      expect(await token.hasParticipated(dave.address)).to.equal(true);
      expect(await power(pete)).to.equal(0);
      await nextRound();
      expect(await power(pete)).to.equal(E(100));
    });

    it("tokens that stayed count for the predictor at once; a new wallet's from the next round", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      expect(await power(pete)).to.equal(E(100));
      expect(await power(alice)).to.equal(0);

      await token.transfer(dave.address, E(60));
      await hub.connect(dave).delegatePredictionPower(pete.address);
      expect(await power(pete)).to.equal(E(100));
      await nextRound();
      expect(await power(pete)).to.equal(E(160));
    });

    it("a staker is not locked: what it sends leaves the pool at once, what it receives joins next round", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      expect(await token.transferLockedUntil(alice.address)).to.equal(0);

      await token.transfer(alice.address, E(50));                 // waits for tomorrow
      expect(await power(pete)).to.equal(E(100));
      expect((await rewards.predictionDelegateInfo(pete.address)).power).to.equal(E(150));

      await token.connect(alice).transfer(dave.address, E(30));   // comes off what was waiting
      expect(await power(pete)).to.equal(E(100));
      expect((await rewards.predictionDelegateInfo(pete.address)).power).to.equal(E(120));

      await nextRound();
      expect(await power(pete)).to.equal(E(120));

      await token.connect(alice).transfer(dave.address, E(70));   // comes off the stake
      expect(await power(pete)).to.equal(E(50));
      await token.connect(dave).transfer(alice.address, E(70));   // back: counts tomorrow
      expect(await power(pete)).to.equal(E(50));
      await nextRound();
      expect(await power(pete)).to.equal(E(120));

      await token.connect(alice).transfer(dave.address, E(120));  // all of it
      expect(await power(pete)).to.equal(0);
      expect((await rewards.predictionDelegateInfo(pete.address)).power).to.equal(0);
      // Still staked, with nothing: unstaking works.
      await hub.connect(alice).delegatePredictionPower(ethers.ZeroAddress);
      expect(await power(pete)).to.equal(0);
    });

    it("a staker sending in the round it staked cannot lift the pool", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      await token.connect(alice).transfer(dave.address, E(100));
      await token.connect(dave).transfer(alice.address, E(100));
      expect(await power(pete)).to.equal(0);
      await nextRound();
      expect(await power(pete)).to.equal(E(100));
    });

    it("stake sent away after the predictor predicted stops earning; the staker who stayed is paid in full", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      await hub.connect(bob).delegatePredictionPower(pete.address);
      expect(await power(pete)).to.equal(E(200));
      await predict(pete);
      await predict(carol);                                       // 100 of her own
      await token.connect(alice).transfer(dave.address, E(100));  // Alice's stake leaves

      await settleUp([pete, carol]);
      const c = await unclaimed(carol);
      const p = await unclaimed(pete);
      const before = await token.balanceOf(bob.address);
      await hub.connect(bob)["claim()"]();
      const b = (await token.balanceOf(bob.address)) - before;
      await hub.connect(alice)["claim()"]();
      expect(await token.balanceOf(alice.address)).to.equal(0);   // nothing for the stake that left
      // Pete's prediction counts as 100, like Carol's: his fee plus Bob's share
      // is what Carol earned alone.
      expect(b).to.be.gt(0);
      near(p + b, c, 20n);
      near(p * 9n, b, 20n);                                       // the default 10% predictor fee
    });

    it("unstaking after the predictor predicted takes that stake out of the prediction", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      await hub.connect(bob).delegatePredictionPower(pete.address);
      await predict(pete);
      await predict(carol);
      await hub.connect(alice).delegatePredictionPower(ethers.ZeroAddress);
      await token.connect(alice).transfer(dave.address, E(100));  // free at once

      await settleUp([pete, carol]);
      const before = await token.balanceOf(bob.address);
      await hub.connect(bob)["claim()"]();
      const b = (await token.balanceOf(bob.address)) - before;
      near((await unclaimed(pete)) + b, await unclaimed(carol), 20n);
    });

    it("a staker's burn to vote lowers the pool by what was burnt, and it stays staked", async function () {
      await hub.connect(alice).delegatePredictionPower(pete.address);
      await token.connect(alice).approve(await hub.getAddress(), ethers.MaxUint256);
      await hub.connect(alice).vote(game, E(10));
      expect(await power(pete)).to.equal(E(90));
      expect((await rewards.predictionDelegateInfo(alice.address)).delegate).to.equal(pete.address);
    });
  });

  describe("a random walk against a model", function () {
    // Four wallets stake, unstake, send and receive at random over many rounds.
    // After every step the chain must equal a model with three lines of rules:
    // a round's start sets still = balance; a send lowers still (and a stake) to
    // the balance if that is lower; a receipt changes neither.
    it("each predictor's pool is the sum of its stakers' lowest balances, and its booked figure the sum of their balances", async function () {
      this.timeout(600_000);
      let seed = 0x5a7021;
      const rnd = (n) => {                       // mulberry32
        seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
      };
      const wallets = [alice, bob, carol, dave];
      await token.transfer(dave.address, E(100));
      await markAsHub(fix, dave);
      await nextRound();
      const preds = [pete, quin];
      const m = new Map();
      for (const w of wallets) {
        const bal = await token.balanceOf(w.address);
        m.set(w.address, { bal, still: bal, to: null, eff: 0n });
      }
      const min = (a, b) => (a < b ? a : b);
      const sent = (w, amt) => {
        const x = m.get(w.address);
        x.bal -= amt; x.still = min(x.still, x.bal);
        if (x.to) x.eff = min(x.eff, x.bal);
      };
      let stakes = 0, sendsWhileStaked = 0, maxGas = 0n;
      // Every transfer's whole cost, the hub's bookkeeping included.
      const send = async (from, to, amt) => {
        const r = await (await token.connect(from).transfer(to, amt)).wait();
        if (r.gasUsed > maxGas) maxGas = r.gasUsed;
      };

      for (let step = 0; step < 600; step++) {
        const w = wallets[rnd(wallets.length)];
        const x = m.get(w.address);
        const act = rnd(10);
        if (act === 0) {
          await nextRound();
          for (const y of m.values()) { y.still = y.bal; if (y.to) y.eff = y.bal; }
        } else if (act <= 2) {
          const p = preds[rnd(2)];
          try {
            await hub.connect(w).delegatePredictionPower(p.address);
            if (x.to !== p.address) { x.to = p.address; x.eff = min(x.still, x.bal); stakes++; }
          } catch (e) { /* the round rules refused it */ }
        } else if (act === 3) {
          if (x.to) { await hub.connect(w).delegatePredictionPower(ethers.ZeroAddress); x.to = null; x.eff = 0n; }
        } else if (act <= 6) {
          if (x.bal === 0n) continue;
          const amt = x.bal * BigInt(1 + rnd(100)) / 100n;
          const v = wallets[rnd(wallets.length)];
          if (x.to) sendsWhileStaked++;
          if (v.address === w.address || rnd(3) === 0) {
            await send(w, owner.address, amt);
            sent(w, amt);
          } else {
            await send(w, v.address, amt);
            sent(w, amt);
            m.get(v.address).bal += amt;
          }
        } else {
          const have = await token.balanceOf(owner.address);
          if (have === 0n) continue;
          const amt = min(E(1 + rnd(50)), have);
          await send(owner, w.address, amt);
          x.bal += amt;
        }

        for (const p of preds) {
          let pool = 0n, booked = 0n;
          for (const y of m.values()) if (y.to === p.address) { pool += y.eff; booked += y.bal; }
          expect(await power(p), `step ${step}: pool of ${p.address}`).to.equal(pool);
          expect((await rewards.predictionDelegateInfo(p.address)).power, `step ${step}: booked`).to.equal(booked);
        }
        for (const v of wallets) {
          const y = m.get(v.address);
          expect(await token.balanceOf(v.address), `step ${step}: balance`).to.equal(y.bal);
          expect(await engine.stillBalance(v.address), `step ${step}: still`).to.equal(y.still);
          expect(await power(v), `step ${step}: own power`).to.equal(y.to ? 0n : y.still);
          expect(await token.transferLockedUntil(v.address)).to.equal(0);
        }
      }
      // The walk did what it is for.
      expect(stakes).to.be.gt(10);
      expect(sendsWhileStaked).to.be.gt(10);
      // SatoriController gives the hub HOOK_GAS for a transfer and lets the
      // transfer through if that runs out: the bookkeeping must stay far inside it.
      console.log(`      costliest transfer: ${maxGas} gas of HOOK_GAS ${await controller.HOOK_GAS()}`);
      expect(maxGas * 2n).to.be.lt(await controller.HOOK_GAS());
    });
  });

  describe("the hook never holds a transfer", function () {
    it("a participating wallet's transfer goes through when rewards cannot record it", async function () {
      await token.transfer(dave.address, E(10));
      const broken = await (await ethers.getContractFactory("RevertsWithMessage")).deploy();
      const code = await ethers.provider.getCode(await broken.getAddress());
      await network.provider.send("hardhat_setCode", [await rewards.getAddress(), code]);

      await expect(token.connect(alice).transfer(dave.address, E(1)))
        .to.emit(controller, "TransferHookFailed").withArgs(alice.address, dave.address, E(1));
      expect(await token.balanceOf(dave.address)).to.equal(E(11));
      await token.connect(dave).transfer(pete.address, E(1));      // neither side marked: no hook
    });
  });
});
