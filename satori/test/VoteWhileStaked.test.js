const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixture, pack1, VOTE } = require("./fixtures");

/**
 * Burning to vote while staked (prediction power delegated).
 *
 * Nobody is transfer-locked, so a burn needs no step around a lock. A staker's
 * burn is a fall in its balance like any send: the transfer hook takes the
 * burnt amount out of its predictor's pool at once (SatoriRewards._stakerSent)
 * and the staker stays staked. The hub no longer unstakes and restakes it.
 *
 * THE SEAM THIS FILE EXISTS TO PROVE: a delegate predicts in round R against a
 * pool that includes the delegator; the delegator then votes in R. Both parties
 * then claim. Nobody may be paid twice, the burnt tokens must stop earning, and
 * the protocol must not mint more than the round's budget.
 */

const UP = 1;

// The stream here is pure scaffolding: this file is about the burn-vote and
// the delegation pool, which are ROUND-level mechanics. It needs an every-round stream so a predict/settle cycle fits into
// consecutive rounds. Public callers may no longer create cadence-1 streams, so
// these are created by the ADMIN (`owner`, which is `rewards.admin()`) with an
// explicit cadence of 1 via the 3-arg overload.
const ADMIN_CADENCE_1 = "createSimpleDataStream(string,address,uint24)";

async function nextRound() {
  const t = await time.latest();
  await time.increaseTo(Math.floor(Number(t) / 86400) * 86400 + 86400 + 1);
}

async function streamIdFrom(tx, satori) {
  const r = await tx.wait();
  for (const log of r.logs) {
    try {
      const p = satori.interface.parseLog(log);
      if (p && p.name === "DataStreamCreated") return p.args.streamId;
    } catch (_) {}
  }
  throw new Error("DataStreamCreated not found");
}

