# Authority map — every privileged action in the protocol

Enumerated from the contracts on 2026-09-12, not from memory. Permissionless
actions are deliberately absent: this lists only what someone needs a ROLE to
do. If a call is not here, anybody can make it.

Written as the reference input to the DAO design (`humble.md` §4). The DAO model
under discussion is *the DAO appoints and recalls authorities, and holds only a
lever or two directly* — so the first question any of it has to answer is
"which authorities exist, and what is the worst each can do?" That is this file.

> Keep this current. It is the kind of document that is worth nothing the moment
> it lags the code, and the code is the authority over it.

---

## 1. The token's five authority slots

**`token.governor` no longer exists.** It was one address gating every
proxy upgrade, and all three token pointers — several unrelated jobs held by one
key. It was split on 2026-09-13 (`dao-governance.md` §10) into one slot per job,
so each can be a different Safe.

The **shape is frozen forever**: the token has no upgrade path, so the number and
boundaries of these slots can never change, only the addresses. Any one slot may
later point at a contract instead of a Safe, and that contract can subdivide
however it likes.

**Who holds them.** The constructor takes one `root_` and seeds all five slots with
it. `root_` is a constructor argument, so it is part of the token's CREATE2
address, and the same Safe is root of every copy of the token anyone deploys on
any chain. For Base's token that is Safe #2, a Safe `deploy-safe.js` made for the
deploy (`ADDRESS_ROSTER.md` §8); the deploy script refuses any other `GOVERNOR`
on Base. The Safe can be created at the same address on each chain, and nobody
can create one there with other owners (its owners and threshold are in its own
CREATE2 salt). During the deploy the root Safe lends the deploy key
`wiringAuthority` and `appointAuthority`, plus the SATORI for the one adapter
registration fee; root, upgrade, freeze and the genesis SATORI stay with it
until the handoff. Then one transaction of the root Safe moves each slot to its
holder. On Base that holder is the association's Safe (Safe #1) for all four,
and the same transaction nominated it as root, which it accepted, and sent the
genesis SATORI on (`ROOT_BALANCE_TO`): all five slots on Base are Safe #1's now,
and Safe #2 stays the constructor root of any copy on another chain.

| Slot | Holds |
|---|---|
| `rootAuthority` | assigns all four below; `setRootAuthority` (two-step) / `renounceRootAuthority` |
| `upgradeAuthority` | `upgradeTo`, `renounceUpgrade` on all eight proxies |
| `wiringAuthority` | `setController`, `setHook`, `setBridgeAuthority` (all **freezable**), `setAirdrop` (not freezable), `hub.setSatoriMerkle` |
| `appointAuthority` | `rewards.setAdmin`, `airdrop.setAirdropAuthority` (recall), `engine.setCurveOperator`, the engine's five curve dials (§4) |
| `freezeAuthority` | `freezeController` / `freezeHook` / `freezeBridgeAuthority` — one-way |

Every upgrade in the system resolves to `upgradeAuthority` —
`SatoriUUPS._upgradeGovernor()` returns `token.upgradeAuthority()` — so that one
slot is, in effect, the power to rewrite any contract except the token.

**`rootAuthority` is omnipotent in two steps.** It can point any slot at itself
and then act. The split separates *routine* power; the root is contained by its
own signers, not by the contract.

**`renounceRootAuthority` is not the old `renounceGovernor`.** It gives up only
the power to REASSIGN — the standing authorities keep working. Killing a lever is
now its own deliberate act: empty the slot that drives it. "Give up everything"
is no longer one call.

## 2. `token.pendingRootAuthority`

`acceptRootAuthority`, and nothing else. Nobody else can call it. Root is the
only two-step slot, because nothing can recall it — a mistyped address would take
the role and brick it. The other four are one-step and immediate, because they
are RECALL paths and in a compromise the priority is severing the bad holder now.

## 3. The rewards-level slots

`rewards.admin` was split on 2026-09-14, one level down from the token's governor
split and for the same reason. The job with real blast radius was carved out and
the rest stayed.

