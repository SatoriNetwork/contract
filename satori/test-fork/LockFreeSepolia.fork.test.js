// Rehearsal of the lock-free cutover against the Base SEPOLIA deployment: what there differs
// from Base, whether the cutover goes through, and what Sepolia's own wallets do after it.
//
// FORK TEST: outside satori/test/ so `npm test` never runs it. It forks Base Sepolia over a
// public RPC and sends nothing to any real network. No key is held: the Safe's owners approve
// the transaction's hash (the Safe's approveHash route) and the wiring key sends its calls,
// all impersonated on the fork; the three new implementations and SatoriController are
// deployed on the fork. The pre-flight, the batch, VERIFY and ROLLBACK are
// scripts/upgrade-lock-free.js's own functions, as LockFreeCutoverSafe.fork.test.js runs them
// on Base. Each `it` states one thing found; where Sepolia does not do what Base does, a
// comment beginning "Needs:" says what it would take.
//
// What differs from Base, each pinned below:
//   - authority is split: the Safe (1.4.1, 3 of 5) is the token's root and holds upgrade and
//     freeze; the deployer's key still holds wiring and appoint (scripts/handoff.js never ran);
//   - the engine implementation is the D8 deploy's own build, never upgraded since;
//   - the token is that deploy's too, with the dev-fee dial Base's token dropped;
//   - the public RPC has pruned the blocks the deployment began in;
//   - one game, the Sentiment game "satori", and nobody has predicted since round 20757.
//
// Run:   cd satori && HARDHAT_CHAIN_ID=84532 npx hardhat test test-fork/LockFreeSepolia.fork.test.js
//        (the token's home-chain gate needs the fork to answer as Base Sepolia)
// RPC:   SEPOLIA_RPC overrides the fork's endpoint; FORK_BLOCK pins the block. The wallets
//        and rounds named below are Sepolia's of 2026-11-29: FORK_BLOCK=65007000 is that state.
// Logs:  the token's LockSet logs of the pruned blocks are read once from SEPOLIA_LOGS_RPC
//        (sepolia.base.org takes 200 blocks a call: about 5,200 calls, five minutes) and
//        kept, with the rest up to the finalized block, in cache/lock-free-sepolia/, as the
//        file the script's own scan reads back.

const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers, network, artifacts } = hre;
const { time, takeSnapshot } = require("@nomicfoundation/hardhat-network-helpers");
const book = require("../deployments/baseSepolia.json");
const baseBook = require("../deployments/base.json");
const { encodeMultiSend, txBuilderBatch } = require("../scripts/deploy-lib");
const { TRACKED, layoutOf, diffLayout } = require("../scripts/storage-layout-lib");
const lockFree = require("../scripts/upgrade-lock-free");

const SEPOLIA_RPC = process.env.SEPOLIA_RPC || "https://base-sepolia-rpc.publicnode.com";
const LOGS_RPC = process.env.SEPOLIA_LOGS_RPC || "https://sepolia.base.org";
const LOGS_PAGE = Number(process.env.SEPOLIA_LOGS_PAGE || 200);
const KEPT = path.join(hre.config.paths.cache, "lock-free-sepolia");
const A = book.addresses;
const E = (n) => ethers.parseEther(String(n));
const fmt = (x) => Number(ethers.formatEther(x)).toFixed(4);
const { INDEFINITE } = lockFree;
const DAY = 86400;
const UP = "0x01", DOWN = "0x02";
const GAS = { gasLimit: 12_000_000 };
const GAME = 1, STREAM = 1;               // the Sentiment game "satori" and its stream: Sepolia has no other

// Live on 2026-11-29: every staked wallet, each staked 1:1 to its own predicting wallet.
const STAKES = [
  ["0x4C2023A722342d4D3b8865dC42d605b2df903Cb6", "0x0A255a908514ca22b1bCCAf8210121c5Ec586525"],
  ["0x03AbFED741a344C578304040D6CACAc86960e97d", "0xe8Dfe519a2351b37D662d42D09fb481Baab91FFF"],
  ["0x4c901d0DDe935850B55D9Fc93F3cC2865470E2a8", "0xAf4C8079426C47AE40E781d7c3e3aFdedE22e179"],
  ["0xbc66622576db6bBE7e58074b30281c26056ECF12", "0x2D87a3b0e1b1dE01Cce7BBE58a9eA568dFfF5b92"],
  ["0x5ee63151238C333340ebE5Ca77A10c53B7Cc4Ae6", "0x3Ef61709982E4b270F22444FC01D7d3d48a995f1"],
];
const [STAKER, PREDICTOR] = STAKES[0];    // the largest live predictor: its UP of round 20756 is unscored, and right
const [, WRONG] = STAKES[3];              // predicted DOWN in round 20756
const [STAKER2, PREDICTOR2] = STAKES[4];  // the one stake made after the pruned blocks
const STAKERS = STAKES.map(([staker]) => staker);
const HOLDER = book.platformFeeRecipient; // holds SATORI and has never staked or predicted
const LAST_PREDICTED = 20757;
// The code at Sepolia's engine implementation. It is SatoriEngine at 8a51f2ba (the D8 deploy's
// commit, whose engine differs from humble's in two comment lines) compiled with only its own
// 14 imports: that build is these bytes but for its own address, and solc gives it the layout
// the book records. Base's engine is the same source compiled among 41 files; 5,274 of its
// 18,862 bytes differ.
const ENGINE_CODE_HASH = "0xaf09bf2da2dff5179388d3d8f46f55ab57923b149a7e7a214ab54cfcfa29a6d5";

// The script's own names for the checks Sepolia fails.
const ONE_SAFE = "the Safe may upgrade the three proxies and set the token's pointers";
const FIVE_CALLS = "each of the five calls succeeds alone, simulated from the Safe";
const LOCK_LIST = [
  "the lock list: the token's LockSet logs since its deployment agree with the token",
  "the staked wallets' records in rewards are read",
  "the wallets holding the indefinite lock are exactly the staked wallets",
  "every staked wallet is marked participated",
  "every staked wallet's newest checkpoint is its balance",
  "every predictor's pool is the sum of its stakers' effective stakes",
  "every predictor's pending is the sum of what its stakers have recorded for the next round",
];
const NONE_LOCKED = "no wallet is locked: every one on the list, and any locked since it was drawn";
const CLAIMS_PAID = "claims are paid (eth_call of claim() by every staked wallet and its predictor)";

const SAFE_ABI = [
  "function VERSION() view returns (string)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function approveHash(bytes32 hashToApprove)",
  "function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures) payable returns (bool)",
];
const TOKEN = new ethers.Interface(artifacts.readArtifactSync("SatoriToken").abi);
const LOCK_SET = TOKEN.getEvent("LockSet").topicHash;

async function as(addr) {
  await network.provider.send("hardhat_impersonateAccount", [addr]);
  await network.provider.send("hardhat_setBalance", [addr, "0x56BC75E2D63100000"]);
  return ethers.getSigner(addr);
}

// A wallet with no history on Base Sepolia.
const fresh = (name) => as(ethers.getAddress("0x" + ethers.id("LockFreeSepolia " + name).slice(26)));

async function clock(round, hh, mm) {
  const target = Number(round) * DAY + hh * 3600 + mm * 60;
  if ((await time.latest()) < target) await time.increaseTo(target);
  expect(Math.floor((await time.latest()) / 3600)).to.equal(Number(round) * 24 + hh);
}

const logs = (receipt, contract, name) => receipt.logs
  .filter((l) => l.address.toLowerCase() === String(contract.target).toLowerCase())
  .map((l) => { try { return contract.interface.parseLog(l); } catch { return null; } })
  .filter((l) => l && l.name === name);

/// The first block SEPOLIA_RPC still serves, or 0 if it serves the deployment block.
async function prunedBefore() {
  const rpc = new ethers.JsonRpcProvider(SEPOLIA_RPC, book.chainId, { staticNetwork: true });
  const at = ethers.toQuantity(book.deploymentBlock);
  try {
    await rpc.send("eth_getLogs", [{ address: A.token, topics: [LOCK_SET], fromBlock: at, toBlock: at }]);
    return 0;
  } catch (e) {
    const earliest = /earliest available (\d+)/.exec(String((e.error && e.error.message) || e.message));
    if (!earliest) throw e;
    return Number(earliest[1]);
  }
}

