// Sweep C4 — small hardening that lands before the immutable contracts deploy.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, impersonateAccount, setBalance } = require("@nomicfoundation/hardhat-network-helpers");
const { deploySatoriFixture } = require("../fixtures");

describe("C4 hardening", function () {
  it("a dust emission ratio is refused; the floor itself and the default are fine", async function () {
    const fix = await loadFixture(deploySatoriFixture);
    const { satori, owner } = fix;
    await expect(satori.connect(owner).setEmissionRatio(1)).to.be.revertedWithCustomError(satori, "BadInput");
    await expect(satori.connect(owner).setEmissionRatio(10n ** 15n - 1n)).to.be.revertedWithCustomError(satori, "BadInput");
    await expect(satori.connect(owner).setEmissionRatio(10n ** 15n)).to.not.be.reverted;
    await expect(satori.connect(owner).setEmissionRatio(618033988749894848n)).to.not.be.reverted;
  });

  it("the admin cannot approve a game id that does not exist yet", async function () {
    const fix = await loadFixture(deploySatoriFixture);
    const { voting, games, owner } = fix;
    const next = (await games.gameCount()) + 1n;
    await expect(voting.connect(owner).setGameApproved(next, true))
      .to.be.revertedWithCustomError(voting, "UnknownGame");
  });

  it("the lens reports the longest lock, so a wallet that cannot transfer never shows as unlocked", async function () {
    const fix = await loadFixture(deploySatoriFixture);
    const { satori, lens, token, controller, signers } = fix;
    const [, alice, carol] = signers;
    await satori.transfer(alice.address, ethers.parseEther("100"));
    // Nothing raises a lock any more, so nobody shows as locked.
    expect(await lens.lockedUntil(alice.address)).to.equal(0n);

    // A lock left from before the controller can still sit on a wallet. Only
    // the controller's address can write one at the token, so stand in as it.
    const controllerAddr = await controller.getAddress();
    await impersonateAccount(controllerAddr);
    await setBalance(controllerAddr, ethers.parseEther("1"));
    const asController = await ethers.getSigner(controllerAddr);
    const round = await token.getCurrentRound();
    await token.connect(asController).setLock(alice.address, 0, round + 1n);
    await token.connect(asController).setLock(alice.address, 1, round + 5n);

    expect(await lens.lockedUntil(alice.address)).to.equal(await token.transferLockedUntil(alice.address));
    expect(await lens.lockedUntil(alice.address)).to.equal(round + 5n);
    await expect(satori.connect(alice).transfer(carol.address, 1n))
      .to.be.revertedWithCustomError(token, "Locked");

    // Anyone frees it, and the lens follows.
    await controller.connect(carol).unlock(alice.address);
    expect(await lens.lockedUntil(alice.address)).to.equal(0n);
    await satori.connect(alice).transfer(carol.address, 1n);
  });
});
