const { expect } = require("chai");
const { deploySatoriFixture, pack1, VOTE } = require("./fixtures");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");

// Helper function to extract streamId from DataStreamCreated event
async function getStreamIdFromTx(tx, satoriContract) {
  const receipt = await tx.wait();
  const event = receipt.logs.find(log => {
    try {
      const parsed = satoriContract.interface.parseLog(log);
      return parsed && parsed.name === 'DataStreamCreated';
    } catch {
      return false;
    }
  });

  if (!event) throw new Error("DataStreamCreated event not found");
  const parsed = satoriContract.interface.parseLog(event);
  return parsed.args.streamId;
}

// Helper to advance to next day and call endRound
async function endRound(satori) {
  const currentTime = await time.latest();
  const nextMidnight = Math.floor(currentTime / 86400) * 86400 + 86400;
  await time.increaseTo(nextMidnight + 1);
  await time.increase(86400);
}

describe("LockedUntil Mechanism", function () {
  let satori, voting, rewards, bounties, registry;
  let owner, alice, bob, carol, voter;
  // UNIT = INITIAL_MINT/20. Setup gives alice=10U, bob=5U, carol=3U
  // (preserves original 400:200:120 ratio).
  let UNIT;
  let stream1;

  const UP = 1;
  const DOWN = 2;

  beforeEach(async function () {
    // `voter` exists only to pay for vote weight. Voting BURNS SATORI now, and
    // every balance assertion below is stated against alice/bob/carol's exact
    // UNIT multiples — so the burn is kept off all three.
    const _s = await ethers.getSigners();
    [owner, alice, bob, carol] = _s;
    voter = _s[6];

    const fix = await deploySatoriFixture();
    ;({ satori, voting, rewards, registry, bounties, owner } = fix);

    // Create a test stream. The steps here are single rounds, so the stream
    // must be writable each round: a 1440-minute (every-round) stream.
    const tx = await satori["createSimpleDataStream(string,address,uint24)"]("Test Stream", owner.address, 1440);
    stream1 = await getStreamIdFromTx(tx, satori);

    // Give actors tokens in 10:5:3 ratio derived from INITIAL_MINT.
    // UNIT = INITIAL_MINT/20 leaves headroom for stream-creation fees and the
    // dummy voters used in the batch-prediction test.
    const INITIAL_MINT = await satori.INITIAL_MINT();
    UNIT = INITIAL_MINT / 20n;
    await satori.transfer(alice.address, UNIT * 10n);
    await satori.transfer(bob.address, UNIT * 5n);
    await satori.transfer(carol.address, UNIT * 3n);

    // Burn for stream1 so predictions on it carry weight (40 SATORI funds this
    // vote plus the second one in the batch-prediction test below).
    await satori.transfer(voter.address, ethers.parseEther("40"));
    await satori.connect(voter).vote(stream1, VOTE);

    // Set initial value
    await registry.setValue(stream1, 100);
  });

  describe("After Prediction", function () {
    it("Should prevent a second prediction in the same round, with no lock", async function () {
      // Alice predicts
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // No transfer lock
      const lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);

      // Should fail to predict again in same round. Post-collapse the
      // one-batch-per-round lock (AlreadyPredicted) fires before the per-
      // entry DuplicatePrediction check — both errors mean "you can't
      // predict twice this round" but the unified path uses the broader
      // error code.
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(DOWN) }])
      ).to.be.revertedWithCustomError(satori, "AlreadyPredicted");
    });

    it("Should allow predictions in new round", async function () {
      // Alice predicts
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // No transfer lock
      let lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);

      // End round to round 1
      await endRound(satori);
      await registry.setValue(stream1, 150);

      // Should succeed to predict in round 1
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(DOWN) }]);

      // Still no transfer lock
      const newRound = await satori.getCurrentRound();
      expect((await satori.predictions(alice.address, stream1, newRound)).direction).to.equal(DOWN);
      lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);
    });
  });

  describe("While Delegated", function () {
    it("Should not lock balance when delegated: what is sent leaves the delegate's pool", async function () {
      // Alice delegates to Bob
      await satori.connect(alice).delegatePredictionPower(bob.address);
      expect(await rewards.getPredictionPower(bob.address)).to.equal(UNIT * 15n);

      // No transfer lock
      const lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);

      // The transfer goes through, and Bob's pool drops by it at once
      await satori.connect(alice).transfer(carol.address, 100);
      expect(await rewards.getPredictionPower(bob.address)).to.equal(UNIT * 15n - 100n);

      // Should fail to predict
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }])
      ).to.be.revertedWithCustomError(satori, "Delegated");
    });
  });

  describe("After Undelegation", function () {
    it("Should allow prediction the round after undelegation", async function () {
      // Delegate
      await satori.connect(alice).delegatePredictionPower(bob.address);

      // Undelegate
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);

      // No transfer lock
      let lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);

      // Should fail to predict in same round
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }])
      ).to.be.revertedWithCustomError(satori, "Locked");

      // End round
      await endRound(satori);
      await registry.setValue(stream1, 150);

      // Should succeed to predict in next round
      const newRound = await satori.getCurrentRound();
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);
      expect((await satori.predictions(alice.address, stream1, newRound)).direction).to.equal(UP);

      // Still no transfer lock
      lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);
    });
  });

  describe("Edge Cases", function () {
    it("Should handle changing delegation between users", async function () {
      // Delegate to Bob
      await satori.connect(alice).delegatePredictionPower(bob.address);
      let lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);

      // Change delegation to Carol (still delegated, still not locked)
      await satori.connect(alice).delegatePredictionPower(carol.address);
      lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);
      expect(await rewards.getPredictionPower(bob.address)).to.equal(UNIT * 5n);
      expect(await rewards.getPredictionPower(carol.address)).to.equal(UNIT * 13n);

      // Undelegate
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);
      lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);

      // End round
      await endRound(satori);

      // Now Alice can operate freely
      await satori.connect(alice).transfer(bob.address, 100);
    });

    it("Should handle prediction in the rounds after undelegating", async function () {
      // Alice delegates to Bob
      await satori.connect(alice).delegatePredictionPower(bob.address);

      // Alice undelegates
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);

      // End round
      await endRound(satori);
      await registry.setValue(stream1, 150);

      // Alice predicts
      const round1 = await satori.getCurrentRound();
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      let lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);
      expect((await satori.predictions(alice.address, stream1, round1)).direction).to.equal(UP);

      // End round
      await endRound(satori);
      await registry.setValue(stream1, 200);

      // Alice can predict again
      const round2 = await satori.getCurrentRound();
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(DOWN) }]);

      lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);
      expect((await satori.predictions(alice.address, stream1, round2)).direction).to.equal(DOWN);
    });

    it("Should not lock users who haven't predicted or delegated", async function () {
      // Carol has tokens but hasn't predicted or delegated
      const lockedUntil = await satori.lockedUntil(carol.address);
      expect(lockedUntil).to.equal(0);

      // Should be able to transfer
      await satori.connect(carol).transfer(alice.address, 100);
      expect(await satori.balanceOf(alice.address)).to.be.gt(UNIT * 10n);

      // Should be able to predict
      const currentRound = await satori.getCurrentRound();
      await satori.connect(carol).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);
      expect((await satori.predictions(carol.address, stream1, currentRound)).direction).to.equal(UP);
    });

    it("Should handle zero balance users", async function () {
      // Transfer all of Carol's balance away
      const carolBalance = await satori.balanceOf(carol.address);
      await satori.connect(carol).transfer(alice.address, carolBalance);

      // Carol has 0 balance
      expect(await satori.balanceOf(carol.address)).to.equal(0);

      // LockedUntil should still be 0
      const lockedUntil = await satori.lockedUntil(carol.address);
      expect(lockedUntil).to.equal(0);

      // Carol can delegate (even with 0 balance)
      await satori.connect(carol).delegatePredictionPower(bob.address);

      // Still not locked
      const lockedUntilAfter = await satori.lockedUntil(carol.address);
      expect(lockedUntilAfter).to.equal(0);
      expect((await rewards.predictionDelegateInfo(carol.address)).delegate).to.equal(bob.address);
    });
  });
});
