// admin-lifecycle-break.adv.test.js
//
// ADVERSARIAL break-testing of the FULL PRIVILEGED SURFACE + dangerous
// ORDERINGS / emergency lifecycle paths.
//
// Round 1 (dial-merkle-break.adv.test.js) already exercised the per-lane cap
// ARITHMETIC (walls, floor, piecewise accrual, basic wiring gates, one
// publisher rotation). This file attacks a DIFFERENT
// axis: it drives every privileged entry point as a hostile caller and, more
// importantly, sequences them in the WORST plausible orders an admin (or a
// compromised admin key) could try — asking, at each step, whether a
// privileged action can retroactively rewrite a frozen round, over-mint,
// resurrect a drained lane, strand funds, or break a global invariant.
//
// NOTE (audit F3): the hub's setChild(uint8,address) wholesale child-repoint
// lever and the StopgapRewards contract were REMOVED — children are now fixed
// only via each child proxy's storage-preserving upgradeTo. Tests whose subject
// was that repoint lever (emergency rewards swap, the stopgap hatch, the
// setChild gate) are gone. Where a test used setChild(1, mock) purely to inject
// an over-mint / reserve-rate move, it now impersonates the REAL rewards proxy
// and calls the hub directly AS the authorized rewards child (see asRewards).
//
// Privileged surface under test:
//   Satori.setSatoriMerkle        (deployer, write-once)
//   Satori.rewardMint gate        (only satoriRewards / satoriMerkle)
//   SatoriToken.airdropMint gate  (only the SatoriAirdrop contract)
//   Satori.setMerkleReserveBps    (only satoriRewards)
//   SatoriRewards.setAdmin        (admin rotation)
//   SatoriRewards.setOffchainShareBps       (merkle-reserve share)
//   SatoriAirdrop.loadAirdropBatch / finalizeAirdropLoading (loader; ordering vs claims)
//   SatoriMerkle.setMerkleRoot / setRootPublisher (publisher; rotation)
//   *.setSatoriCore / setSatoriRewards / setSatoriBounties (deployer wiring)
//
// GLOBAL INVARIANTS asserted throughout:
//   INV-CAP    totalRewardsMinted <= 1440 * roundsElapsed  (all lanes summed)
//   INV-SPLIT  totalRewardsMinted == devFeeMinted + onChainMinted + merkleMinted
//              (the senior dev lane on the immutable token is the third lane)
//   INV-LANE   onChainMinted <= onChainRewardCeiling  &&
//              merkleMinted  <= merkleReserveCeiling
//   INV-AIR    airdrop lane is walled off from the reward cap
//
// Every attack below is proven to FAIL (or to behave exactly as designed).
// The suite is fully green; no bug is encoded as it.skip.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixtureOpts } = require("../fixtures");
const { deployMerkleProxied } = require("../next/splitFixture");

const E = (n) => ethers.parseEther(String(n));
const ROUND_BUDGET = E(1440); // ROUND_REWARD_BUDGET — the token's outer envelope
// The residual general lane: the hub's per-round emission net of the fee's flat
// 15%. The merkle reserve takes a share of it below 10000 bps. READ FROM THE
// HUB, because the emission is the hub's decaying schedule now.
let RESERVE_MAX;
async function loadReserveMax(satori) {
  RESERVE_MAX = (await satori.emissionRateNow()) - (await satori.devRateNow());
}
// The rate steps every round's worth issued, and a share change's own banking
// may take a step: the rounds after a change run at residualNext as of then.
async function loadReserveNext(satori) {
  RESERVE_MAX = await satori.residualNext();
}
// The reserve a share banks per round at RESERVE_MAX (call loadReserveMax first).
const per = (bps) => (RESERVE_MAX * BigInt(bps)) / 10000n;

async function advanceRounds(n) {
  const t = await time.latest();
  await time.increaseTo(Math.floor(t / 86400) * 86400 + 86400 * n + 1);
}