describe("voting while staked", function () {
  this.timeout(180000);

  let fx, satori, voting, rewards, registry, token, owner, signers;

  beforeEach(async function () {
    fx = await deploySatoriFixture();
    ({ satori, voting, rewards, registry, token, owner, signers } = fx);
  });

  // ---------------------------------------------------------------------------
  // The load-bearing case: staked with a predictor.
  // ---------------------------------------------------------------------------
  describe("staked by prediction delegation", function () {
    it("votes without leaving the pool; delegation survives and power drops by exactly the burn", async function () {
      const [, alice, bob] = signers;
      await satori.transfer(alice.address, ethers.parseEther("100"));
      await satori.transfer(bob.address, ethers.parseEther("50"));

      const sid = await streamIdFrom(
        await satori[ADMIN_CADENCE_1]("S", owner.address, 720), satori);
      await satori.connect(owner).vote(sid, VOTE);

      // Alice delegates her prediction power to Bob.
      await satori.connect(alice).delegatePredictionPower(bob.address);
      const [delBefore] = await rewards.predictionDelegateInfo(alice.address);
      expect(delBefore).to.equal(bob.address);

      // She is not locked.
      expect(await token.transferLockedUntil(alice.address)).to.equal(0);

      const bobPowerBefore = await rewards.getPredictionPower(bob.address);
      const aliceBalBefore = await satori.balanceOf(alice.address);

      await satori.connect(alice).vote(sid, VOTE);

      // Still delegated to the same person afterwards: she never left.
      const [delAfter] = await rewards.predictionDelegateInfo(alice.address);
      expect(delAfter, "delegation must survive the vote").to.equal(bob.address);

      // Her balance fell by the burn...
      expect(await satori.balanceOf(alice.address)).to.equal(aliceBalBefore - VOTE);

      // ...and CRITICALLY Bob's prediction power fell by exactly the same
      // amount. This is the assertion that would fail under the naive
      // "just let them burn" approach, where the rate pool is never reduced
      // and Bob keeps predicting on destroyed tokens.
      expect(
        await rewards.getPredictionPower(bob.address),
        "delegate power must drop by exactly the burnt amount"
      ).to.equal(bobPowerBefore - VOTE);

      // And she is still free: a transfer goes through and leaves the pool too.
      await satori.connect(alice).transfer(owner.address, 1n);
      expect(await rewards.getPredictionPower(bob.address)).to.equal(bobPowerBefore - VOTE - 1n);
    });

    it("a second vote compounds correctly: power tracks the running balance", async function () {
      const [, alice, bob] = signers;
      await satori.transfer(alice.address, ethers.parseEther("100"));

      const sid = await streamIdFrom(
        await satori[ADMIN_CADENCE_1]("S", owner.address, 720), satori);
      await satori.connect(owner).vote(sid, VOTE);
      await satori.connect(alice).delegatePredictionPower(bob.address);

      const before = await rewards.getPredictionPower(bob.address);
      await satori.connect(alice).vote(sid, VOTE);
      await satori.connect(alice).vote(sid, VOTE);

      expect(await rewards.getPredictionPower(bob.address))
        .to.equal(before - VOTE * 2n);
      expect(await voting.gameWeight(sid)).to.equal(VOTE * 3n); // owner + alice x2
    });
  });

  // ---------------------------------------------------------------------------
  // THE SEAM. Delegate predicts in R, delegator votes in R (closing and
  // reopening their period inside R), both then claim.
  // ---------------------------------------------------------------------------
  describe("the period seam: delegate predicts and delegator votes in the SAME round", function () {
    it("neither party double-claims and the protocol does not over-mint", async function () {
      const [, alice, bob, carol] = signers;
      await satori.transfer(alice.address, ethers.parseEther("100"));
      await satori.transfer(bob.address, ethers.parseEther("100"));
      await satori.transfer(carol.address, ethers.parseEther("100"));

      const sid = await streamIdFrom(
        await satori[ADMIN_CADENCE_1]("S", owner.address, 720), satori);
      await satori.connect(carol).vote(sid, VOTE);

      // Alice backs Bob.
      await satori.connect(alice).delegatePredictionPower(bob.address);

      await nextRound();
      await registry.setValue(sid, 100);

      // Bob predicts in round R, against a pool that INCLUDES Alice.
      await satori.connect(bob)
        .predictMultipleWithPayloads([{ gameId: sid, payload: pack1(UP) }]);

      // Alice votes in the SAME round R — closing and reopening her period.
      await satori.connect(alice).vote(sid, VOTE);

      // Resolve the prediction upward so Bob wins.
      await nextRound();
      await registry.setValue(sid, 150);
      await nextRound();
      await registry.setValue(sid, 200);
      await satori.settlePrediction(bob.address, sid);

      const supplyBeforeClaims = await satori.totalSupply();

      // Both claim, twice each — a second claim must be a no-op, which is what
      // catches a period seam that pays the same round from two periods.
      await satori.connect(bob).claim();
      const bobAfterFirst = await satori.balanceOf(bob.address);
      await satori.connect(bob).claim();
      expect(await satori.balanceOf(bob.address),
        "second claim must pay nothing").to.equal(bobAfterFirst);

      await satori.connect(alice).claim();
      const aliceAfterFirst = await satori.balanceOf(alice.address);
      await satori.connect(alice).claim();
      expect(await satori.balanceOf(alice.address),
        "second claim must pay nothing").to.equal(aliceAfterFirst);

      // The protocol minted no more than one round's budget across both parties.
      const minted = (await satori.totalSupply()) - supplyBeforeClaims;
      expect(minted, "must not exceed a single round's budget")
        .to.be.lte(ethers.parseEther("720"));
    });

    it("the round the delegator voted in pays them on what stayed: the burnt part earns nothing", async function () {
      const [, alice, bob, carol] = signers;
      await satori.transfer(alice.address, ethers.parseEther("100"));
      await satori.transfer(bob.address, ethers.parseEther("100"));
      await satori.transfer(carol.address, ethers.parseEther("100"));

      const sid = await streamIdFrom(
        await satori[ADMIN_CADENCE_1]("S", owner.address, 720), satori);
      await satori.connect(carol).vote(sid, VOTE);
      await satori.connect(alice).delegatePredictionPower(bob.address);

      await nextRound();
      await registry.setValue(sid, 100);
      await satori.connect(bob)
        .predictMultipleWithPayloads([{ gameId: sid, payload: pack1(UP) }]);

      // Alice votes in R, after Bob predicted with her 100. She stays staked;
      // the 10 she burnt left before the round ended, so Bob's prediction counts
      // as 190 of the 200 it was made with, and her stake as the 90 that stayed.
      await satori.connect(alice).vote(sid, VOTE);
      expect((await rewards.predictionDelegateInfo(alice.address)).delegate).to.equal(bob.address);

      await nextRound();
      await registry.setValue(sid, 150);
      await nextRound();
      await registry.setValue(sid, 200);
      await satori.settlePrediction(bob.address, sid);

      // Bob (the predictor) is paid for R: his own 100, plus his fee on Alice's 90.
      const bobBalBefore = await satori.balanceOf(bob.address);
      await satori.connect(bob).claim();
      expect(await rewards.unclaimedRewards(bob.address)).to.equal(0n);
      const bobGain = (await satori.balanceOf(bob.address)) - bobBalBefore;

      // Alice is paid for the 90 that stayed, less Bob's fee. The share of the
      // 10 she burnt is paid to nobody, so the cost lands on her alone.
      const aliceBalBefore = await satori.balanceOf(alice.address);
      await satori.connect(alice).claim();
      const aliceGain = (await satori.balanceOf(alice.address)) - aliceBalBefore;
      expect(aliceGain, "the stake that stayed is paid").to.be.gt(0n);

      const feeBps = BigInt(await rewards.effectivePredictorFee(bob.address));
      const bobParts = 100n * 10000n + 90n * feeBps;
      const aliceParts = 90n * (10000n - feeBps);
      const lhs = bobGain * aliceParts, rhs = aliceGain * bobParts;
      const diff = lhs > rhs ? lhs - rhs : rhs - lhs;
      expect(diff * 10000n <= (lhs > rhs ? lhs : rhs) * 20n,
        `bob ${bobGain} : alice ${aliceGain} is not ${bobParts} : ${aliceParts}`).to.equal(true);

      // And the round paid out less than a round in which nothing left: the
      // burnt 10 of the 200 earned nothing.
      const full = (await satori.emissionRateNow()) - (await satori.devRateNow());
      expect(bobGain + aliceGain).to.be.lt(full * 190n / 200n);
    });
  });

  // ---------------------------------------------------------------------------
  // The exploit this whole design exists to prevent.
  // ---------------------------------------------------------------------------
  describe("the double-spend it closes", function () {
    it("burning everything leaves the delegate with no phantom power", async function () {
      const [, alice, bob] = signers;
      const stake = ethers.parseEther("40");
      await satori.transfer(alice.address, stake);

      const sid = await streamIdFrom(
        await satori[ADMIN_CADENCE_1]("S", owner.address, 720), satori);
      await satori.connect(owner).vote(sid, VOTE);
      await satori.connect(alice).delegatePredictionPower(bob.address);

      const bobBase = await rewards.getPredictionPower(bob.address);

      // Alice burns her ENTIRE balance for vote weight.
      await satori.connect(alice).vote(sid, stake);

      expect(await satori.balanceOf(alice.address)).to.equal(0n);
      // She got permanent governance weight for it...
      expect(await voting.gameWeight(sid)).to.equal(VOTE + stake);
      // ...and Bob got NOTHING lasting from it. Under the naive approach he
      // would still be predicting with all 40 of her destroyed tokens.
      expect(
        await rewards.getPredictionPower(bob.address),
        "no phantom power may survive the burn"
      ).to.equal(bobBase - stake);
    });
  });
});