**`emissionSplitAuthority`** — `setOffchainShareBps`, the on-chain / off-chain
dial. The largest economic lever in the protocol, and it also **bounds the Merkle
root publisher**, since a published root can only ever pay out of the reserve the
dial accrued.

**`airdropAuthority`** — `loadAirdropBatch` and `finalizeAirdropLoading` — was the
second carve-out until 2026-10-07, when the airdrop moved into its own contract
(`docs/issues/airdrop-own-contract.md`). It is now a role on `SatoriAirdrop`,
seeded at construction with the deploy key and moved at handoff to `NEW_ADMIN`
(on Base the deploy key itself, so there it stayed), rotated by its
holder, recalled by `appointAuthority`, with no admin fallback. Still the only
operational power that can put tokens somewhere: until `finalizeAirdropLoading`
closes loading, it can allocate whatever remains under `AIRDROP_TOTAL_SUPPLY`
(1,100,000) to any address, claimable from that block. `loadAirdropBatch`
refuses a batch past the cap (`BudgetExceeded`), so an over-allocation never
loads. Finalize opens nothing (claims are live on load); it ends the role's power
(`airdrop-claim-at-finalize.md`; owner, 2026-10-23).

**`admin`** keeps everything else:

| Where | Action |
|---|---|
| rewards | `setCapabilities` — feature toggles; **the admin bypasses every toggle regardless** |
| rewards | `setAdmin` — rotate itself (`token.appointAuthority` can also seize it) |
| voting | `setGameApproved` — switch a game's earning on or off |
| hub | `registerAdapter`, `registerGameAdapter` — official registration, free (community registration pays a burn) |
| rewards | `setRegistrationFee`: what a community adapter's registration burns, never 0, no ceiling |
| rewards | `setOfficialRelayer`: the one relayer that may be paid a fee out of a wallet's unclaimed rewards after it predicted this round |
| engine | `setOffchainReporter`: names the key of §6 |

Those are denial or noise, not theft; splitting them further would be ceremony.

**Zero means "fall back to `admin`"** for `emissionSplitAuthority`. `SatoriRewards`
is behind a proxy, so the slot is APPENDED storage and an unset slot behaves
exactly as it did before the split — no migration step, and no window in which a
job has no holder. (`airdropAuthority` has no fallback and rejects zero.)

Both are reassigned by **their own holder or `token.appointAuthority`**, the
same shape as `setAdmin`: a holder rotates its own key without asking, and recall
reaches every office.

## 3a. `hub.emissionAuthority`

Added 2026-10-12 with the issuance-indexed emission schedule
(`docs/narratives/A_emission.md`). One lever: `setEmissionRatio(ratioWad)`, the
multiplier applied each time the hub's issuance counter crosses a threshold.
0.999708061412966511 is the default (`DEFAULT_EMISSION_RATIO`); 1.0 stops the
steps; above 1 grows the rate, clamped at 1,440 per round; under 0.001
(`MIN_EMISSION_RATIO`) reverts. A small multiplier winds emission down, and a
rate that has shrunk to 0 stays 0 until its holder sets a ratio above 1, which steps it up again from 1 wei. A change never touches the current or next round's rate.

Same shape as the rewards slots: `emissionHolder()` is the slot, or
`rewards.admin()` while it is zero; `setEmissionAuthority` is callable by the
holder or `token.appointAuthority`; one-step, no freeze.

## 4. `engine.curveOperator`

The five curve dials: `setDustFloor`, `setTopGradient`, `setBottomGradient`,
`setTopShift` and `setDustTarget`. Optional — `address(0)` means only
`appointAuthority` may tune. Appointed by `appointAuthority`, and has no other power.

## 5. `merkle.rootPublisher`

`setMerkleRoot`, plus `setRootPublisher` / `acceptRootPublisher` (two-step).

**The quietest large power in the protocol.** Publishing a root decides who is
paid off-chain, up to the accrued Merkle reserve — so it is a payout key wearing
a publishing key's name. Its blast radius is bounded by the reserve, and the
reserve is bounded by `setOffchainShareBps`, so whoever holds the dial bounds
whoever holds the root.

## 6. `engine.offchainReporter`

