const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixture } = require("../fixtures");

const ROUND = 86400; // timeUnitSeconds

// Helpers ------------------------------------------------------------------

// Drive rewardMint directly by impersonating address(satoriRewards).
async function asRewards(satori, rewards) {
  const addr = await rewards.getAddress();
  await impersonateAccount(addr);
  await setBalance(addr, ethers.parseEther("10"));
  return await ethers.getSigner(addr);
}

// What the schedule backstop lets Rewards still report: the priced rounds'
// allowance less the general already reported to the on-chain lane.
async function allowanceRoom(hub, token) {
  return (await hub.onChainAllowance())
    - ((await token.generalAccrued()) - (await hub.merkleReserveCumulative()));
}

// One round's on-chain gross from the schedule itself (no dial in this
// fixture): the rate net of the senior dev fee. Recomputed here so the hub's
// own pricing is checked against it, not against itself.
async function scheduleGross(hub, token) {
  const rate = await hub.emissionRateNow();
  return rate - (rate * (await token.devFeeBps())) / 10000n;
}

describe("[adversarial-cov] erc20-token", function () {
  // ---------------------------------------------------------------------
  // rewardMint cap (BudgetExceeded) — HIGH
  // ---------------------------------------------------------------------
  describe("rewardMint cumulative cap (BudgetExceeded)", function () {
    it("reverts BudgetExceeded when reporting past the priced rounds or minting past the report, and both boundaries are exact", async function () {
      const { satori, hub, token, rewards } = await deploySatoriFixture();
      const rewardsSigner = await asRewards(satori, rewards);
      const initial = await satori.INITIAL_MINT();
      const recipient = (await ethers.getSigners())[5].address;

      // Pricing grows the report allowance by one gross per round priced; the
      // first boundary is at noteIssued, the second at the mint. Nothing prices the
      // deploy round at bootstrap any more (the default stream is a Sentiment stream
      // with no seed write), so the first freeze prices it together with this one.
      await time.increase(ROUND);
      const roomBefore = await allowanceRoom(hub, token);
      const pricedBefore = await hub.onChainPricedRound();
      await hub.connect(rewardsSigner).freezeRoundGross(await satori.getCurrentRound());
      const room = await allowanceRoom(hub, token);
      const newlyPriced = (await hub.onChainPricedRound()) - pricedBefore;
      expect(newlyPriced).to.equal(2n); // the deploy round and this one
      expect(room - roomBefore).to.equal(newlyPriced * (await scheduleGross(hub, token)));

      await expect(
        hub.connect(rewardsSigner).noteIssued(room + 1n)
      ).to.be.revertedWithCustomError(hub, "BudgetExceeded");
      await hub.connect(rewardsSigner).noteIssued(room);

      const mintedBefore = await satori.totalRewardsMinted();
      expect(mintedBefore).to.equal(initial); // still the genesis bootstrap

      // reported + 1 must revert (the `>` cap fires)
      await expect(
        satori.connect(rewardsSigner).rewardMint(recipient, room + 1n)
      ).to.be.revertedWithCustomError(satori, "BudgetExceeded");

      // exactly the report must pass (<= cap)
      await satori.connect(rewardsSigner).rewardMint(recipient, room);
      expect(await satori.totalRewardsMinted()).to.equal(initial + room);

      // Now fully saturated again: even 1 wei more reverts, at either step.
      await expect(
        satori.connect(rewardsSigner).rewardMint(recipient, 1n)
      ).to.be.revertedWithCustomError(satori, "BudgetExceeded");
      await expect(
        hub.connect(rewardsSigner).noteIssued(1n)
      ).to.be.revertedWithCustomError(hub, "BudgetExceeded");
    });
  });

  // ---------------------------------------------------------------------
  // rewardMint access gate (Unauthorized) — HIGH
  // ---------------------------------------------------------------------
  describe("rewardMint access control (Unauthorized)", function () {
    it("rejects every caller other than address(satoriRewards) and never changes supply", async function () {
      const { satori, hub, lens, rewards, voting, owner, signers } = await deploySatoriFixture();
      const attacker = signers[6];

      // Report real room so the budget is NOT the limiting factor (proves it
      // is the access gate, not the budget, that reverts).
      const rewardsSigner = await asRewards(satori, rewards);
      await time.increase(ROUND);
      await hub.connect(rewardsSigner).freezeRoundGross(await satori.getCurrentRound());
      await hub.connect(rewardsSigner).noteIssued(ethers.parseEther("1"));
      expect(await lens.onChainRewardCeiling()).to.be.gt(await satori.onChainMinted());

      const mintedBefore = await satori.totalRewardsMinted();
      const supplyBefore = await satori.totalSupply();

      // arbitrary attacker
      await expect(
        satori.connect(attacker).rewardMint(attacker.address, 1n)
      ).to.be.revertedWithCustomError(satori, "Unauthorized");

      // the deployer / fee recipient holds no minting authority
      await expect(
        satori.connect(owner).rewardMint(owner.address, 1n)
      ).to.be.revertedWithCustomError(satori, "Unauthorized");

      // even SatoriVoting (an exempt address elsewhere) cannot mint
      const votingAddr = await voting.getAddress();
      await impersonateAccount(votingAddr);
      await setBalance(votingAddr, ethers.parseEther("10"));
      const votingSigner = await ethers.getSigner(votingAddr);
      await expect(
        satori.connect(votingSigner).rewardMint(votingSigner.address, 1n)
      ).to.be.revertedWithCustomError(satori, "Unauthorized");

      expect(await satori.totalRewardsMinted()).to.equal(mintedBefore);
      expect(await satori.totalSupply()).to.equal(supplyBefore);
    });
  });

  // ---------------------------------------------------------------------
  // Genesis leaves no mint room; the report allowance grows per priced round — MED
  // ---------------------------------------------------------------------
  describe("deploy-round saturation", function () {
    it("genesis leaves zero mint room, time opens none, and each priced round adds exactly one gross of report allowance", async function () {
      const { satori, hub, token, lens, rewards } = await deploySatoriFixture();
      const rewardsSigner = await asRewards(satori, rewards);
      const initial = await satori.INITIAL_MINT();
      const recipient = (await ethers.getSigners())[7].address;
      const BPS = await token.devFeeBps();

      const deployRound = await satori.deploymentRound();
      const curRound = await satori.getCurrentRound();
      expect(curRound).to.equal(deployRound); // fixture deploys within deploy round

      // Genesis is reported and minted in full, so there is zero room: an exact
      // boundary, even 1 wei reverts. Genesis pays the deploy round; the first
      // touch prices it again later (the bootstrap overlap), not at bootstrap.
      const genesisGeneral = await token.generalAccrued();
      expect(genesisGeneral).to.equal((initial * (10000n - BPS)) / 10000n);
      expect(await satori.onChainMinted()).to.equal(genesisGeneral);
      expect(await hub.onChainAllowance()).to.equal(genesisGeneral);
      await expect(
        satori.connect(rewardsSigner).rewardMint(recipient, 1n)
      ).to.be.revertedWithCustomError(satori, "BudgetExceeded");

      // Rolling the clock opens no mint room: it grows only with reports.
      await time.increase(ROUND);
      expect(await lens.onChainRewardCeiling()).to.equal(genesisGeneral);
      await expect(
        satori.connect(rewardsSigner).rewardMint(recipient, 1n)
      ).to.be.revertedWithCustomError(satori, "BudgetExceeded");

      // Price the round: exactly one gross more may be reported; a second
      // freeze of the same round adds nothing. Report and mint all of it.
      let minted = initial;
      let pricedTotal = 0n;
      for (let i = 0; i < 2; i++) {
        if (i > 0) await time.increase(ROUND);
        const cur = await satori.getCurrentRound();
        const allowance0 = await hub.onChainAllowance();
        // This round's own gross: the rate steps every round's worth issued.
        const GROSS = await scheduleGross(hub, token);
        // The first freeze also prices the deploy round, which nothing priced
        // yet, at the gross live when it prices.
        const priced = i === 0 ? 2n * GROSS : GROSS;
        pricedTotal += priced;
        await hub.connect(rewardsSigner).freezeRoundGross(cur);
        expect(await hub.onChainAllowance()).to.equal(allowance0 + priced);
        await hub.connect(rewardsSigner).freezeRoundGross(cur);
        expect(await hub.onChainAllowance()).to.equal(allowance0 + priced);

        const room = await allowanceRoom(hub, token);
        await hub.connect(rewardsSigner).noteIssued(room);
        await satori.connect(rewardsSigner).rewardMint(recipient, room);
        minted += room;
        expect(await satori.totalRewardsMinted()).to.equal(minted);
      }
      // Two priced rounds plus the deploy round's overlap, no more.
      expect(minted).to.equal(initial + pricedTotal);
      await expect(
        satori.connect(rewardsSigner).rewardMint(recipient, 1n)
      ).to.be.revertedWithCustomError(satori, "BudgetExceeded");
    });
  });

  // ---------------------------------------------------------------------
  // burn fees are flat — MED
  // ---------------------------------------------------------------------
  describe("flat burn fees", function () {
    it("streamBurn / gameBurn / bountyBurn are fixed and do not change with round", async function () {
      const { satori } = await deploySatoriFixture();
      expect(await satori.streamBurn()).to.equal(ethers.parseEther("0.001"));
      expect(await satori.gameBurn()).to.equal(ethers.parseEther("0.1"));
      expect(await satori.bountyBurn()).to.equal(ethers.parseEther("0.1"));
      for (const _ of [1, 2, 5, 10]) {
        await time.increase(ROUND);
        expect(await satori.streamBurn()).to.equal(ethers.parseEther("0.001"));
        expect(await satori.gameBurn()).to.equal(ethers.parseEther("0.1"));
      }
    });
  });
});
