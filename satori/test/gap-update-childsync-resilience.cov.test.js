// Gap: SatoriHub.onTokenTransfer when the rewards sync fails.
//
// The transfer hook NEVER HOLDS A TRANSFER. The token's hook is SatoriController
// (no upgrade path). For a wallet marked participated it passes the transfer to
// the hub, which calls engine.onTransfer, which calls
// satoriRewards.syncPredictionDelegation(from,to,value). Whatever goes wrong
// there, the controller lets the transfer through and emits TransferHookFailed
// (as the hub once emitted ChildSyncFailed). The cost: that move is unrecorded.
// The out-of-gas side is tested in test/next/DelegationSyncGas.test.js and
// test/LockFree.test.js.
//
// BURN VOTING SHRANK THE HOOK. There used to be a second arm here —
// `satoriVoting.syncVoteDelegation(from,to,value)` — because vote weight
// tracked the voter's BALANCE and had to be re-synced on every transfer. Weight
// is now bought by BURNING tokens, so it can never follow a balance and the
// voting arm was removed outright: the hook touches rewards and nothing else.
// The tests that proved "breaking one arm leaves the sibling running" therefore
// have no sibling left to prove it with. What is tested below is that a broken
// rewards child holds no transfer, plus the fact that a catastrophically broken VOTING child
// is not even reachable from a transfer any more.
//
// HOW WE FORCE A SYNC TO REVERT:
// upgrade the target child's OWN proxy (upgradeTo) to RevertingUUPSChild, whose
// sync hooks revert in-body (ChildBroken). This is the realistic failure mode
// now that the wholesale-swap lever (setChild) is gone (audit F3): a child that
// was patched to a buggy implementation.
//
// OBSERVABLE TRANSFER. `recipient` has DELEGATED prediction power to `delegate`,
// so a healthy rewards child bumps predictionDelegateInfo[delegate].power by
// `value` on every inbound transfer — the mutation we watch for.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixture, VOTE, voteFor } = require("./fixtures");

async function getStreamIdFromTx(tx, satori) {
  const r = await tx.wait();
  for (const log of r.logs) {
    try {
      const p = satori.interface.parseLog(log);
      if (p && p.name === "DataStreamCreated") return p.args.streamId;
    } catch (e) {}
  }
  throw new Error("DataStreamCreated event missing");
}