Its `reportOffchainPredictions` adds to the current round's prediction count,
which backs the `roundPredictionCount` view and no contract reads. Named by the
admin (`setOffchainReporter`, §3); `address(0)` disables the feature.

## 7. `marketingFeeRecipient`

Receives the 5% referral skim from every unreferred earner. Can hand itself over
via `transferMarketingFeeRecipient` / `acceptMarketingFeeRecipient` (two-step).

## 8. Per-stream: the stream provider

Sets values on their own simple streams; `setDataStreamName`; `setProvider` to
hand over. **A user role, not a protocol authority** — see the note below.

## 9. Per-game: the game authority

`setGameName`; `setGameAuthority` to hand over. Also a user role.

## 10. Bridges

- **Tier 1** — `SUPERCHAIN_BRIDGE`, a hardcoded constant. No slot can change it.
- **Tier 2** — whatever the `bridgeAuthority` registry approves. Set per chain by
  `wiringAuthority` (`setBridgeAuthority`); `freezeBridgeAuthority` closes it on
  that chain for good.

Both may `crosschainMint` / `crosschainBurn`. On Base a mint is bounded by what
has left Base, so it moves existing supply rather than creating it. A copy on
another chain has no such bound: a tier-2 bridge approved there can mint without
limit on that chain, though none of it can return to Base beyond what left. Each
copy's slots start with the same root as Base's (§1).

## 10b. Holder voting (holds authority over NOTHING)

- Lock voting went with the locks: `LockVoteGovernor` and its `proposer`, the
  hub's `voteLock` and `setVoteLockGovernor` are gone, so no role here can
  lock a voter's wallet. `hub.voteLockGovernor` is a retired storage slot:
  the getter stays, nothing sets it and no contract reads it.
- The proof governor (`HistoricalBalanceGovernor`) adds NO authority
  anywhere: propose and activate are permissionless, and finalize publishes
  an event. It appears here only to record that on purpose it does not.

## 11. `controller` and `hook`: a contract, not a person

