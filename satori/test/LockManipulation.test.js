/**
 * LOCK MANIPULATION TEST SUITE
 *
 * Written when predicting and delegating transfer-locked a wallet. Nobody is
 * transfer-locked any more (test/LockFree.test.js proves that, and what
 * replaced the lock), so the tests of the lock itself are gone. What is left
 * here are the round rules that never were a transfer lock:
 *   a) one prediction batch per round
 *   b) no predicting while delegated, or in the round you undelegated
 *   c) transfers, in and out, around a prediction or a delegation go through
 */

const { expect } = require("chai");
const { deploySatoriFixture, RAW_TOLERANCE, pack1, makeEligible } = require("./fixtures");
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

// Helper to advance to next round
async function advanceRound() {
  await time.increase(86400);
}

describe("Lock Manipulation Tests", function () {
  let satori, voting, rewards, bounties, registry;
  // PER_ACTOR = INITIAL_MINT/8 (was 200). HALF = PER_ACTOR/2 (was 100).
  // Inner transfers between actors use HALF; recipient ends with 1.5×PER_ACTOR.
  let PER_ACTOR, HALF;
  let owner, alice, bob, carol, dave;
  let stream1, stream2;

  const UP = 1;
  const DOWN = 2;

  beforeEach(async function () {
    const fix = await deploySatoriFixture();
    ;({ satori, voting, rewards, registry, bounties } = fix);
    owner = fix.owner;
    [, alice, bob, carol, dave] = fix.signers;

    // Enable test mode

    // Create test streams. The lock assertions here are stated in single
    // rounds ("locked until round + 1"), so the streams must be writable
    // every round: 1440-minute (every-round) streams.
    const tx1 = await satori["createSimpleDataStream(string,address,uint24)"]("ETH/USD", owner.address, 1440);
    stream1 = await getStreamIdFromTx(tx1, satori);

    const tx2 = await satori["createSimpleDataStream(string,address,uint24)"]("BTC/USD", owner.address, 1440);
    stream2 = await getStreamIdFromTx(tx2, satori);

    // The old third "DUMMY" stream existed only to dilute the eligibility
    // threshold so stream1 and stream2 both cleared it. There is no threshold
    // and no top-N any more — every enabled game with weight > 0 earns — so the
    // dilution stream has no job left and is gone.

    // Distribute tokens
    const INITIAL_MINT = await satori.INITIAL_MINT();
    PER_ACTOR = INITIAL_MINT / 8n;
    HALF = PER_ACTOR / 2n;
    await satori.transfer(alice.address, PER_ACTOR);
    await satori.transfer(bob.address, PER_ACTOR);
    await satori.transfer(carol.address, PER_ACTOR);
    await satori.transfer(dave.address, PER_ACTOR);

    // Weight both streams from DAVE's balance only. Voting BURNS, and every
    // lock/transfer assertion in this file is stated in exact multiples of
    // PER_ACTOR — so the burn is kept off alice/bob/carol entirely. Dave takes
    // the whole 20-SATORI cost and is otherwise unused.
    await makeEligible(satori, dave, [stream1, stream2]);

    // Set initial values
    await registry.setValue(stream1, 1000);
    await registry.setValue(stream2, 50000);
  });

  describe("1. Transfer While Prediction-Locked", function () {
    /**
     * TEST: Predict, then transfer in a later round or receive in the same one
     * EXPECTED: Both go through
     * WHY: A prediction does not hold the wallet's tokens
     */
    it("Should allow transfer after lock expires", async function () {
      // Round 1: Alice predicts (locked until round 2)
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Advance to round 2 (can predict again but not transfer)
      await advanceRound();

      // Advance to round 3 (now can transfer - one extra round for transfers)
      await advanceRound();

      // Now Alice can transfer
      await satori.connect(alice).transfer(bob.address, HALF);

      const bobBalance = await satori.balanceOf(bob.address);
      expect(bobBalance).to.equal(PER_ACTOR + HALF);
    });

    it("Should allow receiving transfers while locked", async function () {
      // Alice predicts (locked)
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Bob sends to Alice - should succeed
      await satori.connect(bob).transfer(alice.address, HALF);

      const aliceBalance = await satori.balanceOf(alice.address);
      expect(aliceBalance).to.equal(PER_ACTOR + HALF);
    });
  });

  describe("2. Transfer While Delegation-Locked", function () {
    /**
     * TEST: Delegate, undelegate, then transfer
     * EXPECTED: The transfer goes through
     * WHY: A delegation does not hold the wallet's tokens
     */
    it("Should allow transfer after undelegation and lock expiry", async function () {
      // Alice delegates to Bob
      await satori.connect(alice).delegatePredictionPower(bob.address);

      // Alice undelegates (locked until round 2)
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);

      // Advance to round 2 (can predict but not transfer)
      await advanceRound();

      // Advance to round 3 (now can transfer - one extra round for transfers)
      await advanceRound();

      // Now Alice can transfer
      await satori.connect(alice).transfer(carol.address, HALF);

      const carolBalance = await satori.balanceOf(carol.address);
      expect(carolBalance).to.equal(PER_ACTOR + HALF);
    });
  });

  describe("3. Predict While Locked", function () {
    /**
     * ATTACK: Predict, then try to predict again before unlock
     * EXPECTED: Should fail - can only predict once per round
     * WHY: Prevents double predictions
     */
    it("Should prevent second prediction in same round", async function () {
      // First prediction
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Try to predict again
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream2, payload: pack1(DOWN) }])
      ).to.be.revertedWithCustomError(satori, "AlreadyPredicted");
    });

    it("Should prevent prediction while delegated", async function () {
      // Alice delegates to Bob
      await satori.connect(alice).delegatePredictionPower(bob.address);

      // Alice tries to predict herself
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }])
      ).to.be.revertedWithCustomError(satori, "Delegated");
    });

    it("Should allow prediction after lock expires", async function () {
      // Alice predicts
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Advance to next round
      await advanceRound();

      // Update stream value
      await registry.setValue(stream1, 1100);

      // Now Alice can predict again
      const round2 = await satori.getCurrentRound();
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(DOWN) }]);

      const prediction = await satori.predictions(alice.address, stream1, round2);
      expect(prediction.direction).to.equal(DOWN);
    });

    it("Should prevent batch prediction while locked", async function () {
      // Alice predicts on stream1
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Try batch prediction including stream2
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([
          { gameId: stream2, payload: pack1(DOWN) }
        ])
      ).to.be.revertedWithCustomError(satori, "AlreadyPredicted");
    });
  });

  describe("4. Lock Inheritance on Token Receive", function () {
    /**
     * TEST: Receive tokens after predicting, then send everything in a later round
     * EXPECTED: The whole balance moves
     * WHY: A prediction does not hold the wallet's tokens
     */
    it("Should allow transferring all tokens after lock expires", async function () {
      // Alice predicts with 1000 tokens
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Alice receives 500 more
      await satori.connect(bob).transfer(alice.address, HALF);

      // Advance to round 2 (can predict but not transfer)
      await advanceRound();

      // Advance to round 3 (can transfer now)
      await advanceRound();

      // Alice can now transfer all 1500 tokens
      await satori.connect(alice).transfer(carol.address, PER_ACTOR + HALF);

      const aliceBalance = await satori.balanceOf(alice.address);
      expect(aliceBalance).to.equal(0);
    });
  });

  describe("6. Max Lock Undelegation", function () {
    /**
     * TEST: Delegate, undelegate, repeat
     * EXPECTED: No transfer lock is ever set
     * WHY: A delegation does not hold the wallet's tokens
     */
    it("Should allow transfer after undelegation lock expires", async function () {
      // Round 1: Delegate then undelegate (locked until round 2)
      await satori.connect(alice).delegatePredictionPower(bob.address);
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);

      // Advance to round 2 (can predict but not transfer)
      await advanceRound();

      // Advance to round 3 (can transfer now)
      await advanceRound();

      // Now Alice can transfer
      await satori.connect(alice).transfer(carol.address, HALF);

      const carolBalance = await satori.balanceOf(carol.address);
      expect(carolBalance).to.equal(PER_ACTOR + HALF);
    });

    it("Should handle multiple delegation cycles correctly", async function () {
      // Cycle 1: Delegate, undelegate, wait
      await satori.connect(alice).delegatePredictionPower(bob.address);
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);
      const round1 = await satori.getCurrentRound();
      await advanceRound(); // Next round

      // Cycle 2: Delegate again, undelegate again
      const round2 = await satori.getCurrentRound();
      await satori.connect(alice).delegatePredictionPower(carol.address);
      await satori.connect(alice).delegatePredictionPower(ethers.ZeroAddress);

      // No transfer lock after either cycle
      const currentRound = await satori.getCurrentRound();
      const lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0);
      expect(currentRound).to.equal(round2);
    });
  });

  describe("7. Double Prediction Attempt", function () {
    /**
     * ATTACK: Try to predict twice in same round via different methods
     * EXPECTED: All attempts should fail
     * WHY: Only one prediction batch allowed per round
     */
    it("Should prevent predict() then predictMultiple() in same round", async function () {
      // First predict on stream1
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Try batch prediction on stream2
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream2, payload: pack1(DOWN) }])
      ).to.be.revertedWithCustomError(satori, "AlreadyPredicted");
    });

    it("Should prevent predictMultiple() then predict() in same round", async function () {
      // First batch predict
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Try single prediction
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream2, payload: pack1(DOWN) }])
      ).to.be.revertedWithCustomError(satori, "AlreadyPredicted");
    });

    it("Should prevent two predictMultiple() calls in same round", async function () {
      // First batch
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      // Second batch
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream2, payload: pack1(DOWN) }])
      ).to.be.revertedWithCustomError(satori, "AlreadyPredicted");
    });

    it("Should prevent predicting same stream twice via predictMultiple", async function () {
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([
          { gameId: stream1, payload: pack1(UP) },
          { gameId: stream1, payload: pack1(DOWN) }
        ])
      ).to.be.revertedWithCustomError(satori, "DuplicatePrediction");
    });
  });

  describe("8. Batch Prediction Lock", function () {
    /**
     * TEST: Make batch prediction, then transfer and predict in later rounds
     * EXPECTED: A batch behaves as one prediction
     * WHY: All predictions in a batch happen in same round
     */
    it("Should unlock batch prediction after one round for predictions, two for transfers", async function () {
      // Round 1: Batch predict
      await satori.connect(alice).predictMultipleWithPayloads([
        { gameId: stream1, payload: pack1(UP) },
        { gameId: stream2, payload: pack1(DOWN) }
      ]);

      // Advance to round 2 (can predict but not transfer)
      await advanceRound();

      // Advance to round 3 (can transfer now)
      await advanceRound();

      // Should be unlocked for transfers
      await satori.connect(alice).transfer(bob.address, HALF);

      const bobBalance = await satori.balanceOf(bob.address);
      expect(bobBalance).to.equal(PER_ACTOR + HALF);
    });

    it("Should use same prediction power for all streams in batch", async function () {
      // Alice has 200 tokens
      // Batch predict on 2 streams: each prediction stores totalPower/batchSize = 100 ether.
      const currentRound = await satori.getCurrentRound();
      await satori.connect(alice).predictMultipleWithPayloads([
        { gameId: stream1, payload: pack1(UP) },
        { gameId: stream2, payload: pack1(DOWN) }
      ]);

      // Check both predictions have same (divided) power
      const pred1 = await satori.predictions(alice.address, stream1, currentRound);
      const pred2 = await satori.predictions(alice.address, stream2, currentRound);

      expect(pred1.rawPredictionPower).to.be.closeTo(HALF, RAW_TOLERANCE);
      expect(pred2.rawPredictionPower).to.be.closeTo(HALF, RAW_TOLERANCE);
    });

    it("Should prevent prediction after failed batch attempt", async function () {
      // Try batch with invalid stream (should fail)
      await expect(
        satori.connect(alice).predictMultipleWithPayloads([
          { gameId: stream1, payload: pack1(UP) },
          { gameId: 999, payload: pack1(DOWN) } // Invalid stream
        ])
      ).to.be.revertedWithCustomError(satori, "UnknownStream");

      // Alice should NOT be locked (batch failed completely)
      const lockedUntil = await satori.lockedUntil(alice.address);
      expect(lockedUntil).to.equal(0); // Not locked

      // Alice can still predict normally
      const currentRound = await satori.getCurrentRound();
      await satori.connect(alice).predictMultipleWithPayloads([{ gameId: stream1, payload: pack1(UP) }]);

      const prediction = await satori.predictions(alice.address, stream1, currentRound);
      expect(prediction.direction).to.equal(UP);
    });
  });
});