// OZ StandardMerkleTree single-leaf (double-hashed abi.encode(addr,amount)).
function leafOf(addr, amount) {
  const inner = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [addr, amount])
  );
  return ethers.keccak256(inner);
}

// The restructured stack (immutable SatoriToken + UUPS SatoriEngine + SatoriHub
// + children) behind the monolith-shaped `satori` shim, PLUS a hand-wired
// SatoriMerkle so we can drive the dial + merkle reserve lane directly. The
// shared fixture builds the child/adapter stack; we layer the merkle on top.
// `admin` is the token governor (== the fixture deployer == owner) which now
// gates setSatoriMerkle; `publisher` owns the merkle root.
// `coreAddr` is the HUB — the core address children authorize and the merkle
// calls into. Optionally initializes the default stream FIRST so the auto fee
// schedule can be ticked through the real flushDefaultStream path.
async function deployStack(admin, publisher, { feeBps = 0, withDefaultStream = false } = {}) {
  const fix = await deploySatoriFixtureOpts(feeBps);
  const { satori, rewards, voting, registry, games, bounties } = fix;
  const coreAddr = await satori.getAddress(); // the HUB

  const merkle = await deployMerkleProxied(publisher.address, fix.token.target);
  await satori.connect(admin).setSatoriMerkle(await merkle.getAddress());
  await merkle.setSatoriCore(coreAddr);

  if (withDefaultStream) {
    // MUST be the first stream so it lands at DEFAULT_STREAM_ID == 1.
    await satori.connect(admin).initializeDefaultStream();
  }
  return { satori, rewards, merkle, voting, registry, games, bounties, coreAddr,
           airdrop: fix.airdrop, token: fix.token };
}

// Impersonate the REAL rewards proxy so we can force arbitrary on-chain-lane
// mints / reserve-rate moves AS the authorized rewards child (simulating a
// mis-behaving or hostile rewards path — the correct rewards would never
// over-issue). The real rewards stays wired; we just inject calls as it.
//   satori.connect(rw).rewardMint(to, amt)        forces an on-chain mint
//   satori.connect(rw).setMerkleReserveBps(bps)   forces a reserve-share move
async function asRewards(rewards) {
  const rewardsAddr = await rewards.getAddress();
  await impersonateAccount(rewardsAddr);
  await setBalance(rewardsAddr, E(10));
  return ethers.getSigner(rewardsAddr);
}

// The four global invariants, checked against live state.
async function assertGlobalInvariants(satori) {
  const dr = await satori.deploymentRound();
  const cap = ROUND_BUDGET * ((await satori.getCurrentRound()) - dr + 1n);
  const total = await satori.totalRewardsMinted();
  const devMinted = await satori.devFeeMinted();
  const onMinted = await satori.onChainMinted();
  const mkMinted = await satori.merkleMinted();
  expect(total).to.be.lte(cap, "INV-CAP");
  // Three-lane identity: the senior dev fee accrues on the immutable token, so
  // the split is dev + on-chain + merkle (was on-chain + merkle pre-dev-fee).
  expect(total).to.equal(devMinted + onMinted + mkMinted, "INV-SPLIT");
  expect(onMinted).to.be.lte(await satori.onChainRewardCeiling(), "INV-LANE on-chain");
  expect(mkMinted).to.be.lte(await satori.merkleReserveCeiling(), "INV-LANE merkle");
}