/// The token's LockSet logs from the deployment block to the finalized block, kept where and
/// as upgrade-lock-free.js's scanLogs keeps a live chain's (its file name and fields), so its
/// lock list reads them back and asks the fork only for the blocks since. The pruned blocks
/// come from LOGS_RPC, the rest from SEPOLIA_RPC.
async function keepLockSet(pruned) {
  const filter = { address: A.token, topics: [LOCK_SET] };
  const key = ethers.id(JSON.stringify([book.chainId, filter, book.deploymentBlock])).slice(2, 14);
  const file = path.join(KEPT, `LockSet-${key}.json`);
  let kept = { chainId: book.chainId, ...filter, fromBlock: book.deploymentBlock, through: book.deploymentBlock - 1, logs: [] };
  try { kept = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first run */ }
  const provider = (url) => new ethers.JsonRpcProvider(url, book.chainId, { staticNetwork: true, batchMaxCount: 1 });
  let calls = 0;
  const page = async (rpc, from, to) => {
    for (let i = 0; ; i++) {
      try {
        calls++;
        return (await rpc.send("eth_getLogs", [{ ...filter, fromBlock: ethers.toQuantity(from), toBlock: ethers.toQuantity(to) }]))
          .map((l) => ({ blockNumber: Number(l.blockNumber), index: Number(l.logIndex), transactionHash: l.transactionHash, topics: l.topics, data: l.data }));
      } catch (e) {
        if (i === 7) throw e;
        await new Promise((r) => setTimeout(r, 1000 * 2 ** Math.min(i, 5)));
      }
    }
  };
  const read = async (rpc, end, size, width) => {
    while (kept.through < end) {
      const ranges = [];
      for (let from = kept.through + 1; from <= end && ranges.length < width * 40; from += size) ranges.push([from, Math.min(from + size - 1, end)]);
      for (let i = 0; i < ranges.length; i += width) {
        const pages = await Promise.all(ranges.slice(i, i + width).map(([from, to]) => page(rpc, from, to)));
        kept.logs.push(...pages.flat());
        kept.through = ranges[Math.min(i + width, ranges.length) - 1][1];
      }
      fs.mkdirSync(KEPT, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(kept));
    }
  };
  const main = provider(SEPOLIA_RPC);
  if (pruned) await read(provider(LOGS_RPC), pruned - 1, LOGS_PAGE, 6);
  await read(main, (await main.getBlock("finalized")).number, 50_000, 4);
  return { logs: kept.logs, calls };
}

