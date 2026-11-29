// One-off: deploys the four contracts the lock-free cutover puts in place
// (docs/issues/lock-options.md, "What was built"): the engine, rewards and hub implementations
// and SatoriController, each built against the deployment's own addresses.
//
//   [EXECUTE=1] npx hardhat run scripts/deploy-lock-free.js --network baseSepolia
//
// It changes nothing that is live: no proxy runs these and no pointer names the controller
// until the Safe sends scripts/upgrade-lock-free.js's batch, whose pre-flight checks all four.
// Without EXECUTE it prints the plan. One already deployed is kept when its name is given
// (ENGINE_IMPL, REWARDS_IMPL, HUB_IMPL, CONTROLLER), so a run that stopped part way goes on.
// Each implementation's storage layout is recorded in the address book under its address, as
// deploy-impl.js records one: the next upgrade is checked against it (check-upgrade-safety.js).
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;
const { requireChain } = require("./chain-guard");
const { waitForCode } = require("./live-reads-lib");
const { layoutOf, TRACKED } = require("./storage-layout-lib");

async function main() {
  if (hre.network.name !== "hardhat" && process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("NODE_TLS_REJECT_UNAUTHORIZED=0 is set: unset it, the RPC's certificate must be checked");
  }
  const bookPath = process.env.ADDRESS_BOOK || path.join(__dirname, "..", "deployments", `${hre.network.name}.json`);
  const book = JSON.parse(fs.readFileSync(bookPath, "utf8"));
  const A = book.addresses;
  await requireChain(ethers.provider, book);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("no deployer: PRIVATE_KEY is not set");
  const rewards = await ethers.getContractAt("SatoriRewards", A.rewards);

  // The constructor arguments the live implementations were given, read from the deployment.
  const four = [
    ["ENGINE_IMPL", "SatoriEngine", []],
    ["REWARDS_IMPL", "SatoriRewards", [A.voting, await rewards.admin(), await rewards.marketingFeeRecipient()]],
    ["HUB_IMPL", "SatoriHub", [A.token, A.engine, A.voting, A.rewards, A.registry, A.games, A.bounties]],
    ["CONTROLLER", "SatoriController", [A.token, A.hub]],
  ];
  console.log(`\n  ${book.network}, deployer ${deployer.address}, ${ethers.formatEther(await ethers.provider.getBalance(deployer.address))} ETH\n`);
  const out = [];
  for (const [key, name, args] of four) {
    let address = process.env[key];
    if (address) {
      console.log(`  ${name} kept at ${address}`);
    } else if (!process.env.EXECUTE) {
      console.log(`  would deploy ${name}(${args.join(", ")})`);
      continue;
    } else {
      const contract = await (await ethers.getContractFactory(name, deployer)).deploy(...args);
      await contract.waitForDeployment();
      address = await contract.getAddress();
      await waitForCode(ethers.provider, address);
      console.log(`  ${name} deployed at ${address}`);
      const tracked = TRACKED.find((t) => t.endsWith(`:${name}`));
      if (tracked) {
        book.implLayouts = { ...(book.implLayouts || {}), [address.toLowerCase()]: await layoutOf(tracked) };
        fs.writeFileSync(bookPath, JSON.stringify(book, null, 2) + "\n");
      }
    }
    out.push(`${key}=${address}`);
  }
  if (out.length === four.length) console.log(`\n  for scripts/upgrade-lock-free.js:\n  ${out.join(" ")}\n`);
  else console.log("\n  plan only; set EXECUTE=1\n");
}

main().catch((e) => { console.error(`\n  ERR: ${e.message}\n`); process.exit(1); });