describe("[adv] ADMIN / AUTH / LIFECYCLE / EMERGENCY — full privileged surface", function () {
  this.timeout(600000);

  let owner, alice, bob, publisher, stranger, newAdmin, sink;

  beforeEach(async function () {
    [owner, alice, bob, publisher, stranger, newAdmin, sink] = await ethers.getSigners();
  });

  // ================================================================
  // WRONG-CALLER: every privileged function rejects a hostile caller.
  // ================================================================
  describe("wrong-caller rejection across the whole surface", function () {
    it("core mint/rate/airdrop gates reject an EOA and an unwired contract", async function () {
      const { satori, coreAddr, token } = await deployStack(owner, publisher);
      // rewardMint: only satoriRewards / satoriMerkle.
      await expect(satori.connect(stranger).rewardMint(stranger.address, 1n))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
      // airdropMint (on the token): only the SatoriAirdrop contract.
      await expect(token.connect(stranger).airdropMint(stranger.address, 1n))
        .to.be.revertedWithCustomError(token, "Unauthorized");
      await expect(token.connect(owner).airdropMint(owner.address, 1n))
        .to.be.revertedWithCustomError(token, "Unauthorized");
      // setMerkleReserveBps: only satoriRewards.
      await expect(satori.connect(stranger).setMerkleReserveBps(1))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
      await expect(satori.connect(owner).setMerkleReserveBps(1))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
      // An unwired contract calling rewardMint is NOT recognized as a minter.
      const rogue = await (await ethers.getContractFactory("MockRewardsMinter")).deploy();
      await expect(rogue.mint(coreAddr, stranger.address, 1n))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
    });

    it("official-adapter registration rejects a non-admin", async function () {
      const { satori } = await deployStack(owner, publisher);
      await expect(satori.connect(stranger).registerAdapter(stranger.address, "x"))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
      await expect(satori.connect(stranger).registerGameAdapter(stranger.address, "x"))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
    });

    it("rewards admin surface (setAdmin / setOffchainShareBps) and the airdrop loader reject a stranger", async function () {
      const { rewards, airdrop } = await deployStack(owner, publisher);
      await expect(rewards.connect(stranger).setAdmin(stranger.address))
        .to.be.revertedWithCustomError(rewards, "Unauthorized");
      await expect(airdrop.connect(stranger).loadAirdropBatch([stranger.address], [E(1)]))
        .to.be.revertedWithCustomError(airdrop, "Unauthorized");
      await expect(rewards.connect(stranger).setOffchainShareBps(1))
        .to.be.revertedWithCustomError(rewards, "Unauthorized");
    });

    it("merkle publisher surface (setMerkleRoot / setRootPublisher) rejects non-publisher", async function () {
      const { merkle } = await deployStack(owner, publisher);
      await expect(merkle.connect(stranger).setMerkleRoot(ethers.ZeroHash))
        .to.be.revertedWithCustomError(merkle, "Unauthorized");
      await expect(merkle.connect(stranger).setRootPublisher(stranger.address))
        .to.be.revertedWithCustomError(merkle, "Unauthorized");
      // The core ADMIN is NOT the publisher — admin cannot publish.
      await expect(merkle.connect(owner).setMerkleRoot(ethers.ZeroHash))
        .to.be.revertedWithCustomError(merkle, "Unauthorized");
    });

    // platform fee moved to immutable token (see test/next/DevFee.test.js):
    // rewards.applyFeeSchedule() no longer exists (the auto fee schedule is gone),
    // so the wrong-caller assertion on it is dropped.
  });

  // ================================================================
  // DANGEROUS ORDERING #1 — dial + accrue reserve BEFORE satoriMerkle is
  // even wired, then late-wire and try to over-claim.
  // ================================================================
  describe("ordering: accrue reserve while Merkle is un-wired, then late-wire", function () {
    it("reserve accrued pre-wiring is claimable AFTER late-wiring, never past the global cap", async function () {
      // Fully wired stack EXCEPT satoriMerkle (the fixture never wires merkle).
      const { satori, rewards } = await deploySatoriFixtureOpts(0);
      const coreAddr = await satori.getAddress();

      // Dial the reserve and let it accrue while Merkle does not exist yet.
      await loadReserveMax(satori);
      await rewards.connect(owner).setOffchainShareBps(5000);
      await loadReserveNext(satori);
      // The share is effective from the NEXT round (genesis round D uses 0), so
      // 4 rounds elapse to accrue 4 rounds (current included).
      await advanceRounds(4);
      expect(await satori.merkleReserveCeiling()).to.equal(4n * per(5000));

      // Late-wire the Merkle contract (deployer-only, still available: write-once slot empty).
      const merkle = await deployMerkleProxied(publisher.address, await satori.satoriToken());
      await satori.connect(owner).setSatoriMerkle(await merkle.getAddress());
      await merkle.setSatoriCore(coreAddr);

      // The pre-accrued reserve is legitimately claimable, bounded by the cap.
      const reserve = await satori.merkleReserveCeiling();
      await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, reserve));
      await merkle.connect(alice).claimMerkle(reserve, []);
      expect(await satori.merkleMinted()).to.equal(reserve);
      await assertGlobalInvariants(satori);

      // One wei beyond the accrued reserve is refused, cursor uncorrupted.
      await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, reserve + 1n));
      await expect(merkle.connect(alice).claimMerkle(reserve + 1n, []))
        .to.be.revertedWithCustomError(satori, "BudgetExceeded");
    });

    it("un-wired Merkle cannot mint at all — rewardMint sees satoriMerkle==0", async function () {
      // Same partial stack, but deploy a merkle and DON'T wire it into the core.
      const { satori, rewards } = await deploySatoriFixtureOpts(0);
      const coreAddr = await satori.getAddress();
      await rewards.connect(owner).setOffchainShareBps(3000);
      await advanceRounds(2);

      const merkle = await deployMerkleProxied(publisher.address, await satori.satoriToken());
      await merkle.setSatoriCore(coreAddr); // merkle knows the core...
      // ...but the core does NOT know the merkle (setSatoriMerkle never called).
      await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, E(100)));
      await expect(merkle.connect(alice).claimMerkle(E(100), []))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
    });
  });

  // ================================================================
  // DANGEROUS ORDERING #3 — dial the reserve UP AFTER the on-chain lane has
  // already consumed early headroom. Can the shrinking on-chain ceiling drop
  // below onChainMinted, or can the combined lanes breach the cap?
  // ================================================================
  describe("ordering: dial reserve UP after the on-chain lane already minted", function () {
    it("shrinking the on-chain ceiling never drops it below already-minted (per-round +1 slack)", async function () {
      const { satori, rewards } = await deployStack(owner, publisher);
      await loadReserveMax(satori);
      const rw = await asRewards(rewards);
      // Drain the on-chain lane to the cap every round for 5 rounds, reserve 0.
      for (let i = 0; i < 5; i++) {
        await advanceRounds(1);
        const room = (await satori.onChainRewardCeiling()) - (await satori.onChainMinted());
        if (room > 0n) await satori.connect(rw).rewardMint(stranger.address, room);
      }
      const onMinted = await satori.onChainMinted();

      // Now dial the reserve to the MAX legal share and let it balloon 100 rounds.
      await satori.connect(rw).setMerkleReserveBps(9999);
      await advanceRounds(100);

      // The on-chain ceiling shrank by the reserve, but the general cap grew by
      // the emission's 85% each round while the reserve grew at most
      // 99.99% of it: onChainMinted stays <= ceiling.
      expect(onMinted).to.be.lte(await satori.onChainRewardCeiling());
      await assertGlobalInvariants(satori);
    });

    it("combined lanes can NEVER exceed the global cap even racing the dial post-drain", async function () {
      const { satori, rewards, merkle } = await deployStack(owner, publisher);
      await loadReserveMax(satori);
      const rw = await asRewards(rewards);
      await advanceRounds(1);
      const headroom = (await satori.onChainRewardCeiling()) - (await satori.onChainMinted());
      await satori.connect(rw).rewardMint(stranger.address, headroom); // on-chain at its (dev-net) cap
      await satori.connect(rw).setMerkleReserveBps(9999);
      await advanceRounds(2);

      const reserve = await satori.merkleReserveCeiling();
      const onMinted = await satori.onChainMinted();
      const dr = await satori.deploymentRound();
      const cap = ROUND_BUDGET * ((await satori.getCurrentRound()) - dr + 1n);

      await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, reserve));
      if (onMinted + reserve > cap) {
        await expect(merkle.connect(alice).claimMerkle(reserve, []))
          .to.be.revertedWithCustomError(satori, "BudgetExceeded");
      } else {
        await merkle.connect(alice).claimMerkle(reserve, []);
      }
      await assertGlobalInvariants(satori);
    });
  });

  // ================================================================
  // DANGEROUS ORDERING #4 — dial idempotency within a single round; the
  // dial can be toggled repeatedly with no reserve gain or loss.
  // ================================================================
  describe("ordering: rapid dial toggling within one round is exact", function () {
    it("toggling the dial many times in the same round neither mints nor strands reserve", async function () {
      const { satori, rewards } = await deployStack(owner, publisher);
      await loadReserveMax(satori);
      await rewards.connect(owner).setOffchainShareBps(1000);
      await loadReserveNext(satori);
      await advanceRounds(2); // two rounds pending at next touch
      const at10 = 2n * per(1000);
      // Three toggles in the SAME round: the first banks the two, the rest bank 0.
      await rewards.connect(owner).setOffchainShareBps(3000);
      await rewards.connect(owner).setOffchainShareBps(5000);
      await rewards.connect(owner).setOffchainShareBps(500);
      expect(await satori.merkleReserveCeiling()).to.equal(at10);
      await loadReserveNext(satori);
      // The most recent share (5%) governs the NEXT round only; advance 2 rounds
      // so two rounds accrue at 5% (the current round included).
      await advanceRounds(2);
      expect(await satori.merkleReserveCeiling()).to.equal(at10 + 2n * per(500));
    });
  });

  // ================================================================
  // ADMIN ROTATION — rotating rewards.admin re-points the core's admin gate.
  // ================================================================
  describe("rewards admin rotation (setAdmin)", function () {
    it("after setAdmin, the rewards-admin surface re-homes to the new admin", async function () {
      const { rewards } = await deployStack(owner, publisher);
      await rewards.connect(owner).setAdmin(newAdmin.address);
      // The rewards-side admin surface re-homes to the new admin (it is gated by
      // rewards.admin(), which rotation moves): the OLD admin loses it and the
      // NEW admin gains it.
      await expect(rewards.connect(owner).setCapabilities(0n))
        .to.be.revertedWithCustomError(rewards, "Unauthorized");
      await rewards.connect(newAdmin).setCapabilities(0n);
    });

    it("admin cannot be rotated to the zero address (would brick the gate)", async function () {
      const { rewards } = await deployStack(owner, publisher);
      await expect(rewards.connect(owner).setAdmin(ethers.ZeroAddress))
        .to.be.revertedWithCustomError(rewards, "BadInput");
    });
  });

  // ================================================================
  // WRITE-ONCE / IMMUTABILITY of the Merkle wiring — it can never be
  // repointed or reset.
  // ================================================================
  describe("Merkle wiring is write-once and un-repointable", function () {
    it("setSatoriMerkle reverts AlreadySet on a second wire", async function () {
      const { satori, merkle } = await deployStack(owner, publisher);
      const other = await deployMerkleProxied(publisher.address, await satori.satoriToken());
      await expect(satori.connect(owner).setSatoriMerkle(await other.getAddress()))
        .to.be.revertedWithCustomError(satori, "AlreadySet");
      // The wired merkle is still the original.
      expect(await satori.satoriMerkle()).to.equal(await merkle.getAddress());
    });

    it("setSatoriMerkle is gated on the token GOVERNOR, not the rewards admin", async function () {
      // A fresh, un-wired stack (the fixture never wires merkle): rotate the
      // rewards admin, then confirm the NEW rewards-admin still cannot wire
      // merkle — only the token governor can (setSatoriMerkle is onlyGovernor).
      const { satori, rewards } = await deploySatoriFixtureOpts(0);

      // Rotate the rewards admin to newAdmin.
      await rewards.connect(owner).setAdmin(newAdmin.address);
      const merkle = await deployMerkleProxied(publisher.address, await satori.satoriToken());
      // The rewards admin is NOT the governor — cannot wire merkle.
      await expect(satori.connect(newAdmin).setSatoriMerkle(await merkle.getAddress()))
        .to.be.revertedWithCustomError(satori, "Unauthorized");
      // The governor (owner) still can.
      await satori.connect(owner).setSatoriMerkle(await merkle.getAddress());
      expect(await satori.satoriMerkle()).to.equal(await merkle.getAddress());
    });
  });

  // ================================================================
  // PUBLISHER ROTATION mid-claim — monotonic cursor protects against a
  // rogue/rotated publisher lowering entitlements.
  // ================================================================
  describe("rootPublisher rotation mid-claim", function () {
    it("rotating the publisher mid-stream; a lowered root can never claw back a cursor", async function () {
      const { satori, rewards, merkle } = await deployStack(owner, publisher);
      await rewards.connect(owner).setOffchainShareBps(5000);
      await advanceRounds(3); // well over the 600 claimed below
      await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, E(400)));
      await merkle.connect(alice).claimMerkle(E(400), []); // cursor 400

      // Rotate the publisher to bob (two-step, audit LA-1); the old publisher is
      // powerless afterward.
      await merkle.connect(publisher).setRootPublisher(bob.address);
      await merkle.connect(bob).acceptRootPublisher();
      await expect(merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, E(800))))
        .to.be.revertedWithCustomError(merkle, "Unauthorized");

      // The NEW publisher LOWERS alice's entitlement below her cursor. A claim
      // reverts NothingToClaim (monotonic; no underflow, no clawback).
      await merkle.connect(bob).setMerkleRoot(leafOf(alice.address, E(100)));
      await expect(merkle.connect(alice).claimMerkle(E(100), []))
        .to.be.revertedWithCustomError(merkle, "NothingToClaim");
      expect(await merkle.alreadyMintedTo(alice.address)).to.equal(E(400));

      // A HIGHER root from the new publisher mints only the delta.
      await merkle.connect(bob).setMerkleRoot(leafOf(alice.address, E(600)));
      await merkle.connect(alice).claimMerkle(E(600), []);
      expect(await satori.balanceOf(alice.address)).to.equal(E(600));
      await assertGlobalInvariants(satori);
    });

    it("a rotated publisher still cannot mint past the accrued reserve (lane wall survives rotation)", async function () {
      const { satori, rewards, merkle } = await deployStack(owner, publisher);
      await rewards.connect(owner).setOffchainShareBps(100);
      await advanceRounds(2); // a small reserve, far under the 5000 root below
      await merkle.connect(publisher).setRootPublisher(bob.address);
      await merkle.connect(bob).acceptRootPublisher();
      // The new publisher publishes a huge root, but the core wall holds at the
      // accrued reserve: under partial pay the claim collects EXACTLY that and
      // nothing more — rotation buys the publisher no extra headroom.
      const reserve = await satori.merkleReserveCeiling();
      await merkle.connect(bob).setMerkleRoot(leafOf(alice.address, E(5000)));
      await merkle.connect(alice).claimMerkle(E(5000), []);
      expect(await satori.merkleMinted()).to.equal(reserve);
      expect(await merkle.alreadyMintedTo(alice.address)).to.equal(reserve);
      // Lane exactly full → a re-claim has no headroom and the core refuses it.
      await expect(merkle.connect(alice).claimMerkle(E(5000), []))
        .to.be.revertedWithCustomError(satori, "BudgetExceeded");
      expect(await merkle.alreadyMintedTo(alice.address)).to.equal(reserve);
    });
  });

  // ================================================================
  // FROZEN-ROUND immutability — no privileged action retroactively rewrites
  // an already-touched round's fee schedule or budget dial.
  // ================================================================
  describe("no privileged action retroactively rewrites a frozen state", function () {
    // platform fee moved to immutable token (see test/next/DevFee.test.js): the
    // auto fee schedule (feeSlot stepping 1200->600->300 via applyFeeSchedule /
    // flushDefaultStream) no longer exists in rewards, and feeSlot() went with
    // it. The two step-down-schedule it()s are dropped; the immutable token's
    // dev fee, a constant 15% (`devFeeBps`), is covered by DevFee.test.js.

    it("setOffchainShareBps hits the cap: >= 10000 reverts, and the core mirror agrees", async function () {
      const { satori, rewards } = await deployStack(owner, publisher);
      const rw = await asRewards(rewards);
      // The rewards share refuses the whole residual (and anything past it) so gross >= 1...
      await expect(rewards.connect(owner).setOffchainShareBps(10000))
        .to.be.revertedWithCustomError(rewards, "BadInput");
      await expect(rewards.connect(owner).setOffchainShareBps(ROUND_BUDGET))
        .to.be.revertedWithCustomError(rewards, "BadInput");
      // ...and the core mirror refuses it too, even from the real rewards child.
      await expect(satori.connect(rw).setMerkleReserveBps(10000))
        .to.be.revertedWithCustomError(satori, "BadInput");
      // The deepest legal share is allowed and keeps the on-chain gross >= 1 wei.
      await rewards.connect(owner).setOffchainShareBps(9999);
      await advanceRounds(1);
      expect(await satori.onChainGrossNow()).to.be.gte(1n);
      expect(await satori.onChainRewardCeiling()).to.be.gte(1n);
    });
  });

  // ================================================================
  // AIRDROP LIFECYCLE ORDERING — claims from the load, loading never after
  // finalize; the airdrop lane is walled off from the reward cap.
  // ================================================================
  describe("airdrop loading ordering + lane isolation", function () {
    it("claims from the load, loading continues until finalize, no load or top-up after it; claimed cursors untouched", async function () {
      const { satori, airdrop, token } = await deployStack(owner, publisher);
      await airdrop.connect(owner).loadAirdropBatch([alice.address], [E(100000)]);
      // No wait and no finalize: the whole allocation is claimable at once.
      await airdrop.connect(alice).claimAirdrop();
      expect(await airdrop.airdropClaimed(alice.address)).to.equal(E(100000));

      await airdrop.connect(owner).loadAirdropBatch([stranger.address], [E(1)]);
      await airdrop.connect(owner).finalizeAirdropLoading();

      // After finalize the admin can neither add bob, RETROACTIVELY bump
      // alice, nor re-finalize.
      await expect(airdrop.connect(owner).loadAirdropBatch([bob.address], [E(100000)]))
        .to.be.revertedWithCustomError(airdrop, "AirdropLoadingClosed");
      await expect(airdrop.connect(owner).loadAirdropBatch([alice.address], [E(999999)]))
        .to.be.revertedWithCustomError(airdrop, "AirdropLoadingClosed");
      await expect(airdrop.connect(owner).finalizeAirdropLoading())
        .to.be.revertedWithCustomError(airdrop, "AlreadySet");
      expect(await airdrop.airdropAllocation(alice.address)).to.equal(E(100000));
      expect(await airdrop.airdropAllocation(bob.address)).to.equal(0n);
      expect(await airdrop.airdropClaimed(alice.address)).to.equal(E(100000));
      expect(await satori.balanceOf(alice.address)).to.equal(E(100000));
    });

    it("an airdrop claim NEVER touches the reward cap counters (separate lane)", async function () {
      const { satori, airdrop, token } = await deployStack(owner, publisher);
      await airdrop.connect(owner).loadAirdropBatch([alice.address], [E(500000)]);
      await airdrop.connect(owner).finalizeAirdropLoading();

      const rmintBefore = await satori.totalRewardsMinted();
      const onBefore = await satori.onChainMinted();
      await airdrop.connect(alice).claimAirdrop();
      expect(await satori.balanceOf(alice.address)).to.equal(E(500000));
      // Reward-lane counters are unchanged by the airdrop mint.
      expect(await satori.totalRewardsMinted()).to.equal(rmintBefore);
      expect(await satori.onChainMinted()).to.equal(onBefore);
      await assertGlobalInvariants(satori);
    });

    it("airdropMint respects its OWN cap even when driven directly by the airdrop address", async function () {
      const { airdrop, token } = await deployStack(owner, publisher);
      const TOTAL = await airdrop.AIRDROP_TOTAL_SUPPLY();
      // Impersonate the airdrop contract and attempt to over-mint.
      const { impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
      const airdropAddr = await airdrop.getAddress();
      await impersonateAccount(airdropAddr);
      await setBalance(airdropAddr, E(100));
      const ad = await ethers.getSigner(airdropAddr);
      await expect(token.connect(ad).airdropMint(alice.address, TOTAL + 1n))
        .to.be.revertedWithCustomError(token, "BudgetExceeded");
    });
  });

  // ================================================================
  // FULL-LIFECYCLE STRESS — an adversarial admin runs the WHOLE privileged
  // playbook in an ugly interleaving; every global invariant holds at each step.
  // ================================================================
  describe("adversarial admin runs the whole playbook; invariants hold at every step", function () {
    it("interleave dial moves, on-chain mints, and merkle claims (invariants hold at each step)", async function () {
      const { satori, rewards, merkle } = await deployStack(owner, publisher);

      // 1) dial 100, advance, then drive precise on-chain mints / reserve moves
      // AS the authorized rewards child (impersonation), and claim merkle.
      await rewards.connect(owner).setOffchainShareBps(1000);
      await advanceRounds(2);
      await assertGlobalInvariants(satori);

      // Impersonate the real rewards to inject an over-riding reserve share so the
      // reserve keeps accruing, then advance.
      const rw = await asRewards(rewards);
      await satori.connect(rw).setMerkleReserveBps(1500);
      await advanceRounds(3);
      await assertGlobalInvariants(satori);

      // drive a partial on-chain mint (within the lane).
      let room = (await satori.onChainRewardCeiling()) - (await satori.onChainMinted());
      if (room > E(300)) room = E(300);
      if (room > 0n) await satori.connect(rw).rewardMint(stranger.address, room);
      await assertGlobalInvariants(satori);

      // claim a slice of the merkle reserve.
      const reserve = await satori.merkleReserveCeiling();
      const claim = reserve > E(200) ? E(200) : reserve;
      if (claim > 0n) {
        await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, claim));
        await merkle.connect(alice).claimMerkle(claim, []);
      }
      await assertGlobalInvariants(satori);

      // 2) re-dial down (via impersonation), advance, invariants still hold.
      await satori.connect(rw).setMerkleReserveBps(500);
      await advanceRounds(4);
      await assertGlobalInvariants(satori);

      // 3) drain what is left of the on-chain lane, still bounded by the cap.
      let room2 = (await satori.onChainRewardCeiling()) - (await satori.onChainMinted());
      if (room2 > 0n) await satori.connect(rw).rewardMint(sink.address, room2);
      await assertGlobalInvariants(satori);

      // Any remaining banked merkle reserve is still exactly claimable.
      const remaining = (await satori.merkleReserveCeiling()) - (await satori.merkleMinted());
      if (remaining > 0n) {
        const prev = await merkle.alreadyMintedTo(alice.address);
        await merkle.connect(publisher).setMerkleRoot(leafOf(alice.address, prev + remaining));
        await merkle.connect(alice).claimMerkle(prev + remaining, []);
      }
      await assertGlobalInvariants(satori);
    });
  });
});