describe("Gap: onTokenTransfer child-sync failure (the transfer goes through)", function () {
  // Build a fixture where `recipient`:
  //   - burned a vote on `stream`'s default binary game (so the game carries
  //     permanent weight the transfer must be shown NOT to touch)
  //   - delegated prediction power to `delegate` (the rewards side-effect on receive)
  // and `payer` is a plain, unlocked holder who can send into `recipient`.
  async function setup() {
    const fix = await loadFixture(deploySatoriFixture);
    const { satori, token, voting, rewards, owner } = fix;
    const [, payer, recipient, delegate, authority] = fix.signers;

    // Fund the players from the bootstrap mint.
    await satori.transfer(payer.address, ethers.parseEther("100"));
    await satori.transfer(recipient.address, ethers.parseEther("100"));
    await satori.transfer(authority.address, ethers.parseEther("100"));

    // A stream (auto-creates its default binary game, gameId == streamId 1:1).
    // The fixture initializes the default stream at id 1, so this one is id 2.
    const tx = await satori.connect(authority).createSimpleDataStream("S", authority.address);
    const stream = await getStreamIdFromTx(tx, satori);
    const game = Number(stream);

    // recipient BURNS for the game. Its weight is permanent from here on — no
    // later balance movement of theirs can raise or lower it.
    await voteFor(satori, recipient, stream);

    // recipient DELEGATES prediction power to `delegate`. This sets
    // predictionDelegateInfo[recipient].delegate = delegate, and marks recipient
    // participated, which arms the token's transfer hook for it. `vote` does not.
    await satori.connect(recipient).delegatePredictionPower(delegate.address);

    // A reverting child IMPLEMENTATION: upgradeTo installs it on a child's proxy
    // so that child's sync hooks revert (ChildBroken). It used to need the live
    // MARKETING_FEE_RECIPIENT to pass the rewards proxy's upgrade pin; that pin
    // is gone now the recipient lives in proxy storage. It takes the governor
    // because upgradeTo asks the new code who may upgrade (G05).
    const governor = owner.address; // the fixture's root governor
    const revVoting = await (await ethers.getContractFactory("RevertingVotingImpl")).deploy(governor);
    await revVoting.waitForDeployment();
    const revRewards = await (await ethers.getContractFactory("RevertingRewardsImpl")).deploy(governor);
    await revRewards.waitForDeployment();
    const revVotingAddr = await revVoting.getAddress();
    const revRewardsAddr = await revRewards.getAddress();

    return { satori, token, voting, rewards, owner, payer, recipient, delegate, authority, stream, game, revVotingAddr, revRewardsAddr, controller: fix.controller };
  }

  it("rewards sync revert: the transfer goes through, and the controller says the hook failed", async function () {
    const { satori, rewards, owner, payer, recipient, revRewardsAddr, controller } = await setup();

    const value = ethers.parseEther("9");
    const payerBefore = await satori.balanceOf(payer.address);
    const recipBefore = await satori.balanceOf(recipient.address);

    // BREAK the rewards child by upgrading ITS proxy to a reverting impl.
    await rewards.connect(owner).upgradeTo(revRewardsAddr);

    // (a) The transfer is not held: no upgrade of a child can stop a holder.
    await expect(satori.connect(payer).transfer(recipient.address, value))
      .to.emit(controller, "TransferHookFailed").withArgs(payer.address, recipient.address, value);

    // (b) The tokens moved.
    expect(await satori.balanceOf(payer.address)).to.equal(payerBefore - value);
    expect(await satori.balanceOf(recipient.address)).to.equal(recipBefore + value);
  });

  it("a catastrophically broken VOTING child is not reachable from a transfer at all", async function () {
    // The voting arm is gone: burn-bought weight cannot follow a balance, so the
    // hook never calls voting. Installing an implementation whose every sync hook
    // reverts therefore changes nothing, and the rewards arm
    // still runs. This is the strongest form of the old "one broken child cannot
    // brick transfers" promise: the child is not consulted in the first place.
    const { satori, voting, rewards, owner, payer, recipient, delegate, game, revVotingAddr } = await setup();

    const value = ethers.parseEther("7");
    const payerBefore = await satori.balanceOf(payer.address);
    const recipBefore = await satori.balanceOf(recipient.address);
    const gameWeightBefore = await voting.gameWeight(game);
    expect(gameWeightBefore).to.equal(VOTE);
    const [, delegatePowerBefore] = await rewards.predictionDelegateInfo(delegate.address);

    // BREAK the voting child by upgrading ITS proxy to a reverting impl.
    await voting.connect(owner).upgradeTo(revVotingAddr);

    const rcpt = await (await satori.connect(payer).transfer(recipient.address, value)).wait();

    // (a) NOTHING failed — the broken child was never called.

    // (b) The transfer LANDED.
    expect(await satori.balanceOf(payer.address)).to.equal(payerBefore - value);
    expect(await satori.balanceOf(recipient.address)).to.equal(recipBefore + value);

    // (c) The rewards sync STILL ran: delegate.power grew by `value`.
    const [, delegatePowerAfter] = await rewards.predictionDelegateInfo(delegate.address);
    expect(delegatePowerAfter - delegatePowerBefore).to.equal(value);
  });

  it("healthy children under multi-actor churn: every transfer lands and the delegate bucket stays exact", async function () {
    // Restores the canary from the deleted child-sync PoC. That file's other
    // five cases were vote-delegation and vote-bounty and died with those
    // features; this one did not. The two tests above prove the try/catch at
    // SatoriHub.onTokenTransfer FIRES when a child is deliberately broken.
    // Nothing otherwise proved it stays SILENT in normal operation — and a
    // swallow that trips unnoticed is precisely how a delegate's power bucket
    // drifts away from the balances backing it, with every transfer still
    // succeeding and no test the wiser.
    const { satori, voting, rewards, payer, recipient, delegate, authority, game } = await setup();
    const signers = await ethers.getSigners();
    const second = signers[5];

    // A SECOND delegator onto the same delegate, so the bucket aggregates two
    // independent balances and a per-actor sign error cannot cancel itself out.
    await satori.transfer(second.address, ethers.parseEther("50"));
    await satori.connect(second).delegatePredictionPower(delegate.address);

    const delegators = [recipient, second];
    const senders = [payer, authority]; // unlocked; delegators are send-locked

    // The invariant: the delegate's bucket is exactly the sum of the balances
    // delegating into it. Anchor it before churning so a wrong premise fails
    // here rather than masquerading as a churn bug.
    const bucketVsBalances = async () => {
      const [, power] = await rewards.predictionDelegateInfo(delegate.address);
      let sum = 0n;
      for (const d of delegators) sum += await satori.balanceOf(d.address);
      return { power, sum };
    };
    const start = await bucketVsBalances();
    expect(start.power).to.equal(start.sum);

    // Deterministic LCG — reproducible across runs, no Math.random.
    let seed = 20260808;
    const next = (n) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };

    const weightBefore = await voting.gameWeight(game);

    for (let i = 0; i < 12; i++) {
      const to = delegators[next(delegators.length)];
      const from = senders[next(senders.length)];
      const amount = ethers.parseEther(String(1 + next(4)));
      if ((await satori.balanceOf(from.address)) < amount) continue;

      const rcpt = await (await satori.connect(from).transfer(to.address, amount)).wait();

      // (a) the swallow stayed silent.

      // (b) the bucket still equals the sum of its delegators' balances.
      const { power, sum } = await bucketVsBalances();
      expect(power, `iteration ${i}`).to.equal(sum);
    }

    // (c) burnt weight is permanent: 12 balance movements never touched it.
    expect(await voting.gameWeight(game)).to.equal(weightBefore);
  });
});