`SatoriController`, in both slots, where the hub was: no upgrade path, no owner,
no setter, its `hub` fixed at construction. It forwards `accrueRewards`,
`rewardMint`, `markParticipated` and `unmarkParticipated` for the hub alone, so
minting is still the hub's, and a hub upgrade's, inside the token's cap. Its one
`setLock` call writes 0 (`unlock`, anyone's call), and as the hook it lets a
transfer sent with `HOOK_GAS` to spare through whatever the hub does: no hub
upgrade can lock a wallet. Listed because freezing these two pointers is the
point of `humble.md` §4a: until `freezeController` and `freezeHook`,
`wiringAuthority` can put another contract in either slot, and one in the
controller's can mint inside the cap and lock any wallet (`setLock`). Not
`airdropMint`: neither the controller, the hub nor any hub upgrade can mint
airdrop.

## 11b. `airdrop` — a contract with no upgrade path

`SatoriAirdrop`, the one caller of `token.airdropMint`. Deliberately not behind
the controller: the hub it mints for is upgradeable, the airdrop contract is not. There is no
airdrop freeze (removed 2026-10-23): `wiringAuthority` can re-point the door at a
successor contract while it holds the slot, which is how new airdrop behaviour
ships. A successor cannot pay anyone twice — every claim pays the allocation
minus `token.airdropMintedTo(user)`, a cursor on the token — and the token's
1,100,000 cap bounds all airdrop minting together. Emptying `wiringAuthority`
is what pins the door (`airdropLocked()`).

## 12. `deployer` — dead after deploy

One-shot wiring on the children (`setSatoriCore`, `setSatoriEngine`,
`setSatoriBounties`, `setSatoriRewards`). Each reverts `AlreadySet` on a second
call, so the role expires at the end of the deploy script.

Until the handoff it also holds what it borrows or starts with: `wiringAuthority`
and `appointAuthority`, lent by the root Safe; `rewards.admin` and the airdrop
loader (it registers the adapters as the admin); and `merkle.rootPublisher` unless
another publisher was given. The handoff moves them: one transaction of the root
Safe for the slots, the deploy key itself for its own roles (the publisher by
nomination, which its successor accepts) and any SATORI left. The admin and the
loader go to `NEW_ADMIN`, which may be the deploy key: on Base it is, so there
the deploy key is still `rewards.admin` and the airdrop loader. Until the slots move, the
borrowed `wiringAuthority` can still re-point the controller.

---

## What has NO power

`PLATFORM_FEE_RECIPIENT` receives the dev fee and can do nothing else. There is
no setter for it anywhere, by anyone, on any contract. It is a
`SatoriSplitterImmutable` deployed with no authority at all.

---

## Worst case, per authority

The question the DAO design actually turns on. "Can this role steal, or only
annoy?"

| Role | Worst it can do | Steal? |
|---|---|---|
| `rootAuthority` | point any slot at itself, then do anything below | **yes, in two steps** |
| `wiringAuthority` | re-point the controller and drain banked mint headroom; re-point the airdrop door at a contract it controls, which can mint what is left under the 1,100,000 airdrop cap; on a copy off Base, approve a tier-2 bridge that mints there without limit | **yes** |
| `upgradeAuthority` | upgrade any contract to anything | **yes** |
| `rootPublisher` | direct the whole accrued Merkle reserve to itself | **yes, within its lane** |
| `airdropAuthority` (on `SatoriAirdrop`) | until it finalizes loading, allocate whatever remains under the 1,100,000 cap to itself, claimable from that block (§3) | **yes** |
| `emissionAuthority` (hub; falls back to `admin`) | raise emission to the 1,440/round ceiling (dilution), or wind it down until the rate is 0, where it stays (a ratio under 0.001 reverts) | no — it cannot mint or redirect; its reach is the size of future emission |
| `emissionSplitAuthority` | starve either scoring lane; set the ceiling the root publisher pays out of | no — denial, but it sizes someone else's theft |
| `admin` | switch every game off; toggle capabilities | no — denial |
| `offchainReporter` | inflate a round's prediction count, which only a view reads | no |
| `curveOperator` | move the streak curve within bounded dials | no |
| `marketingFeeRecipient` | redirect its own future skim | only its own |
| stream provider | publish bad values on their own streams | no |
| game authority | rename their own game | no |
| tier-2 bridge | mint on one chain against a burn on another | only via the registry `wiringAuthority` sets; on Base bounded by what left, on a copy elsewhere unbounded there |

Two of these are the reason `humble.md` §4a exists and the reason the §4
discussion keeps returning to recall: **the two roles that can steal are the two
that most need to be replaceable quickly.**

## Where the model and the code currently disagree

For a DAO that appoints and recalls authorities, these are the gaps:

These are design inputs, not a work list. No DAO contract exists yet, so there
is nothing to point a recall at.

- **`rootPublisher` cannot be overridden by any token slot.** `setRootPublisher`
  is publisher-only, so a rogue or key-lost publisher cannot be replaced from
  outside. Under the v2 design this is **resolved without code**: the publisher
  is a Safe, so recall happens among its own signers. It only becomes a problem
  again if the role is ever given to a plain EOA.
- **`marketingFeeRecipient` likewise** — self-rotating only. Same resolution,
  lower stakes.
- **`finalizeAirdropLoading` stays loader-only** (owner, 2026-09-12, as
  admin-only; the role moved to `SatoriAirdrop` on 2026-10-07). Finalize closes
  loading for good; claims are live on load (2026-10-23). It is the natural end of the loader's own one-time job
  rather than the destruction of a standing office, and it cannot steal. See
  `dao-governance.md` §2.
- **`setOffchainShareBps` has its own slot**, `emissionSplitAuthority` (§3), which
  `appointAuthority` can reassign, so a DAO that wants the dial directly appoints
  that slot and takes nothing else. Already matches the model.
- **`admin` is already recallable by `appointAuthority`** (`setAdmin` accepts
  `admin || appointAuthority`), and `curveOperator` is appointed by
  `appointAuthority`. Both already match the model exactly.
- **Stream providers and game authorities should stay un-recallable.** They are
  user property, not protocol authority. A DAO that can seize a stream is a DAO
  that can seize a user's things.
