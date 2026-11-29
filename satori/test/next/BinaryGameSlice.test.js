// A binary game-round pays its whole slice P to its right predictions, by weight
// (the owner, 2026-11-27: a wrong prediction's share goes to those that were right).
//
// The engine scores each prediction on the values after its own hour, so on a
// game other than a Sentiment game an UP at 01:00 and a DOWN at 13:00 can both be
// right. A right prediction is paid P x its weight / the round's right weight,
// which is known once every hour of the round that was predicted in is decided.
// Until then a win is scored (streak, slot) and its payment held. (The default
// game is a Sentiment game and pays pari-mutuel: see CoinedDefaultFlow.test.js.)
const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySplitFixture } = require("./splitFixture");

const HOUR = 3600;
const DAY = 86400;
const UP = 1;
const DOWN = 2;
const pack1 = (d) => ethers.hexlify(new Uint8Array([d]));
const E = (n) => ethers.parseEther(String(n));

// The launch bitmap; the admin creates, approves and votes an hourly stream's game.
async function setup(bobAmount, cadenceMinutes = 60) {
  const fix = await deploySplitFixture();
  const { token, hub, rewards, registry, games, voting, owner, signers } = fix;
  const [alice, bob, provider, carol] = signers.slice(1, 5);
  await (await rewards.connect(owner).setCapabilities(1 << 5)).wait();
  await (await token.connect(owner).transfer(alice.address, E(60))).wait();
  await (await token.connect(owner).transfer(bob.address, bobAmount)).wait();
  await (await token.connect(owner).transfer(carol.address, E(30))).wait();

  const rc = await (await hub.connect(owner)["createSimpleDataStream(string,address,uint24)"](
    "HOURLY-PRICE", provider.address, cadenceMinutes)).wait();
  const sid = rc.logs.map((l) => { try { return registry.interface.parseLog(l); } catch { return null; } })
    .find((p) => p && p.name === "DataStreamCreated").args.streamId;
  const gid = await games.binaryGameByStream(sid);
  expect(gid).to.not.equal(1n);
  await (await voting.connect(owner).setGameApproved(gid, true)).wait();
  await (await hub.connect(owner).vote(gid, E(10))).wait();

  const base = (Math.floor((await time.latest()) / DAY) + 1) * DAY;
  const R = BigInt(base / DAY);
  const write = async (hourIdx, v) => {
    await time.increaseTo(base + hourIdx * HOUR + 10);
    await (await registry.connect(provider).setValue(sid, v)).wait();
  };
  return { ...fix, alice, bob, carol, provider, sid, gid, base, R, write };
}

const predict = async (engine, user, gid, dir) =>
  (await engine.connect(user).predictMultipleWithPayloads([{ gameId: gid, payload: pack1(dir) }])).wait();

// SATORI a receipt credited to `user` (RewardSplit: predictor + delegator share),
// and the rounds it scored.
function creditsIn(rc, engine, rewards, user) {
  let credit = 0n;
  const scored = [];
  for (const log of rc.logs) {
    const a = log.address.toLowerCase();
    try {
      if (a === rewards.target.toLowerCase()) {
        const p = rewards.interface.parseLog(log);
        if (p && p.name === "RewardSplit" && p.args.predictor === user.address) {
          credit += p.args.predictorAmount + p.args.delegatorAmount;
        }
      } else if (a === engine.target.toLowerCase()) {
        const p = engine.interface.parseLog(log);
        if (p && p.name === "PredictionScored" && p.args.user === user.address) {
          scored.push({ round: p.args.round, correct: p.args.correct });
        }
        if (p && p.name === "PredictionDisplaced" && p.args.user === user.address) scored.push({ displaced: p.args.round });
      }
    } catch {}
  }
  return { credit, scored };
}

const settle = async (engine, rewards, user, gid) =>
  creditsIn(await (await engine.settlePrediction(user.address, gid)).wait(), engine, rewards, user);