describe("[fork] the lock-free cutover on the Base Sepolia deployment", function () {
  this.timeout(3_600_000);

  let token, hub, engine, rewards, registry, games, controller, safe, safeAddress, wiringKey;
  let R, R1, R2, R3, pruned, scan, record;
  const next = {}, live = {}, pre = {}, old = {}, c = {}, kept = {};
  const report = [];
  const say = (k, v = "") => report.push([k, String(v)]);
  const sayChecks = (title, results) => {
    say(title);
    for (const r of results) say(`  ${r.ok ? "ok  " : "FAIL"} ${r.name}`, `\n         ${String(r.found).slice(0, 150)}`);
  };

  const ctx = () => lockFree.context(book, { cacheDir: KEPT });
  const failed = (run) => run.results.filter((r) => !r.ok).map((r) => r.name);
  const found = (run, name) => String(run.results.find((r) => r.name === name).found);
  const power = (who) => rewards.getPredictionPower(who.address || who);
  const lockOf = (who) => token.lockUntil(who.address || who, 0);
  const send = (from, to, amount) => token.connect(from).transfer(to.address || to, amount);
  const stake = (who, to) => hub.connect(who).delegatePredictionPower(to.address || to);
  const unstake = (who) => hub.connect(who).delegatePredictionPower(ethers.ZeroAddress);
  const stakedTo = async (who) => (await rewards.predictionDelegateInfo(who.address || who)).delegate;
  const implementations = async () => [await engine.implementation(), await rewards.implementation(), await hub.implementation()];
  // A call simulated from an address nobody here signs for: on the provider, with `from`.
  const sim = (contract) => contract.connect(ethers.provider);
  const from = (who) => ({ from: who.address || who });
  const call = (label, to, data) => ({ to, data, label });

  async function predict(who, payload = UP) {
    const tx = await engine.connect(who).predictMultipleWithPayloads([{ gameId: GAME, payload }]);
    return logs(await tx.wait(), engine, "PredictionMade").map((l) => l.args);
  }

  // The Safe's own execTransaction. Each owner approves the hash on chain, which the Safe
  // takes for a signature (v = 1, r = the owner); anyone then sends the one transaction.
  async function execBySafe(tx) {
    const owners = [...await safe.getOwners()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
      .slice(0, Number(await safe.getThreshold()));
    for (const owner of owners) await safe.connect(await as(owner)).approveHash(tx.safeTxHash);
    const signatures = ethers.concat(owners.map((o) => ethers.concat([ethers.zeroPadValue(o, 32), ethers.ZeroHash, "0x01"])));
    return safe.connect(c.anyone).execTransaction(tx.to, 0, tx.data, tx.operation, 0, 0, 0,
      ethers.ZeroAddress, ethers.ZeroAddress, signatures, GAS);
  }

  // Sent, mined alone in its block, and from nobody but the Safe's relayer to the Safe.
  async function oneTransaction(tx) {
    const nonce = await safe.nonce();
    const receipt = await (await execBySafe(tx)).wait();
    expect((await ethers.provider.getBlock(receipt.blockNumber)).transactions).to.deep.equal([receipt.hash]);
    expect(receipt.to).to.equal(safeAddress);
    expect(await safe.nonce()).to.equal(nonce + 1n);
    return receipt;
  }

  // The newest value of the stream lands in the registry, then the wallet's predictions of ended rounds are scored.
  async function settle(who) {
    await registry.updateValues([STREAM]);
    const receipt = await (await engine.settlePrediction(who.address || who, GAME)).wait();
    return {
      receipt,
      scored: logs(receipt, engine, "PredictionScored").map((l) => `round ${l.args.round}: ${l.args.correct ? "right" : "wrong"}, streak ${l.args.streak}, weight ${l.args.scaledWeight}`),
      split: logs(receipt, rewards, "RewardSplit").map((l) => `round ${l.args[2]}: ${l.args[3]} to the predictor, ${l.args[4]} to its stakers`),
    };
  }

  // How many predictions the engine counted in each round since the deployment.
  async function countedRounds() {
    const rounds = [];
    for (let r = book.deploymentRound; r <= R; r++) rounds.push([r, Number(await engine.roundPredictionCount(r))]);
    return rounds;
  }

  // What the old code stored, as both builds read it back: every view this build's ABI can ask
  // (one the live code does not answer is left out) of the token, hub, engine and rewards, for
  // the wallets and rounds named, and the three proxies' own slots raw. Not the locks, nor the
  // token's controller and hook, nor the implementation slots: the cutover is those.
  async function stored(wallets, rounds) {
    const out = {};
    const put = async (label, read) => { try { out[label] = String(await read()); } catch { /* no such view in the live code */ } };
    const plain = (contract, skip = []) => contract.interface.fragments
      .filter((f) => f.type === "function" && f.inputs.length === 0 && f.stateMutability !== "nonpayable" && f.stateMutability !== "payable")
      .map((f) => f.name).filter((name) => !["implementation", "proxiableUUID", ...skip].includes(name));
    for (const [name, contract, skip] of [["token", token, ["controller", "hook"]], ["hub", hub], ["engine", engine], ["rewards", rewards]]) {
      for (const view of plain(contract, skip)) await put(`${name}.${view}`, () => contract[view]());
    }
    for (const [view, read] of [["gameStreakState", () => engine.gameStreakState(GAME)], ["namedCounter", () => engine.namedCounter(GAME)], ["namedStreamValue", () => engine.namedStreamValue(STREAM)]]) await put(`engine.${view}`, read);
    for (const w of wallets) {
      for (const view of ["balanceOf", "hasParticipated", "nonces"]) await put(`token.${view} ${w}`, () => token[view](w));
      for (const view of ["allowedDelegator", "lastPredictionDelegation", "relayNonces"]) await put(`hub.${view} ${w}`, () => hub[view](w));
      for (const view of ["userPredictions", "streaks", "getLatestPrediction"]) await put(`engine.${view} ${w}`, () => engine[view](w, GAME));
      for (const view of ["unclaimedRewards", "predictionDelegateInfo", "claimDelegateInfo", "referral", "predictorFeeStored", "effectivePredictorFee", "firstActiveDelegationPeriod"]) {
        await put(`rewards.${view} ${w}`, () => rewards[view](w));
      }
      const periods = Number(await rewards.delegationPeriodsLength(w));
      out[`rewards.delegationPeriodsLength ${w}`] = String(periods);
      for (let i = 0; i < periods; i++) {
        const p = await rewards.delegationPeriodAt(w, i);
        out[`rewards.delegationPeriodAt ${w} ${i}`] = String(p);
        await put(`rewards.delegationReplayCursor ${w} ${i}`, () => rewards.delegationReplayCursor(w, i));
        for (let j = 0n; j < p.checkpointsLength; j++) await put(`rewards.delegationCheckpointAt ${w} ${i} ${j}`, () => rewards.delegationCheckpointAt(w, i, j));
        for (let j = 0n; j < p.openRoundsLength; j++) await put(`rewards.delegationOpenRoundAt ${w} ${i} ${j}`, () => rewards.delegationOpenRoundAt(w, i, j));
      }
      for (const r of rounds) {
        await put(`engine.predictedStreamsCount ${w} ${r}`, () => engine.predictedStreamsCount(w, r));
        await put(`engine.predictions ${w} ${r}`, () => engine.predictions(w, GAME, r));
        await put(`rewards.predictionDelegationInfo ${w} ${r}`, () => rewards.predictionDelegationInfo(w, GAME, r));
        await put(`rewards.delegatorRewardRatePerRound ${w} ${r}`, () => rewards.delegatorRewardRatePerRound(w, r));
      }
    }
    for (const r of rounds) {
      await put(`engine.roundPredictionCount ${r}`, () => engine.roundPredictionCount(r));
      await put(`rewards.totalWeightPacked ${r}`, () => rewards.totalWeightPacked(GAME, r));
    }
    const views = Object.keys(out).length;
    for (const [name, proxy] of [["Engine", A.engine], ["Rewards", A.rewards], ["Hub", A.hub]]) {
      const layout = require(`../storage-layouts/Satori${name}.json`);
      const last = Math.max(...layout.map((e) => Number(e.slot))) + 8;      // past the last entry's own slots
      for (let slot = 0; slot <= last; slot++) out[`${name} slot ${slot}`] = await ethers.provider.getStorage(proxy, slot);
      // The two mappings the script reads by slot, for each predictor.
      if (name === "Rewards") {
        for (const [, predictor] of STAKES) {
          for (const label of ["_delegatePowerForRate", "_delegatePoolPending"]) {
            const at = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [predictor, layout.find((e) => e.label === label).slot]));
            out[`Rewards ${label} ${predictor}`] = await ethers.provider.getStorage(proxy, at);
          }
        }
      }
    }
    return { out, views, slots: Object.keys(out).length - views };
  }

  before(async function () {
    if (network.config.chainId !== 84532) throw new Error("run with HARDHAT_CHAIN_ID=84532");
    pruned = await prunedBefore();
    scan = await keepLockSet(pruned);
    const forking = { jsonRpcUrl: SEPOLIA_RPC };
    if (process.env.FORK_BLOCK) forking.blockNumber = Number(process.env.FORK_BLOCK);
    await network.provider.request({ method: "hardhat_reset", params: [{ forking }] });
    // Reads at the fork block itself need Base Sepolia's hardfork history, which hardhat
    // does not have; one local block on top and every read is a local one.
    await network.provider.send("hardhat_mine", ["0x1"]);
    // The run does not depend on the hour it is started: with under half an hour of the
    // round left it begins in the next.
    const now = await time.latest();
    if (DAY - (now % DAY) < 1800) await time.increaseTo((Math.floor(now / DAY) + 1) * DAY + 60);

    token = await ethers.getContractAt("SatoriToken", A.token);
    hub = await ethers.getContractAt("SatoriHub", A.hub);
    engine = await ethers.getContractAt("SatoriEngine", A.engine);
    rewards = await ethers.getContractAt("SatoriRewards", A.rewards);
    registry = await ethers.getContractAt("SatoriRegistry", A.registry);
    games = await ethers.getContractAt("SatoriGames", A.games);
    safeAddress = await token.upgradeAuthority();
    safe = new ethers.Contract(safeAddress, SAFE_ABI, ethers.provider);
    wiringKey = await token.wiringAuthority();
    [live.engineImpl, live.rewardsImpl, live.hubImpl] = await implementations();
    for (const name of ["anyone", "rich", "late", "Q", "M", "N", "P", "W", "X", "F", "G"]) c[name] = await fresh(name);

    // On a real run the owner's own process deploys these four; here the rehearsal does.
    const deployed = async (name, ...args) => {
      const x = await (await ethers.getContractFactory(name)).deploy(...args);
      await x.waitForDeployment();
      return x.getAddress();
    };
    next.engineImpl = await deployed("SatoriEngine");
    next.rewardsImpl = await deployed("SatoriRewards", A.voting, await rewards.admin(), await rewards.marketingFeeRecipient());
    next.hubImpl = await deployed("SatoriHub", A.token, A.engine, A.voting, A.rewards, A.registry, A.games, A.bounties);
    next.controller = await deployed("SatoriController", A.token, A.hub);
    controller = await ethers.getContractAt("SatoriController", next.controller);

    R = Number(await token.getCurrentRound());
    [R1, R2, R3] = [R + 1, R + 2, R + 3];
    say("fork block; round", `${await ethers.provider.getBlockNumber()}; ${R}`);
    say("the Safe", `${safeAddress}, ${await safe.VERSION()}, ${await safe.getThreshold()} of ${(await safe.getOwners()).length}, nonce ${await safe.nonce()}`);
    say("the wiring key", wiringKey);
    say("LockSet logs kept; calls this run", `${scan.logs.length}; ${scan.calls}`);
  });

  after(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [] });
    console.log("\n  -- lock-free on Base Sepolia --");
    for (const [k, v] of report) console.log(`  ${String(k).padEnd(v.startsWith("\n") ? 0 : 70)} ${v}`);
    console.log("");
  });

  describe("Sepolia as it stands", function () {
    it("the token's controller and hook are the hub proxy, neither pointer is frozen, and the three proxies run the implementations the book names", async function () {
      expect(await token.controller()).to.equal(A.hub);
      expect(await token.hook()).to.equal(A.hub);
      expect(await token.controllerFrozen()).to.equal(false);
      expect(await token.hookFrozen()).to.equal(false);
      expect(live).to.deep.equal({ engineImpl: A.engineImpl, rewardsImpl: A.rewardsImpl, hubImpl: A.hubImpl });
    });

    it("authority is split: the Safe 1.4.1, 3 of 5, is the token's root and holds upgrade and freeze; a key with no code holds wiring and appoint", async function () {
      // On Base one Safe 1.5.0, 3 of 6, holds all five.
      expect(safeAddress).to.equal(book.governor);
      expect(await token.rootAuthority()).to.equal(safeAddress);
      expect(await token.pendingRootAuthority()).to.equal(ethers.ZeroAddress);
      expect(await token.freezeAuthority()).to.equal(safeAddress);
      expect(await safe.VERSION()).to.equal("1.4.1");
      expect(await safe.getThreshold()).to.equal(3);
      expect([...await safe.getOwners()]).to.deep.equal(book.rootSafe.owners);

      expect(wiringKey).to.not.equal(safeAddress);
      expect(await token.appointAuthority()).to.equal(wiringKey);
      expect(await ethers.provider.getCode(wiringKey)).to.equal("0x");
    });

    it("the three upgradeTo are the Safe's to send and no proxy has renounced upgrades; setHook and setController are the wiring key's, and the Safe's revert", async function () {
      for (const [proxy, impl] of [[engine, next.engineImpl], [rewards, next.rewardsImpl], [hub, next.hubImpl]]) {
        expect(await proxy.upgradeGovernor()).to.equal(safeAddress);
        expect(await proxy.upgradesRenounced()).to.equal(false);
        await sim(proxy).upgradeTo.staticCall(impl, from(safeAddress));
        await expect(sim(proxy).upgradeTo.staticCall(impl, from(wiringKey))).to.be.revertedWithCustomError(proxy, "UpgradeUnauthorized");
      }
      for (const set of ["setHook", "setController"]) {
        await sim(token)[set].staticCall(next.controller, from(wiringKey));
        await expect(sim(token)[set].staticCall(next.controller, from(safeAddress))).to.be.revertedWithCustomError(token, "Unauthorized");
      }
    });

    it("only the token's root, the Safe, may move the wiring authority: the key that holds it cannot hand it over", async function () {
      await sim(token).setWiringAuthority.staticCall(safeAddress, from(safeAddress));
      await expect(sim(token).setWiringAuthority.staticCall(safeAddress, from(wiringKey))).to.be.revertedWithCustomError(token, "Unauthorized");
    });

    it("the token is an older build than Base's: it still has the dev-fee dial, which the Safe holds and has frozen at the 15% Base's token fixes", async function () {
      const dial = new ethers.Contract(A.token, ["function feeAuthority() view returns (address)", "function devFeeBpsFrozen() view returns (bool)"], ethers.provider);
      expect(await dial.feeAuthority()).to.equal(safeAddress);
      expect(await dial.devFeeBpsFrozen()).to.equal(true);
      expect(await token.devFeeBps()).to.equal(1500);
    });

    it("Sepolia has one game, the Sentiment game on the hourly stream \"satori\": no pool game to predict as the Base rehearsal does", async function () {
      expect(await games.gameExists(GAME)).to.equal(true);
      expect(await games.gameExists(GAME + 1)).to.equal(false);
      expect(await games.dataStreamId(GAME)).to.equal(STREAM);
      const [name] = await registry.getDataStreamInfo(STREAM);
      const [cadenceMinutes, named] = await registry.streamScoringInfo(STREAM);
      expect([name, cadenceMinutes, named]).to.deep.equal(["satori", 60n, true]);
    });

    it("the engine implementation is the D8 deploy's own build, and its storage layout is the one Base's engine has; this build only appends to it", async function () {
      expect(ethers.keccak256(await ethers.provider.getCode(live.engineImpl))).to.equal(ENGINE_CODE_HASH);
      const onSepolia = book.implLayouts[live.engineImpl.toLowerCase()];
      expect(onSepolia).to.deep.equal(baseBook.implLayouts[baseBook.addresses.engineImpl.toLowerCase()]);
      const built = await layoutOf(TRACKED.find((t) => t.endsWith(":SatoriEngine")));
      expect(diffLayout(onSepolia, built)).to.deep.equal([]);
      expect(built.slice(onSepolia.length).map((e) => `${e.label} at ${e.slot}`)).to.deep.equal(["_still at 19", "_hourWeight at 20", "_rightWeight at 21", "_keptWin at 22"]);
    });

    it("the hub and rewards implementations' recorded layouts are those of Base's, and this build only appends to them", async function () {
      for (const [key, name] of [["hub", "SatoriHub"], ["rewards", "SatoriRewards"]]) {
        const onSepolia = book.implLayouts[live[`${key}Impl`].toLowerCase()];
        expect(onSepolia).to.deep.equal(baseBook.implLayouts[baseBook.addresses[`${key}Impl`].toLowerCase()]);
        expect(diffLayout(onSepolia, await layoutOf(TRACKED.find((t) => t.endsWith(`:${name}`))))).to.deep.equal([]);
      }
    });

    it("the engine proxy's storage is laid out as that layout says: its seven pointers, its deployment round, its curve dials and two of its mappings sit where it puts them", async function () {
      const layout = book.implLayouts[live.engineImpl.toLowerCase()];
      const entry = (label) => layout.find((e) => e.label === label);
      const word = async (slot) => BigInt(await ethers.provider.getStorage(A.engine, slot));
      const field = async (label) => {
        const { slot, offset, shape } = entry(label);
        return ((await word(slot)) >> BigInt(8 * offset)) & ((1n << BigInt(8 * Number(shape.split("/")[1]))) - 1n);
      };
      for (const [label, address] of [["token", A.token], ["hub", A.hub], ["satoriVoting", A.voting], ["satoriRewards", A.rewards],
        ["satoriRegistry", A.registry], ["satoriGames", A.games], ["satoriBounties", A.bounties]]) {
        expect(ethers.getAddress(ethers.toBeHex(await word(entry(label).slot), 20)), label).to.equal(address);
      }
      expect(await word(entry("deploymentRound").slot)).to.equal(BigInt(book.deploymentRound));
      for (const dial of ["dustFloor", "topGradient", "bottomGradient", "topShift", "dustTarget"]) expect(await field(dial), dial).to.equal(await engine[dial]());
      expect(await field("dustTargetSet")).to.equal((await engine.dustTargetSet()) ? 1n : 0n);
      expect(await field("offchainReporter")).to.equal(BigInt(await engine.offchainReporter()));

      const coder = ethers.AbiCoder.defaultAbiCoder();
      const counter = ethers.keccak256(coder.encode(["uint32", "uint256"], [GAME, entry("namedCounter").slot]));
      expect(BigInt.asIntN(232, await word(counter))).to.equal(await engine.namedCounter(GAME));
      expect(await engine.namedCounter(GAME)).to.be.gt(0);
      const ofWallet = ethers.keccak256(coder.encode(["address", "uint256"], [PREDICTOR, entry("userPredictions").slot]));
      const predictions = await word(ethers.keccak256(coder.encode(["uint32", "bytes32"], [GAME, ofWallet])));
      expect(predictions).to.equal(await engine.userPredictions(PREDICTOR, GAME));
      expect(predictions).to.be.gt(0);
    });

    it("five wallets are staked, each to its own predicting wallet, which holds nothing; they alone are locked and marked; three predictors' locks ran out long ago", async function () {
      const drawn = await lockFree.lockList(await ctx());
      const everPredicted = [PREDICTOR, WRONG, PREDICTOR2];
      expect([...drawn.wallets.keys()].sort()).to.deep.equal([...STAKERS, ...everPredicted].sort());
      expect(drawn.locked).to.deep.equal(STAKERS.map((wallet) => ({ wallet, lane: 0, until: INDEFINITE })));
      let staked = 0n;
      for (const [staker, predictor] of STAKES) {
        expect(await stakedTo(staker)).to.equal(predictor);
        expect(await token.hasParticipated(staker)).to.equal(true);
        expect(await token.balanceOf(predictor)).to.equal(0);
        expect(await token.hasParticipated(predictor)).to.equal(false);
        expect(await power(predictor)).to.equal(await token.balanceOf(staker));
        staked += await token.balanceOf(staker);
      }
      for (const predictor of everPredicted) expect(await lockOf(predictor)).to.be.gt(0).and.lt(R);
      await expect(send(await as(STAKER), c.anyone, 1n)).to.be.revertedWithCustomError(token, "Locked");
      say("staked wallets; SATORI staked, of supply", `${STAKES.length}; ${fmt(staked)} of ${fmt(await token.totalSupply())}`);
      say("wallets ever locked; locked now; marked", `${drawn.wallets.size}; ${drawn.locked.length}; ${STAKES.length}`);
    });

    it("nobody predicts on Sepolia: ten predictions were ever counted, the last in round 20757, and no PredictionMade in the last four rounds", async function () {
      const counted = (await countedRounds()).filter(([, n]) => n !== 0);
      expect(counted.map(([r]) => r).at(-1)).to.equal(LAST_PREDICTED);
      expect(counted.reduce((sum, [, n]) => sum + n, 0)).to.equal(10);
      kept.rounds = [...counted.map(([r]) => r), R];

      // The engine's own logs, 50,000 blocks a call; 2,000,000 blocks is over four rounds at 0.2 s a block.
      const head = await ethers.provider.getBlockNumber();
      const first = head - 2_000_000;
      expect((await ethers.provider.getBlock(first)).timestamp).to.be.lt((R - 3) * DAY);
      const topics = [engine.interface.getEvent("PredictionMade").topicHash];
      const made = [];
      for (let at = first; at <= head; at += 50_000) {
        made.push(...await ethers.provider.getLogs({ address: A.engine, topics, fromBlock: at, toBlock: Math.min(at + 49_999, head) }));
      }
      expect(made).to.have.length(0);
      say("predictions counted, by round", counted.map(([r, n]) => `${r}: ${n}`).join(", "));
      say(`PredictionMade in rounds ${R - 3} to ${R}`, made.length);
    });

    it("six predictions made under the old code are unscored: five by three predicting wallets in rounds 20755 to 20757, and one a staked wallet made before it staked", async function () {
      const unscored = [];
      for (const wallet of [...STAKERS, PREDICTOR, WRONG, PREDICTOR2]) {
        for (const round of kept.rounds) {
          const p = await engine.predictions(wallet, GAME, round);
          if (p.direction !== 0n && !p.scored) unscored.push(`${wallet} ${round}`);
        }
      }
      expect(unscored).to.deep.equal([
        `${STAKER} 20752`, `${PREDICTOR} 20756`, `${PREDICTOR} 20757`, `${WRONG} 20755`, `${WRONG} 20756`, `${PREDICTOR2} 20756`,
      ]);
      for (const wallet of STAKES.flat()) expect(await rewards.unclaimedRewards(wallet)).to.equal(0);
    });

    it("under the old code today: one call reports the emission of every round since 20758, the largest predictor's round-20756 prediction settles as right, and its staker is owed for it", async function () {
      const snap = await takeSnapshot();
      pre.accrued = await token.generalAccrued();
      const receipt = await (await hub.syncEmission()).wait();
      const [banked] = logs(receipt, hub, "MerkleReserveBanked");
      expect(banked.args.fromRound).to.equal(20758);
      expect(banked.args.throughRoundExclusive).to.equal(R + 1);
      old.accrued = await token.generalAccrued();
      old.emission = String(await hub.emission());
      expect(old.accrued).to.be.gt(pre.accrued);

      const settled = await settle(PREDICTOR);
      expect(settled.scored).to.have.length(1);
      expect(settled.scored[0]).to.match(/^round 20756: right, streak 4,/);
      expect(logs(settled.receipt, engine, "PredictionVoided").map((l) => l.args.round)).to.deep.equal([20757n]);
      // The predictor set its fee to nothing: the whole reward is its staker's.
      expect(settled.split[0]).to.match(/^round 20756: 0 to the predictor, /);
      old.settled = settled;
      old.owed = await hub.connect(await as(STAKER))["claim()"].staticCall();
      expect(old.owed).to.be.gt(0);
      expect(await hub.connect(await as(PREDICTOR))["claim()"].staticCall()).to.equal(0);
      await snap.restore();
      say("rounds of emission unreported; reported by one call", `${R + 1 - 20758}; ${fmt(old.accrued - pre.accrued)} SATORI`);
      say("the old code's settle of the pending prediction", `${settled.scored[0]}; its staker owed ${fmt(old.owed)}`);
    });
  });

  describe("the script's pre-flight on Sepolia as it stands", function () {
    it("the public RPC has pruned the blocks the deployment began in: with nothing kept the lock list cannot be drawn, nor the six checks that read it", async function () {
      if (!pruned) this.skip();     // an RPC that serves the token's logs from its deployment block
      expect(pruned).to.be.gt(book.deploymentBlock);
      // Needs: an RPC that serves the token's logs from block 50,459,587 (sepolia.base.org does, at LOG_PAGE=200), or the scan kept here copied to cache/lock-free/.
      const flight = await lockFree.preflight(await lockFree.context(book, { cacheDir: path.join(KEPT, "nothing-kept") }), next);
      expect(failed(flight)).to.deep.equal([ONE_SAFE, FIVE_CALLS, ...LOCK_LIST]);
      expect(found(flight, LOCK_LIST[0])).to.match(/pruned history unavailable/);
      say("blocks pruned by the fork's RPC", `before ${pruned}; the deployment is at ${book.deploymentBlock}`);
    });

    it("four of the five staked wallets were locked in the pruned blocks and never since: a list drawn from the blocks the RPC still has would leave them locked", async function () {
      if (!pruned) this.skip();
      // The kept scan runs on to the finalized block; a pinned fork is judged on its own blocks.
      const fork = Number(process.env.FORK_BLOCK || Infinity);
      const locked = (when) => new Set(scan.logs.filter((l) => when(l.blockNumber)).map((l) => TOKEN.parseLog(l).args.user));
      const [early, since] = [locked((b) => b < pruned), locked((b) => b >= pruned && b <= fork)];
      // The RPC's pruning moves on: on 2026-11-29 it still had the fifth wallet's lock, by 12-03 no longer.
      expect(STAKERS.filter((w) => early.has(w) && !since.has(w))).to.include.members(STAKERS.slice(0, 4));
      expect(STAKERS.filter((w) => since.has(w)).every((w) => w === STAKER2)).to.equal(true);
      expect(early.has(STAKER2) || since.has(STAKER2)).to.equal(true);
    });

    it("with those logs kept, every check passes but the two that want one Safe to hold both authorities", async function () {
      // Needs: the Safe to hold the wiring authority (route (b) below).
      const flight = await lockFree.preflight(await ctx(), next);
      sayChecks("the pre-flight on Sepolia as it stands, the pruned logs kept", flight.results);
      expect(flight.results).to.have.length(21);
      expect(failed(flight)).to.deep.equal([ONE_SAFE, FIVE_CALLS]);
      expect(found(flight, ONE_SAFE)).to.equal(`the token's wiring authority is not its upgrade authority ${safeAddress}`);
      // The three upgradeTo pass from the Safe; the fourth call is the first it may not send.
      expect(found(flight, FIVE_CALLS)).to.equal(`token.setHook(${next.controller}): Unauthorized`);
      expect(flight.before).to.deep.equal({ controller: A.hub, hook: A.hub, ...live });
      expect(flight.locked).to.deep.equal(STAKERS.map((wallet) => ({ wallet, lane: 0, until: INDEFINITE })));
      kept.flight = flight;
    });

    it("so planCutover builds nothing: no transaction for the Safe, and no record for VERIFY or ROLLBACK to read", async function () {
      const plan = await lockFree.planCutover(await ctx(), next);
      expect(failed(plan)).to.deep.equal([ONE_SAFE, FIVE_CALLS]);
      expect(plan.tx).to.equal(undefined);
      expect(plan.calls).to.equal(undefined);
      expect(plan.record).to.equal(undefined);
    });
  });

  describe("route (a): the authorities as they stand, the Safe's transaction and then the wiring key's", function () {
    let snap, staker, predictor, holder, key, recordA;

    // What holds from the Safe's transaction until the wiring key's second call.
    async function nothingMintsOrMarks() {
      await expect(registry.updateValues.staticCall([STREAM])).to.be.revertedWithoutReason();
      await expect(hub.syncEmission.staticCall()).to.be.revertedWithoutReason();
      await expect(engine.connect(predictor).predictMultipleWithPayloads.staticCall([{ gameId: GAME, payload: UP }]))
        .to.be.revertedWithCustomError(hub, "Unauthorized");
      await expect(hub.connect(c.N).delegatePredictionPower.staticCall(c.P.address)).to.be.revertedWithCustomError(hub, "Unauthorized");
      await expect(token.connect(staker).transfer.staticCall(c.anyone.address, 1n)).to.be.revertedWithCustomError(token, "Locked");
      await expect(controller.unlock.staticCall(STAKER)).to.be.revertedWithCustomError(token, "Unauthorized");
      await hub.connect(staker).delegatePredictionPower.staticCall(ethers.ZeroAddress);     // a staked wallet may still unstake
      await token.connect(holder).transfer.staticCall(c.anyone.address, 1n);                // and a wallet not marked sends as ever
    }

    // 1 SATORI to a staked wallet: whether rewards recorded it, and if not whose event says so.
    async function sendToStaked() {
      const receipt = await (await send(holder, STAKER, E(1))).wait();
      return {
        recorded: logs(receipt, rewards, "DelegatePowerSynced").length,
        tokenSaysFailed: logs(receipt, token, "TransferHookFailed").length,
        controllerSaysFailed: logs(receipt, controller, "TransferHookFailed").length,
      };
    }

    before(async function () {
      snap = await takeSnapshot();
      [staker, predictor, holder, key] = [await as(STAKER), await as(PREDICTOR), await as(HOLDER), await as(wiringKey)];
      const upgrades = lockFree.cutoverCalls(A, next, []).slice(0, 3);
      expect(upgrades.map((x) => x.label.split("(")[0])).to.deep.equal(["engine.upgradeTo", "rewards.upgradeTo", "hub.upgradeTo"]);
      kept.upgrades = upgrades;
    });

    after(async function () {
      await snap.restore();
    });

    it("a staker owed rewards cannot claim them between the Safe's transaction and the wiring key's", async function () {
      const inner = await takeSnapshot();
      await settle(PREDICTOR);                                  // under the old code, as anyone may today
      expect(await hub.connect(staker)["claim()"].staticCall()).to.equal(old.owed);
      await oneTransaction(await lockFree.safeTransaction(await ctx(), kept.upgrades));
      await expect(hub.connect(staker)["claim()"].staticCall()).to.be.revertedWithCustomError(hub, "Unauthorized");
      await inner.restore();
    });

    it("the Safe sends the three upgradeTo as ONE Safe transaction through Safe 1.4.1's MultiSendCallOnly, a batch the test builds from the script's calls since the script builds none", async function () {
      const tx = await lockFree.safeTransaction(await ctx(), kept.upgrades);
      expect(tx.to).to.equal(lockFree.MULTISEND_CALL_ONLY["1.4.1"].address);
      expect(tx.operation).to.equal(1);
      const receipt = await oneTransaction(tx);
      expect(await implementations()).to.deep.equal([next.engineImpl, next.rewardsImpl, next.hubImpl]);
      for (const proxy of [engine, rewards, hub]) expect(logs(receipt, proxy, "Upgraded")).to.have.length(1);
      expect(await token.controller()).to.equal(A.hub);
      expect(await token.hook()).to.equal(A.hub);
      say("route (a): the Safe's three upgradeTo, gas", receipt.gasUsed);
    });

    it("until the wiring key acts, the new code cannot reach the token: no value reaches the registry, no emission is reported, nobody predicts or stakes, and the staked stay locked", async function () {
      // With users on the chain this gap costs them every prediction, stake and claim tried in
      // it, and leaves any transfer to a staked wallet unrecorded (next). Nobody has predicted on
      // Sepolia since round 20757.
      await nothingMintsOrMarks();
    });

    it("in that gap a transfer to a staked wallet goes through unrecorded, and stays so once the cutover is complete: the next round its predictor still does not count it", async function () {
      const inner = await takeSnapshot();
      const [had, counted] = [await token.balanceOf(STAKER), await power(PREDICTOR)];
      expect(await sendToStaked()).to.deep.equal({ recorded: 0, tokenSaysFailed: 1, controllerSaysFailed: 0 });
      await token.connect(key).setHook(next.controller);
      await token.connect(key).setController(next.controller);
      await controller.unlock(STAKER);
      await clock(R1, 0, 1);
      expect(await token.balanceOf(STAKER)).to.equal(had + E(1));
      expect(await power(PREDICTOR)).to.equal(counted);
      // Sent once both pointers are set, the same transfer is recorded.
      expect(await sendToStaked()).to.deep.equal({ recorded: 1, tokenSaysFailed: 0, controllerSaysFailed: 0 });
      await inner.restore();
    });

    it("the wiring key sends setHook: nothing changes for a wallet, but the unrecorded transfer is now reported by SatoriController", async function () {
      const receipt = await (await token.connect(key).setHook(next.controller)).wait();
      expect(logs(receipt, token, "HookSet").map((l) => l.args[0])).to.deep.equal([next.controller]);
      expect(await token.hook()).to.equal(next.controller);
      expect(await token.controller()).to.equal(A.hub);
      await nothingMintsOrMarks();
      const inner = await takeSnapshot();
      expect(await sendToStaked()).to.deep.equal({ recorded: 0, tokenSaysFailed: 0, controllerSaysFailed: 1 });
      await inner.restore();
    });

    it("the wiring key sends setController: values, emission, predictions and stakes work again, and the five staked wallets stay locked until their unlocks are sent, which anyone may", async function () {
      const receipt = await (await token.connect(key).setController(next.controller)).wait();
      expect(logs(receipt, token, "ControllerSet").map((l) => l.args[0])).to.deep.equal([next.controller]);
      expect(await token.controller()).to.equal(next.controller);

      await registry.updateValues.staticCall([STREAM]);
      await hub.syncEmission.staticCall();
      await engine.connect(predictor).predictMultipleWithPayloads.staticCall([{ gameId: GAME, payload: UP }]);
      await hub.connect(c.N).delegatePredictionPower.staticCall(c.P.address);
      for (const wallet of STAKERS) {
        expect(await lockOf(wallet)).to.equal(INDEFINITE);
        await expect(sim(token).transfer.staticCall(c.anyone.address, 1n, from(wallet))).to.be.revertedWithCustomError(token, "Locked");
      }
      for (const wallet of STAKERS) await controller.connect(c.anyone).unlock(wallet);
      for (const wallet of STAKERS) {
        expect(await token.transferLockedUntil(wallet)).to.equal(0);
        await sim(token).transfer.staticCall(c.anyone.address, 1n, from(wallet));
      }
    });

    it("VERIFY, given the record a plan would have left, finds the cutover whole but for a claim to try: nobody on Sepolia is owed anything until a pending prediction is settled", async function () {
      // Needs: before VERIFY=1, anyone sends registry.updateValues([1]) and engine.settlePrediction(PREDICTOR, 1).
      recordA = { chainId: book.chainId, block: await ethers.provider.getBlockNumber(), round: R, safe: safeAddress,
        before: kept.flight.before, after: { ...next }, unlocks: kept.flight.locked };
      const seen = await lockFree.verifyCutover(await ctx(), recordA);
      expect(failed(seen)).to.deep.equal([CLAIMS_PAID]);
      expect(found(seen, CLAIMS_PAID)).to.equal("no wallet among them has anything to claim: the mint was not tried");
      expect(seen.locked).to.deep.equal([]);

      await settle(PREDICTOR);
      const again = await lockFree.verifyCutover(await ctx(), recordA);
      expect(failed(again)).to.deep.equal([]);
      expect(await hub.connect(staker)["claim()"].staticCall()).to.equal(old.owed);
    });

    it("ROLLBACK is refused after this route: its batch is the Safe's alone, and the Safe may not set the token's controller", async function () {
      // Needs: the Safe to take the wiring authority (it is root), as route (b) does before the cutover.
      let refusal;
      try { await lockFree.planRollback(await ctx(), recordA); } catch (e) { refusal = e.message; }
      expect(refusal).to.equal(`the token's wiring authority is not its upgrade authority ${safeAddress}`);
    });
  });

  describe("route (b): the Safe takes the wiring authority, then the script's cutover unchanged", function () {
    const handover = () => call(`token.setWiringAuthority(${safeAddress})`, A.token, token.interface.encodeFunctionData("setWiringAuthority", [safeAddress]));

    it("the handover can ride in the cutover's own Safe transaction: taking the wiring authority, the five calls and the unlocks as ONE, which the script does not build", async function () {
      // Needs: the pre-flight to accept a wiring authority its root Safe takes in the batch's first call.
      const snap = await takeSnapshot();
      const tx = await lockFree.safeTransaction(await ctx(), [handover(), ...lockFree.cutoverCalls(A, next, STAKERS)]);
      await oneTransaction(tx);
      expect(await token.wiringAuthority()).to.equal(safeAddress);
      expect(await implementations()).to.deep.equal([next.engineImpl, next.rewardsImpl, next.hubImpl]);
      expect(await token.controller()).to.equal(next.controller);
      expect(await token.hook()).to.equal(next.controller);
      for (const wallet of STAKERS) expect(await token.transferLockedUntil(wallet)).to.equal(0);
      await snap.restore();
    });

    it("the Safe, as root, takes the wiring authority in one Safe transaction; the key can then set neither pointer", async function () {
      const receipt = await oneTransaction(await lockFree.safeTransaction(await ctx(), [handover()]));
      expect(await token.wiringAuthority()).to.equal(safeAddress);
      expect(logs(receipt, token, "AuthoritySet").map((l) => [l.args.slot, l.args.oldHolder, l.args.newHolder])).to.deep.equal([["wiring", wiringKey, safeAddress]]);
      for (const set of ["setHook", "setController"]) {
        await expect(sim(token)[set].staticCall(next.controller, from(wiringKey))).to.be.revertedWithCustomError(token, "Unauthorized");
      }
      expect(await token.appointAuthority()).to.equal(wiringKey);       // the key keeps appoint
    });

    it("the pre-flight then passes whole and the cutover is ONE Safe transaction as on Base: three upgrades, the hook, the controller and the five unlocks, with nothing moved before it", async function () {
      const plan = await lockFree.planCutover(await ctx(), next);
      sayChecks("the pre-flight once the Safe holds the wiring authority", plan.results.filter((r) => [ONE_SAFE, FIVE_CALLS].includes(r.name)));
      expect(plan.results).to.have.length(21);
      expect(failed(plan)).to.deep.equal([]);
      record = JSON.parse(JSON.stringify(plan.record));           // as the rollback will read it from its file
      expect(record.unlocks).to.deep.equal(STAKERS.map((wallet) => ({ wallet, lane: 0, until: INDEFINITE })));
      expect(plan.calls.map((x) => x.label.split("(")[0])).to.deep.equal([
        "engine.upgradeTo", "rewards.upgradeTo", "hub.upgradeTo", "token.setHook", "token.setController",
        ...STAKERS.map(() => "controller.unlock"),
      ]);
      // The file the owners import holds the same calls, and batched they are this transaction.
      const file = txBuilderBatch({ chainId: book.chainId, safe: safeAddress, name: "rehearsal", calls: plan.calls });
      expect(encodeMultiSend(file.transactions)).to.equal(plan.tx.data);
      expect(plan.tx.to).to.equal(lockFree.MULTISEND_CALL_ONLY["1.4.1"].address);
      expect(plan.tx.operation).to.equal(1);
      expect(plan.tx.nonce).to.equal(Number(await safe.nonce()));

      // After the list is drawn and before the Safe executes, one more wallet stakes under the live code.
      await send(await as(HOLDER), c.late, E(1));
      await stake(c.late, c.Q);
      expect(await lockOf(c.late)).to.equal(INDEFINITE);
      expect(await implementations()).to.deep.equal([live.engineImpl, live.rewardsImpl, live.hubImpl]);
      expect(await token.generalAccrued()).to.equal(pre.accrued);

      kept.wallets = [...STAKES.flat(), HOLDER, safeAddress, wiringKey, c.late.address, c.Q.address];
      pre.stored = await stored(kept.wallets, kept.rounds);
      pre.powers = await Promise.all(STAKES.flat().map((w) => power(w)));
      pre.holderPower = await power(HOLDER);

      const receipt = await oneTransaction(plan.tx);
      kept.cutoverGas = receipt.gasUsed;

      // The effects, each from that one receipt and from the chain.
      expect(await implementations()).to.deep.equal([next.engineImpl, next.rewardsImpl, next.hubImpl]);
      expect(await token.controller()).to.equal(next.controller);
      expect(await token.hook()).to.equal(next.controller);
      for (const proxy of [engine, rewards, hub]) expect(logs(receipt, proxy, "Upgraded")).to.have.length(1);
      expect(logs(receipt, token, "HookSet").map((l) => l.args[0])).to.deep.equal([next.controller]);
      expect(logs(receipt, token, "ControllerSet").map((l) => l.args[0])).to.deep.equal([next.controller]);
      expect(logs(receipt, token, "LockSet").map((l) => [l.args.user, Number(l.args.lane), Number(l.args.untilRound)]))
        .to.deep.equal(STAKERS.map((wallet) => [wallet, 0, 0]));
      for (const wallet of STAKERS) expect(await token.transferLockedUntil(wallet)).to.equal(0);
      say("the cutover transaction", `${plan.calls.length} calls: 3 upgradeTo, setHook, setController, ${record.unlocks.length} unlocks`);
      say("  its data; its gas", `${ethers.dataLength(plan.tx.data)} bytes; ${receipt.gasUsed}`);
    });

    it("every value the old code stored reads the same after the cutover: each view of the token, hub, engine and rewards, and the three proxies' own slots", async function () {
      const now = await stored(kept.wallets, kept.rounds);
      const moved = Object.keys(pre.stored.out).filter((k) => now.out[k] !== pre.stored.out[k]);
      expect(moved).to.deep.equal([]);
      expect(pre.stored.views).to.be.gt(400);
      expect(await Promise.all(STAKES.flat().map((w) => power(w)))).to.deep.equal(pre.powers);
      say("stored values the same after the cutover", `${pre.stored.views} views, ${pre.stored.slots} slots`);
      say("  views only the new code answers", [...new Set(Object.keys(now.out).filter((k) => !(k in pre.stored.out)).map((k) => k.split(" ")[0]))].join(", ") || "none");
    });

    it("a holder that never staked or predicted counted its whole balance as power under the old code, and counts nothing under the new until the round after its first prediction", async function () {
      expect(pre.holderPower).to.equal(await token.balanceOf(HOLDER)).and.be.gt(0);
      expect(await power(HOLDER)).to.equal(0);
    });

    it("VERIFY right after finds the wallet staked since the list was drawn, and no claim to try: nobody on Sepolia is owed anything", async function () {
      const seen = await lockFree.verifyCutover(await ctx(), record);
      sayChecks("VERIFY right after the cutover", seen.results);
      expect(failed(seen)).to.deep.equal([NONE_LOCKED, CLAIMS_PAID]);
      expect(seen.locked).to.deep.equal([c.late.address]);
      expect(seen.calls.map((x) => x.label)).to.deep.equal([`controller.unlock(${c.late.address})`]);
      for (const x of seen.calls) await c.anyone.sendTransaction({ to: x.to, data: x.data });
      expect(await token.transferLockedUntil(c.late.address)).to.equal(0);
      expect(failed(await lockFree.verifyCutover(await ctx(), record))).to.deep.equal([CLAIMS_PAID]);
    });

    it("rolled back in the round of the cutover, every lock it cleared is back as it was, and the late staker's", async function () {
      const snap = await takeSnapshot();
      const back = await lockFree.planRollback(await ctx(), record);
      await oneTransaction(back.tx);
      expect(await implementations()).to.deep.equal([live.engineImpl, live.rewardsImpl, live.hubImpl]);
      const byWallet = (x, y) => (x.wallet < y.wallet ? -1 : 1);
      const drawn = await lockFree.lockList(await ctx());
      expect(drawn.locked.sort(byWallet))
        .to.deep.equal([...record.unlocks, { wallet: c.late.address, lane: 0, until: INDEFINITE }].sort(byWallet));
      await snap.restore();
    });
  });

  describe("after the cutover, Sepolia's own wallets", function () {
    it("the rounds of emission nobody reported are reported in one call, through SatoriController, to the wei the old code would have reported", async function () {
      expect(await token.generalAccrued()).to.equal(pre.accrued);
      await hub.syncEmission();
      expect(await token.generalAccrued()).to.equal(old.accrued);
      expect(String(await hub.emission())).to.equal(old.emission);
    });

    it("a prediction made before the cutover settles after it and is paid what the old code would have paid: right, streak 4, the whole reward to its staker", async function () {
      const settled = await settle(PREDICTOR);
      expect(settled.scored).to.deep.equal(old.settled.scored);
      expect(settled.split).to.deep.equal(old.settled.split);
      expect(logs(settled.receipt, engine, "PredictionVoided").map((l) => l.args.round)).to.deep.equal([20757n]);
      expect(await hub.connect(await as(STAKER))["claim()"].staticCall()).to.equal(old.owed);

      // The other two wallets with a prediction of round 20756: one right on a first prediction's weight, one wrong.
      expect((await settle(PREDICTOR2)).scored[0]).to.match(/^round 20756: right, streak 1,/);
      expect((await settle(WRONG)).scored).to.deep.equal(["round 20755: wrong, streak 0, weight 0", "round 20756: wrong, streak 0, weight 0"]);
      say("the pending prediction settled under the new code", `${settled.scored[0]}; its staker owed ${fmt(old.owed)}`);
    });

    it("VERIFY then passes whole: the claims that mint are the two stakers' whose predictors were right", async function () {
      const seen = await lockFree.verifyCutover(await ctx(), record);
      sayChecks("VERIFY once the late staker is unlocked and the pending predictions are settled", seen.results);
      expect(failed(seen)).to.deep.equal([]);
      expect(found(seen, CLAIMS_PAID)).to.equal("10 claims, 2 that mint");
      expect(seen.locked).to.deep.equal([]);
      const round = await token.getCurrentRound();
      const drawn = await lockFree.lockList(await ctx());
      expect(drawn.locked).to.deep.equal([]);
      for (const wallet of drawn.wallets.keys()) expect(await token.transferLockedUntil(wallet)).to.satisfy((until) => until === 0n || until < round);
    });

    it("a staker that was locked sends while staked, and its predictor's power follows at once", async function () {
      const counted = await power(PREDICTOR);
      await send(await as(STAKER), c.rich, E(40));
      expect(await stakedTo(STAKER)).to.equal(PREDICTOR);
      expect(await power(PREDICTOR)).to.equal(counted - E(40));
      say("a staked wallet sent 40 while staked: its predictor's power", `${fmt(counted)} -> ${fmt(await power(PREDICTOR))}`);
      for (const [who, amount] of [["N", 10], ["M", 5], ["W", 3], ["X", 10], ["F", 3], ["G", 2]]) await send(c.rich, c[who], E(amount));
    });

    it("the staker is paid for the prediction made before the cutover: it claims to its own wallet while staked, and the receipt counts for its predictor from the next round", async function () {
      const [had, counted] = [await token.balanceOf(STAKER), await power(PREDICTOR)];
      await hub.connect(await as(STAKER))["claim()"]();
      expect(await token.balanceOf(STAKER)).to.equal(had + old.owed);
      expect(await power(PREDICTOR)).to.equal(counted);
      kept.predictorNext = counted + old.owed;
      say("the staker claimed what the pre-cutover prediction earned", `${fmt(old.owed)} SATORI`);
    });

    it("a predictor predicts on its staked-in power: the prediction marks it, and no lock is set", async function () {
      const held = await lockOf(PREDICTOR);                   // its lock of round 20757, long over
      const [made] = await predict(await as(PREDICTOR));
      expect(made.predictionPower).to.equal(await power(PREDICTOR)).and.equal(await token.balanceOf(STAKER) - old.owed);
      expect(await token.hasParticipated(PREDICTOR)).to.equal(true);
      expect(await lockOf(PREDICTOR)).to.equal(held).and.be.lt(R);
      say("a live predictor predicted on its staked-in power", fmt(made.predictionPower));
    });

    it("a new wallet stakes in one transaction, with no step before it and no lock after; a wallet's first prediction marks it and counts nothing that round", async function () {
      expect(await token.hasParticipated(c.N.address)).to.equal(false);
      await stake(c.N, c.P);
      expect(await stakedTo(c.N)).to.equal(c.P.address);
      expect(await token.hasParticipated(c.N.address)).to.equal(true);
      expect(await token.transferLockedUntil(c.N.address)).to.equal(0);
      expect(await power(c.P)).to.equal(0);                       // it counts from the next round

      for (const who of [c.M, c.W, c.X]) {
        const [made] = await predict(who);
        expect(made.predictionPower).to.equal(0);
        expect(await token.hasParticipated(who.address)).to.equal(true);
        expect(await token.transferLockedUntil(who.address)).to.equal(0);
      }
    });

    it("the next round: emission is reported, the new stake and the staker's claim count, and wallets predict with their own tokens", async function () {
      await clock(R1, 0, 1);
      const accrued = await token.generalAccrued();
      await hub.syncEmission();
      expect(await token.generalAccrued()).to.be.gt(accrued);
      say("a round's emission reported the next round", `+${fmt((await token.generalAccrued()) - accrued)} SATORI`);

      expect(await power(c.P)).to.equal(E(10));
      expect(await power(PREDICTOR)).to.equal(kept.predictorNext).and.equal(await token.balanceOf(STAKER));

      // The Sentiment game pays one side against the other on what the rest did after a call:
      // M's UP is followed by 3 DOWN and 10 UP, so M is right, W wrong, and X, with nothing after it, void.
      for (const [who, payload, own] of [[c.M, UP, 5], [c.W, DOWN, 3], [c.X, UP, 10]]) {
        const [made] = await predict(who, payload);
        expect(made.predictionPower).to.equal(E(own));
        expect(await token.transferLockedUntil(who.address)).to.equal(0);
      }
    });

    it("two rounds on: a prediction made with a wallet's own tokens is right and paid; the wallet claims to itself and its power is unchanged", async function () {
      await clock(R2, 0, 5);
      const settled = await settle(c.M);
      expect(settled.scored.at(-1)).to.match(new RegExp(`^round ${R1}: right, streak 2,`));
      const owed = await rewards.unclaimedRewards(c.M.address);
      expect(owed).to.be.gt(0);
      expect((await settle(c.W)).scored.at(-1)).to.match(new RegExp(`^round ${R1}: wrong,`));
      expect(logs((await settle(c.X)).receipt, engine, "PredictionVoided").map((l) => l.args.round)).to.deep.equal([BigInt(R1)]);

      const [had, before] = [await token.balanceOf(c.M.address), await power(c.M)];
      expect(before).to.equal(had + owed);
      await hub.connect(c.M)["claim()"]();
      const claimed = (await token.balanceOf(c.M.address)) - had;
      expect(claimed).to.be.gt(0);
      expect(claimed + (await rewards.unclaimedRewards(c.M.address))).to.equal(owed);
      expect(await power(c.M)).to.equal(before);
      say("a wallet claimed to itself: its power before and after", `${fmt(before)} = ${fmt(await power(c.M))} (claimed ${fmt(claimed)})`);
    });
  });

  describe("the way back", function () {
    it("the rollback is ONE Safe transaction: the three upgrades back, the Safe's locks, the controller and the hook back; no staked wallet can send, nor one that predicted or unstaked this round", async function () {
      // This round under the new code: W predicts and a live staker unstakes, both free of any lock.
      await predict(c.W);
      await unstake(await as(STAKER2));
      for (const w of [c.W.address, STAKER2, STAKER, c.N.address]) expect(await token.transferLockedUntil(w)).to.equal(0);

      const back = await lockFree.planRollback(await ctx(), record);
      const stillStaked = [...STAKERS.filter((w) => w !== STAKER2), c.late.address, c.N.address];
      const lockAt = (until) => back.locks.filter((l) => l.until === until).map((l) => l.wallet).sort();
      expect(lockAt(INDEFINITE)).to.deep.equal([...stillStaked].sort());
      expect(lockAt(R3)).to.deep.equal([c.W.address, STAKER2].sort());
      expect(back.locks.every((l) => l.lane === 0)).to.equal(true);
      expect(back.locks).to.have.length(stillStaked.length + 2);
      expect(back.calls.map((x) => x.label.split("(")[0])).to.deep.equal([
        "engine.upgradeTo", "rewards.upgradeTo", "hub.upgradeTo", "token.setController",
        ...back.locks.map(() => "token.setLock"), "token.setController", "token.setHook",
      ]);

      const receipt = await oneTransaction(back.tx);
      expect(await implementations()).to.deep.equal([live.engineImpl, live.rewardsImpl, live.hubImpl]);
      expect(await token.controller()).to.equal(A.hub);
      expect(await token.hook()).to.equal(A.hub);
      expect(logs(receipt, token, "ControllerSet").map((l) => l.args[0])).to.deep.equal([safeAddress, A.hub]);
      expect(logs(receipt, token, "LockSet")).to.have.length(back.locks.length);

      for (const w of stillStaked) {
        expect(await lockOf(w)).to.equal(INDEFINITE);
        expect(await stakedTo(w)).to.not.equal(ethers.ZeroAddress);
        await expect(sim(token).transfer.staticCall(c.rich.address, 1n, from(w))).to.be.revertedWithCustomError(token, "Locked");
      }
      for (const w of [c.W.address, STAKER2]) {
        expect(await lockOf(w)).to.equal(R3);
        await expect(send(await as(w), c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");
      }
      await expect(engine.connect(await as(STAKER2)).predictMultipleWithPayloads([{ gameId: GAME, payload: UP }]))
        .to.be.revertedWithCustomError(engine, "Locked");
      await expect(engine.stillBalance(c.N.address)).to.be.reverted;      // the new engine's view is gone
      // The wiring authority stays with the Safe: handing it back to the key is the root's one call.
      expect(await token.wiringAuthority()).to.equal(safeAddress);

      say("the rollback transaction", `${back.calls.length} calls: 3 upgradeTo, setController(Safe), ${back.locks.length} setLock ` +
        `(${lockAt(INDEFINITE).length} indefinite, ${lockAt(R3).length} for the round), setController(hub), setHook(hub)`);
      say("gas: the cutover; the rollback", `${kept.cutoverGas}; ${receipt.gasUsed}`);
    });

    it("under the old code again a fresh wallet's round is ordinary: predicting locks it through the next round, staking locks and marks, unstaking locks for a round and unmarks, emission is reported", async function () {
      const [made] = await predict(c.F);
      expect(made.predictionPower).to.equal(E(3));                        // counted at once, as before
      expect(await lockOf(c.F)).to.equal(R3);
      expect(await token.hasParticipated(c.F.address)).to.equal(false);
      await expect(send(c.F, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");

      await clock(R3, 0, 1);
      const accrued = await token.generalAccrued();
      await hub.syncEmission();
      expect(await token.generalAccrued()).to.be.gt(accrued);
      await expect(send(c.F, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");

      await stake(c.G, c.F);
      expect(await lockOf(c.G)).to.equal(INDEFINITE);
      expect(await token.hasParticipated(c.G.address)).to.equal(true);
      expect(await power(c.F)).to.equal(E(5));
      await expect(send(c.G, c.rich, E(1))).to.be.revertedWithCustomError(token, "Locked");
      await unstake(c.G);
      expect(await lockOf(c.G)).to.equal(R3 + 1);
      expect(await token.hasParticipated(c.G.address)).to.equal(false);
      expect(await power(c.F)).to.equal(E(3));
      await expect(engine.connect(c.G).predictMultipleWithPayloads([{ gameId: GAME, payload: UP }]))
        .to.be.revertedWithCustomError(engine, "Locked");
    });
  });
});