async function slice(rewards, voting, gid, R) {
  const ev = await rewards.queryFilter(rewards.filters.RoundBudgetFrozen(R), 0, "latest");
  expect(ev.length).to.be.gt(0);
  const budget = ev[0].args.budget;
  return (budget * (await voting.getGameVotesAtRound(gid, R))) / (await voting.roundDenominator(R));
}

const grossUp = (x, bps) => (x * 10000n + (10000n - bps) - 1n) / (10000n - bps);

describe("Binary game slice: a game-round pays its whole slice to its right predictions", function () {
  this.timeout(300000);

  const weights = async (lens, gid, R, list) =>
    Promise.all(list.map(([user, dir]) => lens.userWeightByDirection(user.address, gid, R, dir)));

  it("one side right: its predictions share the whole slice, the wrong side's weight is not in the divisor", async function () {
    const { engine, rewards, voting, lens, alice, bob, carol, gid, R, write } = await setup(E(20));
    await write(1, 1000n);
    await predict(engine, alice, gid, UP);
    await predict(engine, bob, gid, DOWN);
    await predict(engine, carol, gid, UP);
    for (let k = 2; k <= 26; k++) await write(k, 1050n);

    const a = await settle(engine, rewards, alice, gid);
    const b = await settle(engine, rewards, bob, gid);
    const c = await settle(engine, rewards, carol, gid);
    expect(a.scored).to.deep.equal([{ round: R, correct: true }]);
    expect(b.scored).to.deep.equal([{ round: R, correct: false }]);
    const P = await slice(rewards, voting, gid, R);
    const [wa, wc] = await weights(lens, gid, R, [[alice, UP], [carol, UP]]);
    expect(wa).to.equal(2n * wc);
    expect(a.credit).to.equal((P * wa) / (wa + wc));
    expect(c.credit).to.equal((P * wc) / (wa + wc));
    expect(b.credit).to.equal(0n);
    expect(a.credit + c.credit).to.be.closeTo(P, 2n);
  });

  it("UP at 01:00 and DOWN at 13:00 both right: together they are paid the whole slice, by weight, a wrong one nothing", async function () {
    const { token, hub, engine, rewards, voting, lens, alice, bob, carol, gid, R, write } = await setup(E(20));
    await write(1, 1000n);
    await predict(engine, alice, gid, UP);
    for (let k = 2; k <= 12; k++) await write(k, 1000n);
    await write(13, 1100n);
    await predict(engine, bob, gid, DOWN);
    await predict(engine, carol, gid, UP);   // wrong: 1100 at 13:00, 1050 a day on
    for (let k = 14; k <= 38; k++) await write(k, 1050n);

    const issuedBefore = (await hub.emission()).issued;
    const a = await settle(engine, rewards, alice, gid);
    const b = await settle(engine, rewards, bob, gid);
    const c = await settle(engine, rewards, carol, gid);
    const issued = (await hub.emission()).issued - issuedBefore;
    expect(a.scored).to.deep.equal([{ round: R, correct: true }]);
    expect(b.scored).to.deep.equal([{ round: R, correct: true }]);
    expect(c.scored).to.deep.equal([{ round: R, correct: false }]);

    const P = await slice(rewards, voting, gid, R);
    const [wa, wb] = await weights(lens, gid, R, [[alice, UP], [bob, DOWN]]);
    expect(wa).to.equal(3n * wb);
    expect(a.credit).to.equal((P * wa) / (wa + wb));
    expect(b.credit).to.equal((P * wb) / (wa + wb));
    expect(c.credit).to.equal(0n);
    expect(a.credit + b.credit).to.be.closeTo(P, 2n);
    expect(a.credit + b.credit).to.be.lte(P);
    const bps = await token.devFeeBps();
    expect(issued).to.equal(grossUp(a.credit, bps) + grossUp(b.credit, bps));
  });

  it("a win scored before its round is decided is held: streak counted, nothing credited, paid in full once decided", async function () {
    const { engine, rewards, voting, lens, alice, bob, gid, R, write } = await setup(E(20));
    await write(1, 1000n);
    await predict(engine, alice, gid, UP);
    for (let k = 2; k <= 12; k++) await write(k, 1000n);
    await write(13, 1100n);
    await predict(engine, bob, gid, DOWN);
    for (let k = 14; k <= 26; k++) await write(k, 1050n);   // alice's value is in, bob's hour is not decided

    const held = await settle(engine, rewards, alice, gid);
    expect(held.scored).to.deep.equal([{ round: R, correct: true }]);
    expect(held.credit).to.equal(0n);
    expect(await engine.streaks(alice.address, gid)).to.equal(1n);
    expect(await rewards.unclaimedRewards(alice.address)).to.equal(0n);
    expect((await settle(engine, rewards, alice, gid)).credit).to.equal(0n);   // still not decided

    for (let k = 27; k <= 38; k++) await write(k, 1050n);
    const paid = await settle(engine, rewards, alice, gid);
    expect(paid.scored).to.deep.equal([]);   // scored once
    const P = await slice(rewards, voting, gid, R);
    const [wa, wb] = await weights(lens, gid, R, [[alice, UP], [bob, DOWN]]);
    expect(paid.credit).to.equal((P * wa) / (wa + wb));
    expect((await settle(engine, rewards, alice, gid)).credit).to.equal(0n);   // paid once
    expect((await settle(engine, rewards, bob, gid)).credit).to.equal((P * wb) / (wa + wb));
  });

  it("a wallet predicting every day keeps its two slots: each held win is paid in full at a later prediction", async function () {
    const { engine, rewards, voting, lens, alice, bob, gid, R, write } = await setup(E(20));
    // Prices rise day over day at hour 1 (alice, UP, right); bob, DOWN at 23:00 of day 0, is wrong.
    const v = (idx) => BigInt(1000 + 10 * Math.floor(idx / 24) + (idx % 24 === 23 ? 500 : 0));
    const receipts = [];
    for (let idx = 1; idx <= 98; idx++) {
      await write(idx, v(idx));
      if (idx % 24 === 1) receipts.push(creditsIn(await predict(engine, alice, gid, UP), engine, rewards, alice));
      if (idx === 23) await predict(engine, bob, gid, DOWN);
    }
    const P0 = await slice(rewards, voting, gid, R);
    const P1 = await slice(rewards, voting, gid, R + 1n);
    // day 1's prediction scores day 0's (right) and holds it: 23:00 of day 0 is decided at 47
    expect(receipts[1]).to.deep.equal({ credit: 0n, scored: [{ round: R, correct: true }] });
    // day 2's pays day 0's whole slice (bob was wrong) and scores day 1's, alone in its round: paid at once
    expect(receipts[2].scored).to.deep.equal([{ round: R + 1n, correct: true }]);
    expect(receipts[2].credit).to.equal(P0 + P1);
    expect(receipts[3].scored).to.deep.equal([{ round: R + 2n, correct: true }]);
    expect(receipts[4].scored).to.deep.equal([{ round: R + 3n, correct: true }]);
    expect(await engine.streaks(alice.address, gid)).to.equal(4n);
  });

  // The owner, 2026-11-29, on one more record per wallet and game for a held win ("Yes add it"):
  // a wallet that predicts every day before the day's value needs its slot back before its
  // round is decided. The win moves to the wallet's third record, for its payment only, and is
  // paid in full once the round is decided: never on the right weight so far.
  it("on a daily stream a held win whose slot is needed before its round is decided is kept, and paid its full share once it is", async function () {
    const { engine, rewards, voting, lens, alice, bob, carol, gid, R, base, write } = await setup(E(20), 1440);
    // One value a day, at 12:00. A prediction is scored on the first two values after it.
    const R1 = R + 1n;
    await write(12, 1000n);
    await time.increaseTo(base + 25 * HOUR);
    await predict(engine, alice, gid, UP);          // day 1, 01:00: the values of day 1 and day 2
    await predict(engine, carol, gid, DOWN);        // the same two values: wrong
    await write(36, 1010n);
    await predict(engine, bob, gid, UP);            // day 1, 12:00: the values of day 2 and day 3
    await time.increaseTo(base + 49 * HOUR);
    await predict(engine, alice, gid, UP);          // day 2, 01:00: day 1's cannot be scored yet
    await write(60, 1020n);
    await time.increaseTo(base + 73 * HOUR);
    const [wa, wb, wc] = await weights(lens, gid, R1, [[alice, UP], [bob, UP], [carol, DOWN]]);   // read while the slots still hold them
    const third = creditsIn(await predict(engine, alice, gid, UP), engine, rewards, alice);   // day 3, 01:00: needs day 1's slot
    expect(wa).to.equal(3n * wb);
    expect(wc).to.be.gt(0n);
    expect(third.scored).to.deep.equal([{ round: R1, correct: true }]);   // scored, not displaced
    expect(third.credit).to.equal(0n);                                    // kept, not paid on the weight so far

    await write(84, 1030n);                         // day 3's value: bob is right too, the round is decided
    const a = await settle(engine, rewards, alice, gid);   // pays day 1's kept win; scores and pays day 2's, alone in its round
    const b = await settle(engine, rewards, bob, gid);
    const P = await slice(rewards, voting, gid, R1);
    const P2 = await slice(rewards, voting, gid, R1 + 1n);
    expect(a.scored).to.deep.equal([{ round: R1 + 1n, correct: true }]);
    expect(b.scored).to.deep.equal([{ round: R1, correct: true }]);
    expect(a.credit).to.be.closeTo((P * wa) / (wa + wb) + P2, 4n);
    expect(b.credit).to.be.closeTo((P * wb) / (wa + wb), 2n);
    expect(a.credit + b.credit).to.be.lte(P + P2);
    expect((await settle(engine, rewards, alice, gid)).credit).to.equal(0n);   // paid once
  });

  it("a kept win is paid the whole slice when the hour that was undecided turns out wrong", async function () {
    const { engine, rewards, voting, lens, alice, bob, gid, R, base, write } = await setup(E(20), 1440);
    const R1 = R + 1n;
    await write(12, 1000n);
    await time.increaseTo(base + 25 * HOUR);
    await predict(engine, alice, gid, UP);          // day 1, 01:00: the values of day 1 and day 2
    await write(36, 1010n);
    await predict(engine, bob, gid, UP);            // day 1, 12:00: the values of day 2 and day 3
    await time.increaseTo(base + 49 * HOUR);
    await predict(engine, alice, gid, UP);          // day 2, 01:00
    await write(60, 1020n);
    await time.increaseTo(base + 73 * HOUR);
    const [wa, wb] = await weights(lens, gid, R1, [[alice, UP], [bob, UP]]);
    const third = creditsIn(await predict(engine, alice, gid, UP), engine, rewards, alice);   // day 3, 01:00
    expect(third.scored).to.deep.equal([{ round: R1, correct: true }]);
    expect(third.credit).to.equal(0n);

    await write(84, 1015n);                         // day 3's value fell: bob is wrong, alice alone was right
    const a = await settle(engine, rewards, alice, gid);
    const b = await settle(engine, rewards, bob, gid);
    const P = await slice(rewards, voting, gid, R1);
    expect(b.scored).to.deep.equal([{ round: R1, correct: false }]);
    expect(b.credit).to.equal(0n);
    expect(a.credit).to.be.closeTo(P, 2n);                         // the whole slice
    expect(a.credit).to.be.lte(P);
    expect(a.credit).to.be.gt((P * wa) / (wa + wb) + 2n);          // what a payment on the weight so far gave
    expect((await settle(engine, rewards, alice, gid)).credit).to.equal(0n);   // paid once
  });

  it("a kept win is paid at the wallet's next prediction too, and the record is free again for the next one", async function () {
    const { engine, rewards, voting, alice, bob, gid, R, base, write } = await setup(E(20), 1440);
    // alice predicts every day at 01:00, before the day's value at 12:00; bob once, after day 1's.
    await write(12, 1000n);
    const receipts = [];
    for (let day = 1; day <= 6; day++) {
      await time.increaseTo(base + (24 * day + 1) * HOUR);
      receipts.push(creditsIn(await predict(engine, alice, gid, UP), engine, rewards, alice));
      await write(24 * day + 12, BigInt(1000 + 10 * day));
      if (day === 1) await predict(engine, bob, gid, DOWN);   // the values of day 2 and day 3: wrong
    }
    // Day 3's prediction keeps day 1's win (bob's hour waits for day 3's value); day 4's pays it.
    expect(receipts[2].scored).to.deep.equal([{ round: R + 1n, correct: true }]);
    expect(receipts[2].credit).to.equal(0n);
    const P1 = await slice(rewards, voting, gid, R + 1n);
    const P2 = await slice(rewards, voting, gid, R + 2n);
    const P3 = await slice(rewards, voting, gid, R + 3n);
    expect(receipts[3].scored).to.deep.equal([{ round: R + 2n, correct: true }]);
    expect(receipts[3].credit).to.be.closeTo(P1 + P2, 4n);   // day 1's kept win, and day 2's, alone in its round
    expect(receipts[4].credit).to.be.closeTo(P3, 2n);
    expect(await engine.streaks(alice.address, gid)).to.equal(4n);
  });

  // The engine never needs the record while it holds a win: a win is held once its own hour is
  // decided, which decides every hour before it, so the kept win of an earlier round is paid first.
  // EngineKeepsWin puts a later day's prediction there by hand.
  it("a held win that needs the record while it holds another is paid at once on the right weight so far, and neither is dropped", async function () {
    const { engine, rewards, voting, lens, owner, alice, bob, gid, R, base, write } = await setup(E(20), 1440);
    const R1 = R + 1n;
    await write(12, 1000n);
    await time.increaseTo(base + 25 * HOUR);
    await predict(engine, alice, gid, UP);          // day 1, 01:00: the values of day 1 and day 3
    await write(36, 1010n);
    await predict(engine, bob, gid, DOWN);          // day 1, 12:00: the values of day 3 and day 4, wrong
    await time.increaseTo(base + 49 * HOUR);
    await predict(engine, alice, gid, UP);          // day 2, 01:00: the values of day 3 and day 4
    const impl = await (await ethers.getContractFactory("EngineKeepsWin")).deploy();
    await (await engine.connect(owner).upgradeTo(await impl.getAddress())).wait();
    await (await (await ethers.getContractAt("EngineKeepsWin", engine.target)).keep(alice.address, gid, 1)).wait();   // day 2's
    await time.increaseTo(base + 73 * HOUR);        // no value on day 2
    await predict(engine, alice, gid, UP);          // day 3, 01:00: takes the slot emptied by hand
    await write(84, 1020n);
    await time.increaseTo(base + 97 * HOUR);
    const [wa, wb] = await weights(lens, gid, R1, [[alice, UP], [bob, DOWN]]);
    // day 4, 01:00: day 1's is right and held (bob's hour waits for day 4's value), day 2's and day 3's wait too
    const fourth = creditsIn(await predict(engine, alice, gid, UP), engine, rewards, alice);
    const P1 = await slice(rewards, voting, gid, R1);
    expect(fourth.scored).to.deep.equal([{ round: R1, correct: true }]);
    expect(fourth.credit).to.equal((P1 * wa) / (wa + wb));   // bob's hour counted whole

    await write(108, 1030n);
    const a = await settle(engine, rewards, alice, gid);     // the win put there by hand, and day 3's: each alone in its round
    const b = await settle(engine, rewards, bob, gid);
    const P2 = await slice(rewards, voting, gid, R1 + 1n);
    const P3 = await slice(rewards, voting, gid, R1 + 2n);
    expect(a.scored).to.deep.equal([{ round: R1 + 2n, correct: true }]);
    expect(a.credit).to.be.closeTo(P2 + P3, 4n);
    expect(b.scored).to.deep.equal([{ round: R1, correct: false }]);
    expect((await settle(engine, rewards, alice, gid)).credit).to.equal(0n);   // each paid once
  });

  it("a round predicted before the hours were kept (the upgrade's) pays as it did, on both sides' weight", async function () {
    const { engine, rewards, voting, lens, owner, alice, bob, carol, gid, R, base, write } = await setup(E(20));
    await write(1, 1000n);
    await predict(engine, alice, gid, UP);
    for (let k = 2; k <= 12; k++) await write(k, 1000n);
    await write(13, 1100n);
    await predict(engine, bob, gid, DOWN);
    await predict(engine, carol, gid, UP);   // wrong
    // Alice's hour as the engine before would have left it: not kept.
    const impl = await (await ethers.getContractFactory("EngineForgetsHours")).deploy();
    await (await engine.connect(owner).upgradeTo(await impl.getAddress())).wait();
    const forgetful = await ethers.getContractAt("EngineForgetsHours", engine.target);
    await (await forgetful.forgetHour(gid, BigInt(base / HOUR) + 1n)).wait();
    for (let k = 14; k <= 38; k++) await write(k, 1050n);

    const a = await settle(engine, rewards, alice, gid);
    const b = await settle(engine, rewards, bob, gid);
    expect(a.scored).to.deep.equal([{ round: R, correct: true }]);
    expect(b.scored).to.deep.equal([{ round: R, correct: true }]);
    const P = await slice(rewards, voting, gid, R);
    const [wa, wb, wc] = await weights(lens, gid, R, [[alice, UP], [bob, DOWN], [carol, UP]]);
    expect(a.credit).to.equal((P * wa) / (wa + wb + wc));
    expect(b.credit).to.equal((P * wb) / (wa + wb + wc));
  });

  it("two such rounds right after launch: the credits are the slices and every claim succeeds", async function () {
    const { token, hub, engine, rewards, voting, alice, bob, gid, R, write } = await setup(E(60));
    // Hour-1 prices rise day over day (UP right); hour-13 prices fall (DOWN right).
    const v = (idx) => {
      const d = Math.floor(idx / 24), k = idx % 24;
      if (k === 0) return BigInt(2000 - 10 * (d - 1));
      return BigInt(k < 13 ? 1000 + 10 * d : 2000 - 10 * d);
    };
    let creditA = 0n, creditB = 0n;
    for (let idx = 1; idx <= 62; idx++) {
      await write(idx, v(idx));
      const d = Math.floor(idx / 24), k = idx % 24;
      if (d <= 1 && k === 1) creditA += creditsIn(await predict(engine, alice, gid, UP), engine, rewards, alice).credit;
      if (d <= 1 && k === 13) creditB += creditsIn(await predict(engine, bob, gid, DOWN), engine, rewards, bob).credit;
    }
    creditA += (await settle(engine, rewards, alice, gid)).credit;
    creditB += (await settle(engine, rewards, bob, gid)).credit;
    expect(await token.getCurrentRound()).to.equal(R + 2n);

    const sumP = (await slice(rewards, voting, gid, R)) + (await slice(rewards, voting, gid, R + 1n));
    expect(creditA + creditB).to.be.lte(sumP);
    expect(creditA + creditB).to.be.closeTo(sumP, 4n);

    const ua = await rewards.unclaimedRewards(alice.address);
    const ub = await rewards.unclaimedRewards(bob.address);
    await expect(hub.connect(alice).claim()).to.not.be.reverted;
    await expect(hub.connect(bob).claim()).to.not.be.reverted;
    expect(await token.balanceOf(alice.address)).to.be.gte(E(60) + ua);
    expect(await token.balanceOf(bob.address)).to.be.gte(E(60) + ub);
  });
});
