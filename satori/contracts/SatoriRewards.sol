// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "./libraries/SatoriTypes.sol";
import "./interfaces/ISatoriRewards.sol";
import "./interfaces/ISatoriCore.sol";
import "./interfaces/ISatoriVoting.sol";
import "./interfaces/ISatoriBounties.sol";
import "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import "./next/SatoriUUPS.sol";

import "@openzeppelin/contracts/utils/math/Math.sol";

interface IHubLaneView {
    function onChainMinted() external view returns (uint256);
    function merkleReserveCumulative() external view returns (uint256);
}

interface ITokenLaneView {
    function generalAccrued() external view returns (uint256);
}

interface IEngineStill {
    function stillBalance(address user) external view returns (uint256);
}

/**
 * @title SatoriRewards
 * @notice Manages reward calculation, claiming, and both delegation systems
 * @dev Handles prediction delegation (predictor-vs-delegators per-prediction
 *      split, with a 5% referral cut skimmed from every reward credit) and claim
 *      delegation. Rewards are computed and distributed immediately at scoring
 *      time; the referral cut is likewise taken eagerly at credit time (see
 *      `_creditReward`), routing to the earner's referral or, absent one, to
 *      `marketingFeeRecipient`. unclaimedRewards[user] is always the exact
 *      claimable amount (already net of the referral cut).
 */
contract SatoriRewards is ISatoriRewards, ReentrancyGuard, SatoriUUPS {

    // ========== State Variables ==========

    /// @notice Deployer address (used to guard setSatoriCore from front-running)
    address private deployer;


    address public satoriCore;

    address public satoriVoting;

    address public satoriRegistry;

    /// @notice The SatoriBounties contract. Bound once at wiring time via
    ///         `setSatoriBounties`. SatoriBounties owns the bounty subsystem
    ///         (pool / drip / stake / subscribe / score-time credit / boost
    ///         apply) that was split out to bring SatoriRewards back under
    ///         EIP-170.
    address public satoriBounties;

    /// @notice The SatoriEngine, a second authorized caller of onlyCore methods.
    address public satoriEngine;

    /// @notice The SatoriToken — the upgrade-gate pointer. `_upgradeGovernor()`
    ///         reads `upgradeAuthority()` off it, so a zero here takes `upgradeTo`
    ///         away from everyone (this is exactly how the Base Sepolia proxy was
    ///         bricked on 2026-08-30 — see scripts/check-upgrade-safety.js).
    ///
    /// PACKING: shares a slot with `_initialized` below (20 + 1 of 32).
    address public satoriToken;

    /// @dev Set by BOTH init paths: the implementation constructor (locking the
    ///      raw implementation instance) and the proxy `initialize` (making it
    ///      one-shot).
    bool private _initialized;

    // (No per-game bounty gate. The score-time credit cross-call is gated
    //  per-prediction by the "boosted" bit carried in the prediction slot and
    //  passed into `scoreCorrectPrediction` / `notifyPredictionFinalized` by the
    //  Satori core — so a non-boosted prediction, including every predictor on a
    //  never-funded OR drained-and-cleaned game, pays zero extra gas and nothing
    //  can be stranded by token cleanup.)

    /// @notice Address authorized to register OFFICIAL adapters/game adapters
    ///         (via the hub), set the off-chain emission dial
    ///         (`setOffchainBudget`), and transfer this admin
    ///         role. Upgrading a child (its proxy's `upgradeTo`) is NOT an admin
    ///         power — it is gated on `token.upgradeAuthority()`, a different key.
    ///         It is an operational role, NOT contract ownership, but not a small
    ///         one: it can switch capabilities off for everyone (including
    ///         delegators), move emission between the on-chain and off-chain
    ///         lanes (and so, with the publisher, toward itself; sweep M30,
    ///         left as is), and decide which games are approved:
    ///         `SatoriHub.owner()` deliberately returns `address(0)` (ownerless
    ///         signal); read this role via the `admin()` getter directly.
    address public admin;

    // (The marketing recipient moved to APPENDED PROXY STORAGE — see
    //  `marketingFeeRecipient` near the end of this file for why, and for the
    //  two-step rotation that replaces the old immutable.)

    /// @dev The old hard-coded marketing placeholder the constructor refuses, so
    ///      a deploy can never ship it by accident.
    address internal constant _PLACEHOLDER_MARKETING = 0x000000000000000000000000000000000000bEEF;

    // ===== Per-predictor fee rate =====
    //
    // Each predictor sets their own cut of the *delegated* portion of their
    // wins, capped at MAX_PREDICTOR_FEE_BPS (1000 = 10%, == the default — so a
    // predictor can only ever undercut the 10% baseline, never exceed it).
    // Default-swap
    // involution on a single uint16 — two reserved stored values, swapped so
    // a zero-init slot reads as the default while an explicit zero is still
    // expressible (and the explicit-zero path stays SSTORE-free at score time):
    //   stored 0    → effective 1000 (DEFAULT 10%, the untouched / never-set state)
    //   stored 1000 → effective 0    (explicit zero)
    //   stored N    → effective as-is (literal, INCLUDING 1 = 0.01%)
    // Immutable: committing to a non-default rate locks on first use (mirrors
    // the stream authority cut), so the score path reads the rate directly with
    // no snapshot. NOTE: the rate is read FRESH at settlement, so an UNCOMMITTED
    // predictor's single first-commit applies to that round's in-flight delegated
    // split. The cap equals the default, so that change can only LOWER the
    // predictor's cut (delegators never pay more than 10%). A COMMITTED rate
    // (stored != 0) can never change again. "Already locked" is just
    // stored != 0. Passing exactly the default encodes to 0 (the untouched
    // state): a harmless no-op that neither changes the rate nor consumes the
    // lock — the default is the perpetually-uncommitted state, and only a real
    // (non-default) rate locks you in.
    uint16 internal constant MAX_PREDICTOR_FEE_BPS = 1000;
    uint16 internal constant DEFAULT_PREDICTOR_FEE_BPS = 1000;
    /// @notice Raw stored predictor fee bps. The "effective" rate applies a
    ///         default-swap involution (0 ↔ 1000) — consult
    ///         `SatoriRewardsLens.predictorFeeBps(predictor)` for the
    ///         transformed value. Direct reads of this mapping return the
    ///         raw storage byte.
    mapping(address => uint16) public predictorFeeStored;

    /// @dev Resolve the stored value (default-swap involution) to effective bps.
    ///      THE single source of truth for the sentinel decode — do not
    ///      re-implement it off-chain. The lens/dapp read `effectivePredictorFee`
    ///      (below), which wraps this, so the rule lives in exactly one place.
    function _effectivePredictorFee(uint16 stored) internal pure returns (uint16) {
        if (stored == 0) return DEFAULT_PREDICTOR_FEE_BPS;
        if (stored == DEFAULT_PREDICTOR_FEE_BPS) return 0;
        return stored;
    }

    /// @notice Effective predictor-fee bps for `predictor` — the authoritative
    ///         decode of the set-once `predictorFeeStored` sentinel (stored 0 →
    ///         the 10% default; stored DEFAULT_PREDICTOR_FEE_BPS → 0%; else
    ///         verbatim). The lens and the dapp call this instead of duplicating
    ///         the rule (was re-implemented in three places).
    function effectivePredictorFee(address predictor) external view returns (uint16) {
        return _effectivePredictorFee(predictorFeeStored[predictor]);
    }

    // ===== Per-round budget =====
    //
    // Each round's payable budget is the on-chain gross, snapshotted on the
    // round's first action so every path that draws from it sees the SAME
    // number regardless of update-vs-predict ordering. Nothing is reserved out
    // of it any more: the first-predictor bonus and the value-provider cut are
    // both gone, so the whole gross is distributable to predictors. (The
    // platform/dev fee is not carved from the budget here — it lives in the
    // immutable SatoriToken.)
    mapping(uint256 => uint256) internal _roundBudget;

    /// Retired: the old absolute dial. Unread; never reuse the slot, a live
    /// proxy still holds a value in it. The split is `offchainShareBps`.
    uint256 internal offchainBudget;

    /// @notice The split takes effect from the round after `roundSet`.
    event OffchainShareSet(uint256 bps, uint256 roundSet, address indexed setter);
    /// @notice A game's round pool after a prediction added weight: the two sides'
    ///         running totals, which scoring later divides by.
    event GameRoundWeight(uint32 indexed gameId, uint256 indexed round, uint256 up, uint256 down);

    /// @notice Scaling factor for SATORI delegator reward rates (per-round,
    /// per-unit-balance). Disambiguated from the bounty-side `RATE_SCALE`
    /// (declared in `SatoriBounties`, since the bounty subsystem was extracted)
    /// which scales the bounty drip rate at a different magnitude.
    uint256 private constant SATORI_RATE_SCALE = 1e24;

    // Reward Calculation
    //
    // `totalWeightPacked[stream][round]` holds BOTH directions in one slot:
    //   upper 128 bits = UP total weight (direction == 1)
    //   lower 128 bits = DOWN total weight (direction == 2)
    // Halves the storage footprint per (stream, round) and turns the
    // second-direction-predicter's SSTORE from cold (~22K) into a warm
    // modify (~5K). uint128 = 3.4e38 — bounded weights stay well under
    // (per-user weight ≈ 1e30, summed across millions of users ≈ 1e36).
    mapping(uint32 => mapping(uint256 => uint256)) public totalWeightPacked;

    uint256 private constant DIR_HALF_MASK = (1 << 128) - 1;

    /// @notice Per-address accrued-but-unclaimed reward bucket. Drained
    /// atomically by `_claimFor`. Predictor credits flow in through
    /// `scoreCorrectPrediction`; delegator-share credits in
    /// `_accrueDelegatorRewards`.
    mapping(address => uint256) public unclaimedRewards;

    /// @dev Number of (user, round) predictions that have not yet been
    ///      finalized by the engine settle path (SatoriEngine._scorePreviousPrediction
    ///      / _scoreAdapterPrediction). Bumped via bumpUnsettled at predict
    ///      time, dropped in notifyPredictionFinalized when finalization runs
    ///      (regardless of correct/incorrect/voided/unrecoverable). At any round
    ///      where this is non-zero, the delegator-accrual walk banks the
    ///      rate-as-of-now as an OpenRound entry and keeps walking; later claims
    ///      collect any rate growth via _replayOpenRounds, so an early claimer
    ///      never loses a rate still being filled in.
    ///
    ///      v5: also gates the `_predictorWinRoundIndex`-style mappings'
    ///      removal — under eager credit, no `_predictorWinRounds` walk
    ///      exists, so a per-user halt for SATORI claim is no longer needed.
    mapping(address => mapping(uint32 => uint256)) private _unsettledPredictionCount;

    // Prediction Delegation
    //
    // `delegate` (20) + `power` (uint96 = 12) = 32 bytes, one storage slot.
    // uint96 power caps at 7.9e28 wei — the same bound used by Prediction's
    // `rawPredictionPower`, which is the value that flows into this counter.
    // Predict-time receipt overflow would have to truncate rawPower first.
    // Saves one cold SSTORE (~22K gas) on each user's first delegation.
    struct PredictionDelegate {
        address delegate;       // 20 bytes
        uint96  power;          // 12 bytes — incoming delegators' summed balances
    }
    /// @notice Per-(user) prediction-delegation state. Auto-getter returns
    ///         (delegate, power) — `delegate` is whom `user` delegated TO,
    ///         `power` is the total balance OTHERS have delegated to `user`.
    mapping(address => PredictionDelegate) public predictionDelegateInfo;
    mapping(address => mapping(uint32 => mapping(uint256 => SatoriTypes.PredictionDelegationInfo))) public predictionDelegationInfo;

    // ========== Adapter-game (type 1+) bucket storage ==========
    //
    // The default binary game (type 0) uses the packed `totalWeightPacked`
    // (UP|DOWN in one slot). Adapter games (type 1+) use the SCORE/TOTAL model:
    // the protocol owns no per-bet share state — at score time the adapter
    // supplies the user's numerator and the round's shared denominator, and the
    // protocol pays pool × userScore / total under two conservation rails:
    // (1) the FIRST scorer's `total` is pinned for the whole (gameId, round)
    // and reused for everyone; (2) the running sum of paid numerators is capped
    // at that total. Together: total minted per (game, round) <= one pool, no
    // matter what the adapter returns. The adapter owns ALL scoring semantics
    // (buckets, partial credit, multi-outcome, ...) but can never multiply the
    // pool. This generalizes — and is strictly simpler than — the old bucket
    // model (which was the special case userScore=weight, total=bucketTotal).

    // _adapterPending[user][gameId][round] — set between record and score for an
    //   adapter bet. 0 = none, 1 = pending-unboosted, 2 = pending-boosted (the
    //   predict-time `applyBoost` snapshotted a bounty stake under the bucket).
    //   Consumed at score: prevents double-pay and unsolicited pay (the protocol,
    //   not the adapter, owns double-pay prevention) and carries the boosted bit
    //   into the score-time bounty credit.
    mapping(address => mapping(uint32 => mapping(uint256 => uint8))) internal _adapterPending;

    // Per-period delegator state. A delegator's contribution starts at
    // period.startBalance and grows when the delegator receives tokens —
    // but the new effective balance only takes effect at the NEXT round, not
    // the same round. Same-round predictions snapshot the pre-receipt pool
    // so denominator (rate pool) and numerator (per-delegator lookup) agree.
    // Next-round predictions snapshot the post-receipt pool, and per-delegator
    // checkpoints stamped at the activation round line up by construction.
    /// @dev Packed: uint32 round + uint224 value = 32 bytes, one storage slot.
    ///      uint224 max ≈ 2.7e67; cumulative SATORI emission at 1440/round is
    ///      bounded by total supply, which is bounded by 1440 ether × rounds.
    ///      Even a millennium of full issuance is ~5.3e26 wei — dozens of
    ///      orders of magnitude under the cast limit. Aligns with the int224
    struct Checkpoint {
        uint24  round;                // 3 bytes
        uint224 value;                // 28 bytes — effective balance starting at `round`
    }

    /// @dev Per-round "open" entry recorded when the delegator's accrual walk
    ///      crossed a round whose per-round rate could still grow (the delegate
    ///      had unfinalized predictions in that round when crossed). `banked`
    ///      is the rate value already credited; subsequent claims pay the delta
    ///      `currentRate - banked` and update `banked`. The entry is popped
    ///      once `_unsettledPredictionCount[delegate][round] == 0` — the round
    ///      is then final and can never grow again. Packed into one slot:
    ///      uint32 round (4 bytes) + uint224 banked (28 bytes) = 32 bytes.
    struct OpenRound {
        uint24 round;
        uint224 banked;
    }

    struct DelegationPeriod {
        address delegate;
        uint24 startRound;
        uint24 endRound;              // accrual-exclusive: pool subtracted on this round, so this round is NOT credited via this period. 0 sentinel while active.
        uint24 nextClaimRound;        // next round the delegator should accrue from
        uint24 replayCursor;          // F6: resume index into openRounds for the capped replay walk. Packs into slot 0's free 3 bytes (address+3×uint24 = 29, +this = 32).
        uint256 startBalance;
        Checkpoint[] checkpoints;
        OpenRound[] openRounds;       // rounds crossed while still pending; revisited each claim until they close.
    }

    /// @dev Single-bucket pending activation for a delegate's rate pool.
    ///      `amount` is the deferred increment; `activationRound` is the round
    ///      at which it folds into _delegatePowerForRate. By construction,
    ///      activationRound == today+1 (set when a delegator receives tokens
    ///      while delegated to this delegate). _flushPool lazily activates.
    /// @dev Packed: uint224 amount + uint32 activationRound = 32 bytes, one
    ///      storage slot. Same uint224 bound argument as `Checkpoint.value` —
    ///      `amount` accumulates same-round receipts toward today+1 and is
    ///      hard-capped by total SATORI supply.
    struct Pending {
        uint224 amount;             // 28 bytes
        uint24  activationRound;    // 3 bytes
    }

    mapping(address => DelegationPeriod[]) private _delegationPeriods;
    /// @dev Index of the first delegation period that may still need accrual
    ///      for the user. Periods at indices [0, _firstActiveDelegationPeriod)
    ///      are fully retired (closed AND nextClaimRound >= endRound) and are
    ///      never revisited. Advanced after _accrueDelegatorRewards walks the
    ///      array. Bounds claim gas to active+pending periods, not lifetime
    ///      delegation count.
    mapping(address => uint256) private _firstActiveDelegationPeriod;
    /// @dev Pool used as the rate denominator in `_scorePredictionCommit` and the
    ///      universal numerator basis. Tracks Σ over open delegators of
    ///      effective(delegator, today). Bumped on delegate/undelegate
    ///      (whole-balance entry/exit) and lazily on flush of pending
    ///      receipts. delegatedPredictionPower remains the live total used
    ///      by getPredictionPower / view paths.
    mapping(address => uint256) private _delegatePowerForRate;
    /// @dev Pending activation for _delegatePowerForRate. See Pending.
    mapping(address => Pending) private _delegatePoolPending;
    // _delegatorRewardRatePerRound[delegate][round] = sum across all streams the
    // delegate won that round of (delegatorsShare * SATORI_RATE_SCALE) / snapshotDelegatedPower.
    // Per-stream addition is mathematically clean because delegatedPower is the
    // same snapshot value for every stream the predictor predicted that round.
    mapping(address => mapping(uint256 => uint256)) private _delegatorRewardRatePerRound;

    // Claim Delegation
    //
    // Single-pointer authorization: who, if anyone, is authorized to call
    // `claimFor(owner, recipient)` on the owner's behalf. No balance lock,
    // no cooldown, no economic weight transfer — pure authorization on a
    // single function.
    mapping(address => address) public claimDelegateInfo;

    /// @notice Referral pointer per address. Set-once, immutable. `REFERRAL_BPS`
    ///         of EVERY reward credited to a user is diverted to this address at
    ///         credit time (see `_creditReward`); a zero or self pointer routes the
    ///         cut to `marketingFeeRecipient` instead.
    mapping(address => address) public referral;

    /// @notice The referral cut, in basis points, skimmed from every reward credit
    ///         and paid to the earner's referral (or the marketing wallet).
    ///         500 bps = 5%.
    ///
    /// @dev `_creditReward` has three call sites, but only TWO can ever pay:
    ///        1. a predictor's own share of a BINARY-game reward
    ///        2. a DELEGATOR's accrued share, at claim
    ///
    ///      The third, on the adapter-game scoring path, is structurally dead.
    ///      An adapter game cannot be voted for (`SatoriVoting.vote` reverts
    ///      `GameNotMintEligible` for any `gameTypeIdOf != 0`), and weight is
    ///      written nowhere else, so `getGameVotesAtRound` is always 0 for one.
    ///      `_gameRoundAllocation` then returns 0, the reward computes to 0, and the `if (reward > 0)` guard above
    ///      the credit never opens. Adapter games still pay BOUNTIES — real
    ///      money, separately funded, credited earlier on that same path — but
    ///      bounties do not route through here and pay no referral cut.
    ///
    ///      So a referrer earns from the mint only, and only via a binary game:
    ///      directly when the referee predicts, or through their delegator
    ///      accrual when they delegate instead. The skim is keyed to the EARNER
    ///      (`referral[who]`), so a delegator's accrual pays the DELEGATOR's
    ///      referrer, not the delegate's — a referrer earns either way.
    ///
    ///      NOT paid on: airdrop claims, bounty payouts, or the Merkle
    ///      off-chain lane — none of those route through `_creditReward`.
    uint16 internal constant REFERRAL_BPS = 500;

    // (Bounty subsystem extracted to SatoriBounties. SatoriRewards holds no
    //  bounty state now — the score-time credit cross-call is gated entirely by
    //  the per-prediction `wasBoosted` bit the core passes in.)

    // ========== Events ==========

    /// @notice Fired on every `claim` / `claimFor`. The first field is the
    ///         **owner** whose `unclaimedRewards` bucket was drained, NOT the
    ///         caller. If a delegate triggered the claim, the delegate is not
    ///         visible in this event — join with `ClaimDelegated` to infer.
    event RewardsClaimed(address indexed owner, address indexed recipient, uint256 totalAmount, uint256 round);
    /// Every credited win. `delegatorAmount` is the delegators' pot for this win,
    /// committed in full and paid pro rata to capital (`DelegatorRateAccrued`
    /// carries the denominator and the rate it added). `newUnclaimed` is the
    /// predictor's bucket after the referral skim; with `DelegatorRewardsAccrued`,
    /// `ReferralPaid` and `RewardsClaimed` (which zeroes it) it is the whole
    /// `unclaimedRewards` ledger.
    event RewardSplit(
        address indexed predictor,
        uint32 indexed gameId,
        uint256 indexed round,
        uint256 predictorAmount,
        uint256 delegatorAmount,
        uint256 newUnclaimed
    );
    event DelegatorRewardsAccrued(address indexed delegator, uint256 amount, uint256 newUnclaimed);
    /// A delegate's win added `rateAdded` (SATORI_RATE_SCALE-scaled) to its per-round
    /// delegator rate, over `delegatedPower` snapshotted at predict time. A delegator's
    /// payout for `round` is its capital at that round times the round's summed rates,
    /// so with `RewardSplit.delegatorAmount` this rebuilds every delegator payout.
    event DelegatorRateAccrued(
        address indexed delegate,
        uint32 indexed gameId,
        uint256 indexed round,
        uint256 delegatedPower,
        uint256 rateAdded
    );
    /// Once per round, except once emission is exhausted: a 0 budget is the "unset"
    /// sentinel, so every touch re-freezes and re-emits 0. Readers take the first.
    event RoundBudgetFrozen(uint256 indexed round, uint256 budget);
    /// `newDelegatePower` is `predictionDelegateInfo[delegate].power` after the write.
    event PredictionDelegated(address indexed delegator, address indexed delegate, uint256 predictionPower, uint24 activationRound, uint256 newDelegatePower);
    event PredictionUndelegated(address indexed delegator, address indexed delegate, uint256 predictionPower, uint256 newDelegatePower);
    event DelegatePowerSynced(address indexed delegate, address indexed delegator, uint256 value, uint24 activationRound, uint256 newDelegatePower);
    event ClaimDelegated(address indexed delegator, address indexed delegate);
    event ClaimUndelegated(address indexed delegator);
    event SatoriCoreSet(address indexed newCore);
    event SatoriEngineSet(address indexed engine);
    event SatoriBountiesSet(address indexed bounties);
    event AdminChanged(address indexed oldAdmin, address indexed newAdmin);
    event EmissionSplitAuthorityChanged(address indexed oldHolder, address indexed newHolder);
    /// Marketing-fee role handover: nominated, then accepted. `oldRecipient` is
    /// address(0) on the initial set at deploy.
    event MarketingFeeRecipientTransferStarted(address indexed oldRecipient, address indexed newRecipient);
    event MarketingFeeRecipientChanged(address indexed oldRecipient, address indexed newRecipient);
    event ReferralSet(address indexed user, address indexed referral);
    /// `round` is the round the credit was MADE in (the settle), not the round the
    /// prediction was for — `RewardSplit.round` is the latter.
    event ReferralPaid(address indexed owner, address indexed referral, uint256 amount, uint256 round, uint256 newUnclaimed);

    // (Bounty events moved to SatoriBounties.)

    /// @notice Emitted once per predictor when they set their fee rate. Carries
    /// the caller's raw input (0 for an explicit zero), not the stored sentinel.
    event PredictorFeeSet(address indexed predictor, uint16 bps);

    // ========== Custom Errors ==========
    // Bounty-path errors. Saves ~30-50 bytes/site vs string requires; lets
    // SatoriRewards fit comfortably under EIP-170. (The SATORI-path string
    // requires that once lived here have since been converted to custom
    // errors as well — this file has no `require` strings left.)
    // Bucketed errors (reduces EIP-170 bytecode vs. one error per condition).
    // `BadInput` covers zero/invalid inputs (zero address, zero amount, etc).
    // `Unauthorized` covers caller-gate failures (not core, not owner, not the
    //   fee recipient, not the claim delegate, not the registry, etc).
    // `AlreadySet` covers idempotency / one-shot config errors (core already
    //   bound, referral already set, predictor fee already set, owner already
    //   renounced, already subscribed, etc).
    // Specific-condition errors that off-chain consumers actually want to
    // distinguish are kept named.
    error BadInput();
    error Unauthorized();
    error AlreadySet();
    error NoPendingPrediction();
    error ClaimDelegatedAway();
    error ClaimElsewhereAfterPredicting();
    error FeeNotToOfficialRelayer();
    /// @notice setPredictorFee: a value above MAX_PREDICTOR_FEE_BPS.
    error InvalidPredictorFee();
    error InvalidReferral();
    error Overflow();
    // ========== Modifiers ==========

    modifier onlyCore() {
        if (msg.sender != satoriCore && msg.sender != satoriEngine) revert Unauthorized();
        _;
    }

    function setSatoriEngine(address _engine) external {
        if (msg.sender != deployer) revert Unauthorized();
        if (satoriEngine != address(0)) revert AlreadySet();
        if (_engine == address(0)) revert BadInput();
        satoriEngine = _engine;
        emit SatoriEngineSet(_engine);
    }

    // ========== Constructor ==========

    /// @param _voting        SatoriVoting address.
    /// @param _admin      Address that registers OFFICIAL adapters/game
    ///                       adapters, sets the off-chain budget dial, and
    ///                       transfers this admin
    ///                       role (child repointing is gated on a token
    ///                       authority, not an admin power). The protocol "owner" identity.
    /// @param _marketingFeeRecipient The marketing wallet for the no-referral cut.
    ///                       Rejects address(0) and the old 0xbEEF placeholder.
    /// @dev On the PROXIED path this constructor only initializes the raw
    ///      implementation instance (locking it); the proxy's own copy is set by
    ///      `initialize`. It is still taken here so a directly-deployed
    ///      SatoriRewards — which the constructor fully initializes, so
    ///      `initialize` can never run on it — is usable on its own.
    ///      (The platform/dev fee lives entirely in the immutable SatoriToken —
    ///      see docs/design/immutable-dev-fee.md.)
    constructor(
        address _voting,
        address _admin,
        address _marketingFeeRecipient
    ) {
        _setMarketingFeeRecipient(_marketingFeeRecipient);
        _init(_voting, _admin);
        _initialized = true;
    }

    /// Proxy initializer — runs atomically inside SatoriProxy's constructor
    /// (PHASE2-PROXY-ALL.md). The implementation constructor above locks the raw
    /// implementation; proxy storage gets everything, including the marketing
    /// recipient (storage, not an immutable — see `marketingFeeRecipient`) and
    /// the token pointer that governs upgradeTo/renounceUpgrade.
    function initialize(
        address _voting,
        address _admin,
        address _token,
        address _marketingFeeRecipient
    ) external {
        if (_initialized) revert AlreadyInitialized();
        _initialized = true;
        _setMarketingFeeRecipient(_marketingFeeRecipient);
        _init(_voting, _admin);
        _requireGovernorSource(_token);
        satoriToken = _token;
    }

    /// @dev Shared validation for both init paths. Rejects zero and the old
    ///      0xbEEF placeholder so a real, claimable address must be supplied —
    ///      the cut is credited eagerly, so an unclaimable destination silently
    ///      burns 5% of every un-referred reward.
    function _setMarketingFeeRecipient(address who) private {
        if (who == address(0) || who == _PLACEHOLDER_MARKETING) revert BadInput();
        marketingFeeRecipient = who;
        emit MarketingFeeRecipientChanged(address(0), who);
    }

    /// @notice Begin handing the marketing-fee role to `newRecipient`. Callable
    ///         ONLY by the current recipient — deliberately not an admin power:
    ///         the admin's reach is already wide (see `admin`), and a re-point
    ///         would give it 5% of all un-referred emission.
    /// @dev Two-step (nominate + accept), same shape and same reasoning as the
    ///      LA-1 fix on SatoriMerkle's publisher: a one-step transfer to a typo'd
    ///      or unowned address would route the cut somewhere unclaimable forever.
    ///      Passing address(0) cancels a pending nomination.
    function transferMarketingFeeRecipient(address newRecipient) external {
        if (msg.sender != marketingFeeRecipient) revert Unauthorized();
        if (newRecipient == _PLACEHOLDER_MARKETING) revert BadInput();
        pendingMarketingFeeRecipient = newRecipient;
        emit MarketingFeeRecipientTransferStarted(marketingFeeRecipient, newRecipient);
    }

    /// @notice Complete the handover. Only the nominee can call it, which is what
    ///         proves the address is real and controlled before any cut routes there.
    function acceptMarketingFeeRecipient() external {
        address nominee = pendingMarketingFeeRecipient;
        if (msg.sender != nominee || nominee == address(0)) revert Unauthorized();
        address old = marketingFeeRecipient;
        marketingFeeRecipient = nominee;
        pendingMarketingFeeRecipient = address(0);
        emit MarketingFeeRecipientChanged(old, nominee);
    }

    function _init(address _voting, address _admin) private {
        if (_voting == address(0)) revert BadInput();
        if (_admin == address(0)) revert BadInput();
        deployer = msg.sender;
        satoriVoting = _voting;
        admin = _admin;
        emit AdminChanged(address(0), _admin);
    }

    // ========== Admin Functions ==========

    function setSatoriCore(address _core) external {
        if (msg.sender != deployer) revert Unauthorized();
        if (satoriCore != address(0)) revert AlreadySet();
        if (_core == address(0)) revert BadInput();
        satoriCore = _core;
        satoriRegistry = ISatoriCore(_core).satoriRegistry();
        emit SatoriCoreSet(_core);
    }

    /// @notice Bind the SatoriBounties contract. One-shot, deployer-only —
    ///         same pattern as `setSatoriCore`. Called by the deploy script
    ///         after SatoriBounties is deployed.
    function setSatoriBounties(address _bounties) external {
        if (msg.sender != deployer) revert Unauthorized();
        if (satoriBounties != address(0)) revert AlreadySet();
        if (_bounties == address(0)) revert BadInput();
        satoriBounties = _bounties;
        emit SatoriBountiesSet(_bounties);
    }

    // `admin` is its own public getter; `SatoriHub.owner()` returns `address(0)`
    // (ownerless signal) and does NOT surface `admin`.

    /// The holder of a split-out job: the slot if it has been set, otherwise
    /// `admin`. The fallback is what makes this upgrade a no-op on a live proxy —
    /// an unset slot behaves exactly as it did before the split.
    function _holder(address slot) internal view returns (address) {
        return slot == address(0) ? admin : slot;
    }

    /// Who may reassign a split-out job: its current holder, or the token's
    /// appoint authority. Same shape as `setAdmin` below, and for the same
    /// reason — appointment is a token-level power, and a holder must be able to
    /// rotate its own key without asking anyone.
    function _requireCanAppoint(address slot) internal view {
        if (msg.sender != _holder(slot) &&
            msg.sender != ISatoriAppointAuthority(satoriToken).appointAuthority()) {
            revert Unauthorized();
        }
    }

    /// @notice Assign the on-chain/off-chain dial. Zero returns it to `admin`.
    function setEmissionSplitAuthority(address who) external {
        _requireCanAppoint(emissionSplitAuthority);
        emit EmissionSplitAuthorityChanged(_holder(emissionSplitAuthority), _holder(who));
        emissionSplitAuthority = who;
    }


    /// @notice Transfer the admin (owner) role. Callable by the admin itself, OR
    ///         by the token's APPOINT authority as a recovery path (see the
    ///         inline note below for why recall is the appoint slot, not upgrade).
    /// @dev Deliberately not two-step: during a key compromise the priority is
    ///      severing the attacker NOW, and a pending state they could re-trigger
    ///      is worse than useless.
    function setAdmin(address newAdmin) external override {
        // The recall path is the APPOINT slot, not the upgrade slot. Replacing
        // the admin is an appointment; reading it off the upgrade key would have
        // meant whoever can upgrade contracts also decides who operates them,
        // which is precisely the bundling the split exists to undo.
        if (msg.sender != admin && msg.sender != ISatoriAppointAuthority(satoriToken).appointAuthority()) {
            revert Unauthorized();
        }
        if (newAdmin == address(0)) revert BadInput();
        address oldAdmin = admin;
        admin = newAdmin;
        emit AdminChanged(oldAdmin, newAdmin);
    }

    /// @notice Set the caller's predictor fee — their cut of the delegated
    /// portion of their wins, in basis points (cap 10% = 1000, == the default).
    /// Pass the rate you want: 0 → 0%, 1000 → the 10% default, etc. Only values above the cap
    /// revert; asking for the default is a harmless no-op (you stay unlocked).
    /// Immutable: committing to a non-default rate locks on first use.
    function setPredictorFee(uint16 bps) external {
        _setPredictorFee(msg.sender, bps);
    }

    /// @notice `setPredictorFee` as `user`, for the hub's signed relay path
    ///         (docs/design/gasless-relay.md).
    function setPredictorFeeFor(address user, uint16 bps) external override onlyCore {
        _setPredictorFee(user, bps);
    }

    function _setPredictorFee(address user, uint16 bps) private {
        if (bps > MAX_PREDICTOR_FEE_BPS) revert InvalidPredictorFee();
        if (predictorFeeStored[user] != 0) revert AlreadySet();
        // Default-swap is an involution, so the same helper encodes and decodes:
        // passing the default (1000) stores 0 (the untouched state — a no-op
        // that doesn't lock); passing 0 stores 1000 (the explicit-zero flag);
        // everything else is stored as-is.
        uint16 stored = _effectivePredictorFee(bps);
        if (stored == 0) return; // the default: nothing changed, so nothing to announce
        predictorFeeStored[user] = stored;
        emit PredictorFeeSet(user, bps);
    }

    /// @dev On-chain gross for a round not yet frozen: the hub prices rounds
    ///      (`SatoriHub.onChainGrossNow`), so the view fallback below and the
    ///      freeze read the one formula.
    function _onChainGrossNow() internal view returns (uint256) {
        return ISatoriCore(satoriCore).onChainGrossNow();
    }

    /// @notice Set the off-chain split (admin only). Applies to FUTURE rounds: a
    ///         round already touched has its gross frozen (see _ensureRoundBudget),
    ///         so a change never rewrites an in-flight round. Floored so the
    ///         on-chain gross is always >= 1 wei.
    // ================= Capability flags (progressive rollout) =================
    // The hub and bounties gate their community / creation entry points against
    // these flags. Storage + admin setter live here because rewards owns the
    // `admin` role and is already called by both the hub and bounties. Every bit
    // defaults OFF, so the protocol launches with only predict / vote / claim and
    // opens features one at a time per the rollout roadmap; the admin always
    // bypasses every flag. Bits live in a fixed slot, OUTSIDE the sequential
    // storage layout (same pattern as SatoriUUPS's slots), so this adds no
    // storage-layout change. bytes32(uint256(keccak256("satori.hub.capabilities")) - 1)
    bytes32 private constant _CAP_SLOT = 0x27cad01dc4254e9bdafe1f698ebd1d17b1c95ec4178340a9736b0bd1b3f5eb71;
    event CapabilitiesSet(uint256 bitmap);

    /// @notice Admin sets the whole capability policy at once: bit `i` enables
    ///         capability `i` (ids defined in SatoriHub). Atomic — pass the full
    ///         intended mask (read the current one off-chain / from the event, OR
    ///         in the next bit). Defaults to 0 (all OFF) at deploy.
    function setCapabilities(uint256 bitmap) external {
        if (msg.sender != admin) revert Unauthorized();
        assembly { sstore(_CAP_SLOT, bitmap) }
        emit CapabilitiesSet(bitmap);
    }

    /// @notice Whether `caller` may use capability `capId` right now — the flag is
    ///         enabled for the public, or `caller` is the admin (bypasses toggles).
    ///         The hub and bounties read this to gate their user entry points.
    function capabilityBitmap() external view returns (uint256 bits) {
        assembly { bits := sload(_CAP_SLOT) }
    }

    function capabilityAllowed(uint8 capId, address caller) external view returns (bool) {
        uint256 bits;
        assembly { bits := sload(_CAP_SLOT) }
        return ((bits >> capId) & 1 == 1) || caller == admin;
    }

    /// @notice The share of each round's residual (emission net of the dev fee)
    ///         routed to the off-chain Merkle channel, in bps; the on-chain
    ///         reward system gets the rest. Below 10000, so the on-chain gross
    ///         stays >= 1 wei and the `_roundBudget[round] == 0` "unset"
    ///         sentinel stays honest.
    function setOffchainShareBps(uint256 bps) external {
        if (msg.sender != _holder(emissionSplitAuthority)) revert Unauthorized();
        if (bps >= 10000) revert BadInput();
        // Effective NEXT round: pin the current round's on-chain gross at the OLD
        // share before switching, in lockstep with the hub's Merkle reserve, which
        // likewise carries the old share through this round.
        _ensureRoundBudget(_currentRound());
        offchainShareBps = bps;
        ISatoriCore(satoriCore).setMerkleReserveBps(bps);
        emit OffchainShareSet(bps, _currentRound(), msg.sender);
    }

    /// @dev Snapshot BOTH the on-chain gross and the payable budget for `round`
    ///      on its first state-changing touch. The hub prices the round in the
    ///      same call and grows the on-chain lane's allowance by it, so what
    ///      this contract pays out for the round is exactly what the hub lets
    ///      it report; a mid-round dial or fee move never desyncs them. With
    ///      the >= 1-wei gross floor it is never a literal 0, so the `== 0`
    ///      "unset" sentinel stays honest.
    function _ensureRoundBudget(uint256 round) internal returns (uint256 budget) {
        budget = _roundBudget[round];
        if (budget == 0) {
            uint256 gross = ISatoriCore(satoriCore).freezeRoundGross(round);
            budget = gross;
            _roundBudget[round] = budget;
            emit RoundBudgetFrozen(round, budget);
        }
    }

    /// @dev Shared per-game round allocation: the game's vote-share of the
    ///      round's payable budget, resolved through the governing round.
    ///      Returns (allocation, govRound, gameVotes). allocation == 0
    ///      when the game isn't in the governing round's snapshot. Single
    ///      source of the allocation formula — `_computeReward` and both accrual
    ///      paths use it, so the math + item-5 resolution live in one place.
    function _gameRoundAllocation(uint32 gameId, uint256 currentRound)
        internal view returns (uint256 allocation, uint256 govRound, uint256 gameVotes)
    {
        govRound = currentRound;
        // A game that is not live — unapproved, or approval revoked — scores
        // NOTHING, including for rounds it participated in before the
        // revocation. Without this, an operator could farm a manipulated game
        // and still collect on rounds already predicted by the time the admin
        // caught it. A prediction settled while the game is off earns nothing and
        // is not re-scored; re-approving only helps predictions still unsettled.
        // The default game is live by construction (`gameLive`).
        if (!ISatoriVoting(satoriVoting).gameLive(gameId)) return (0, govRound, 0);
        uint256 totalVotes = _roundTotals(govRound);
        if (totalVotes == 0) return (0, govRound, 0);
        gameVotes = ISatoriVoting(satoriVoting).getGameVotesAtRound(gameId, govRound);
        if (gameVotes == 0) return (0, govRound, 0);
        // Snapshotted budget (saved by the round's first state-changing touch);
        // view fallback recomputes if a read somehow precedes any save.
        uint256 budget = _roundBudget[currentRound];
        if (budget == 0) budget = _onChainGrossNow();
        allocation = (budget * gameVotes) / totalVotes;
    }


    /// @notice A stream produced a value this round. Registry-gated, deduped to
    ///         the FIRST update of each stream per round.
    /// @dev Registry-gated. Its one job is the round-budget freeze: a stream
    ///      producing is one of the touches that can come first in a round, and
    ///      `_ensureRoundBudget` pins the round's gross on first touch.
    function onStreamProduced(uint32) external {
        if (msg.sender != satoriRegistry) revert Unauthorized();
        _ensureRoundBudget(_currentRound());
    }

    /// @dev Credit a REWARD to `who`, diverting `REFERRAL_BPS` (5%) to their
    ///      referral. This is the single chokepoint for every reward that pays a
    ///      referral cut: predictor wins, delegator shares, and value-provider
    ///      cuts all route through here. The cut goes to `referral[who]`, or to
    ///      `marketingFeeRecipient` when the earner has no referral — so the
    ///      skim applies to EVERY earner, referred or not. (A self-referral can
    ///      never be stored — `setReferral` and `setReferralFor` both reject it —
    ///      so `ref` is always either zero or a genuine third party.) The
    ///      referral's cut is written straight to its bucket, never back through
    ///      `_creditReward`, so a referral payment never itself pays a referral
    ///      (no referral-on-referral / MLM). Total credited (`who` + dest) always
    ///      equals `amount`, so per-round budget conservation is untouched — this
    ///      only redistributes, it never mints or over-credits.
    function _creditReward(address who, uint256 amount) internal {
        if (amount == 0) return;
        uint256 cut = uint256(amount) * REFERRAL_BPS / 10000; // 5%, truncated
        address ref = referral[who];
        address dest = ref == address(0) ? marketingFeeRecipient : ref;
        unclaimedRewards[who]  += amount - cut;
        if (cut > 0) {
            uint256 destUnclaimed = unclaimedRewards[dest] + cut;
            unclaimedRewards[dest] = destUnclaimed;
            emit ReferralPaid(who, dest, cut, _currentRound(), destUnclaimed);
        }
    }

    /**
     * @notice Set the caller's referral pointer. Set-once, immutable.
     * @dev Called directly by the user on this contract (not routed through the hub or engine). msg.sender is the
     *      address whose referral is being registered. A self-referral
     *      (`ref == msg.sender`) is rejected: it serves no purpose now — the
     *      `REFERRAL_BPS` cut (5%) is skimmed from every earner regardless, so
     *      referring yourself neither
     *      avoids the cut nor pays it to you (it would just route to the marketing
     *      wallet, same as having no referral). Zero is likewise rejected. The slot
     *      locks on first set; future setReferral calls revert.
     */
    function setReferral(address ref) external override {
        if (ref == address(0) || ref == msg.sender) revert InvalidReferral();
        if (referral[msg.sender] != address(0)) revert AlreadySet();
        referral[msg.sender] = ref;
        emit ReferralSet(msg.sender, ref);
    }

    /**
     * @notice Best-effort referral set on behalf of `user`, called by the core
     *         from `predictMultipleWithReferral` so a referred client can have
     *         their referral registered on their first prediction.
     * @dev Unlike `setReferral`, this NEVER reverts: a zero/self `ref`, or a
     *      slot that is already set, is a silent no-op so the surrounding
     *      prediction is never blocked. Only a fresh, valid referral is stored.
     */
    function setReferralFor(address user, address ref) external override onlyCore {
        if (ref == address(0) || ref == user) return;
        if (referral[user] != address(0)) return;
        referral[user] = ref;
        emit ReferralSet(user, ref);
    }

    // ========== Scoring Functions ==========

    /**
     * @notice Predict-time commit: snapshot the delegation split AND write
     *         the committed weight for this prediction's (direction, round).
     * @dev Conservation falls out of writing weight at predict time: every
     *      prediction contributes to `totalWeightByDirection` before the
     *      per-round predict deadline, so by the time anyone scores or
     *      claims, the denominator is final. The streak multiplier is
     *      locked using the user's CURRENT streak at predict time (see
     *      `SatoriEngine._makePrediction` — no `+1` look-ahead; rewards the
     *      streak they came in with). Predictions made before a prior
     *      prediction's outcome is known therefore use the not-yet-updated
     *      streak — by design (conservation is preserved; only the
     *      within-side redistribution is timing-dependent).
     *
     *      Does NOT bump `_unsettledPredictionCount`: the caller pre-bumps
     *      once for the whole batch via `bumpUnsettled(user, round, count)`
     *      before its per-stream loop (1 counter-write instead of N).
     */
    function scorePrediction(
        address user,
        uint32 gameId,
        uint256 round,
        uint8 direction,
        uint256 weight
    ) external override onlyCore {
        _scorePredictionCommit(user, gameId, round, direction, weight);
    }

    /**
     * @notice Bulk-bump the per-user pending counter by `count`. Called once
     *         from the engine's predict batch before its per-stream loop
     *         (the loop's commit calls never bump). The counter drives
     *         OpenRound banking in `_accrueDelegatorRewards`: a round the
     *         cursor crosses while the delegate still has an unresolved
     *         prediction is recorded as an OpenRound and revisited on later
     *         claims — so a later-arriving correct
     *         prediction in the same round would otherwise be lost.
     */
    function bumpUnsettled(address user, uint256 round, uint256 count) external override onlyCore {
        _unsettledPredictionCount[user][uint32(round)] += count;
        // Pin what the batch is made with ONCE, before any of its settles credit a
        // reward: a win credited earlier in the batch would otherwise inflate the
        // own power every later commit snapshots (M13). `_roundStake` is also what
        // settle scales by: tokens that leave before the round ends stop counting.
        _flushPool(user);
        uint256 own = _stillBalance(user) + unclaimedRewards[user];
        uint256 power = own + _delegatePowerForRate[user];
        if (power != 0) {
            RoundStake storage rs = _roundStake[user][round];
            rs.power = uint128(power);
            rs.own = uint128(own);
        }
        // Global pending counter is bumped on `SatoriEngine._roundState[round]` by
        // the caller in the same predict transaction.
    }

    /// @dev Commit body for `scorePrediction`: pure delegation-split
    /// snapshot + weight write — no pending-counter mutation
    /// (`bumpUnsettled` covers the whole batch).
    function _scorePredictionCommit(
        address user,
        uint32 gameId,
        uint256 round,
        uint8 direction,
        uint256 weight
    ) internal {
        // Pin the round's gross at predict time, so a step that lands before the
        // round is scored cannot reach it through `_gameRoundAllocation`'s live fallback.
        _ensureRoundBudget(round);
        // Delegation snapshot is per-(user, gameId, round). Stores predictor's
        // full ownPower (balance + unclaimed) and full inbound delegatedPower
        // (drives predictor/delegator split + rate accumulator). Per-stream
        // rawPower lives inline on the engine's packed `userPredictions`
        // slot and is recovered via _predRaw at score time.
        //
        // GAS (review #19): written ONLY when the predictor has inbound
        // delegated power. For a non-delegate the snapshot's sole consumer —
        // _splitReward's `delegatedPower == 0` early-return — reads the same
        // zero from the never-written slot, and ownPower is never read on that
        // path. Skipping saves a cold SSTORE (~22K gas) per predicted game for
        // the common no-delegators case. Predict-time attribution is unchanged:
        // delegators who arrive AFTER predict never share this prediction
        // either way.
        // The staked side as `bumpUnsettled` pinned it for the batch, not the live
        // pool: a stake that leaves between two games of one batch (a game
        // adapter's call out) is in `lostDel`, which settle takes off this
        // figure. Read live after it left, it would be taken off twice, and the
        // stakers who stayed credited more than the win funds.
        RoundStake storage rs = _roundStake[user][round];
        uint256 delegatedPower = uint256(rs.power) - rs.own;
        if (delegatedPower != 0) {
            SatoriTypes.PredictionDelegationInfo storage delInfo = predictionDelegationInfo[user][gameId][round];
            delInfo.ownPower = rs.own;
            delInfo.delegatedPower = uint128(delegatedPower);
        }
        // Commit the per-direction total at predict time. The
        // per-(user, stream, round, direction) weight is NOT stored —
        // it's re-derived at score time from the Prediction struct
        // (`rawPredictionPower * multiplier`). One cold SSTORE saved
        // per prediction (~22K gas); the packed total still needs a
        // read-modify-write because per-stream/round totals are read
        // many times at score time and can't be derived without
        // scanning every user's predictions.
        if (weight > 0) {
            // Total weight per (game, round) drives the per-game allocation
            // distribution at score time — keyed on gameId. `weight` is now just
            // `rawPower × multiplier` (the WEIGHT_SCALE / totalVotes factor was
            // dropped — it cancelled in the share and broke once the round total
            // stopped being locked; see SatoriEngine._deriveWeight). That removed
            // the 1e30-per-prediction case these bounds were sized for, but the
            // checks are kept: they are cheap, and a saturating bucket must fail
            // loudly rather than wrap and mis-split a game's pot.
            uint256 packed = totalWeightPacked[gameId][round];
            uint256 up = packed >> 128;
            uint256 down = packed & DIR_HALF_MASK;
            if (direction == 1) {
                up += weight;
                if (up > DIR_HALF_MASK) revert Overflow();
            } else {
                down += weight;
                if (down > DIR_HALF_MASK) revert Overflow();
            }
            totalWeightPacked[gameId][round] = (up << 128) | down;
            emit GameRoundWeight(gameId, round, up, down);
        }
    }

    /**
     * @notice Decrement the per-user unsettled-prediction counter AND, when
     *         this is the round's LAST finalize and the finalizing prediction
     *         was boosted, cross-call SatoriBounties to clear (and refund) the
     *         per-round boosted-token list.
     * @dev The unsettled-prediction counter stays here because it gates the
     *      delegator-rate walk in `_accrueDelegatorRewards`. The per-round
     *      boosted-token list lives on SatoriBounties; it can only be cleared
     *      once EVERY prediction the user made in `round` has finalized (any
     *      still-pending one could still read it at score time). That moment is
     *      exactly when this counter hits zero. `wasBoosted` (the finalizing
     *      prediction's slot bit, passed by the core) gates the cross-call so
     *      non-boosted finalizes pay nothing. If the round's final finalize is a
     *      non-boosted prediction the list isn't refunded (it's already paid out
     *      and harmless) — a tolerated rare miss, not a correctness issue.
     */
    function notifyPredictionFinalized(address user, uint256 round, bool wasBoosted) external override onlyCore {
        uint32 r = uint32(round);
        uint256 c = _unsettledPredictionCount[user][r];
        if (c == 0) revert NoPendingPrediction();
        uint256 nc = c - 1;
        _unsettledPredictionCount[user][r] = nc;

        if (nc == 0 && wasBoosted) {
            ISatoriBounties(satoriBounties).clearRoundBountyList(user, round);
        }
    }

    /**
     * @notice Score-time eager credit for a CORRECT prediction.
     * @dev Bounty credit is per-prediction, gated on the `wasBoosted` slot
     *      bit the core snapshotted at predict time (see below). Per-token
     *      credit is NOT done eagerly here for the whole stream; bounty
     *      capture/payout is delegated to `ISatoriBounties.creditBountyForWin`,
     *      which works off the user's actual stake
     *      (`bountyStake` / `userStakedTokens` and the round's
     *      `boostedTokensInRound`). Non-boosted predictions skip the bounty
     *      pass entirely (zero extra gas) — defeats the shitcoin-spam attack.
     *
     *      This call:
     *      1. Computes the SATORI reward at score-time totals.
     *      2. Splits SATORI predictor-vs-delegators (no platform fee here — the
     *         platform/dev take now lives in the immutable SatoriToken), credits
     *         the user and writes the per-round delegator-rate accumulator.
     *      3. For each token the user actually staked
     *         (`userStakedTokens` / `boostedTokensInRound`) that the
     *         game has funded, the bounty contract lazy-drips that token
     *         for the round and credits the user's boost-aware
     *         stake-share.
     */
    function scoreCorrectPrediction(
        address user,
        uint32 gameId,
        uint256 round,
        uint8 direction,
        uint256 weight,
        bool wasBoosted,
        bool named
    ) external override onlyCore {
        // Bounty pass runs FIRST, regardless of weight. Gated per-prediction on
        // `wasBoosted` (the slot bit the core set when applyBoost snapshotted),
        // NOT on any per-game flag — so a non-boosted prediction (never-funded
        // OR drained-and-cleaned game) does zero bounty work, and cleanup can't
        // strand a boosted prediction's captured pot. On a boosted prediction
        // the share is pure stake-share (`pot × userStake / totalStake`), so no
        // SATORI-side numbers are passed — just (user, game, round).
        if (wasBoosted) {
            ISatoriBounties(satoriBounties).creditBountyForWin(user, gameId, uint32(round));
        }

        // No-op the SATORI credit path if no weight was committed at predict
        // time. The caller (SatoriEngine._scorePreviousPrediction) re-derives the weight from
        // the Prediction struct; we trust the value rather than re-look it up.
        if (weight == 0) return;

        // Held to the round's end: power that left before it (own tokens sent,
        // staked-in tokens sent or unstaked) no longer counts. The round's totals
        // keep the full weight, so the lost share is paid to nobody.
        {
            RoundStake storage rs = _roundStake[user][round];
            uint256 lost = uint256(rs.lostOwn) + rs.lostDel;
            if (lost != 0) {
                if (lost >= rs.power) return;
                weight = weight * (rs.power - lost) / rs.power;
                if (weight == 0) return;
            }
        }

        // Eager SATORI credit. Allocation and delegation split are per-game
        // (different games on the same stream have different vote weights
        // and predictor pools), so this path keys on gameId.
        uint256 reward = _computeReward(gameId, round, weight, direction, named);
        if (reward > 0) {
            (uint256 u, uint256 delegatorsShare, uint256 d) = _splitReward(user, gameId, round, reward);
            _creditReward(user, u); // predictor's own share pays the referral skim
            emit RewardSplit(user, gameId, round, u, delegatorsShare, unclaimedRewards[user]);
            // The only SATORI commit point: the hub's step counter must see every
            // general-lane reward here and nowhere else (claims only drain it).
            ISatoriCore(satoriCore).noteIssued(u + d);
        }
    }

    /**
     * @notice Adapter-game predict-time commit (score/total model). Writes the
     *         delegation snapshot for the predictor/delegator split and marks
     *         the (user, gameId, round) bet pending. No bucket/weight is stored
     *         — the share is decided entirely at score time by the adapter,
     *         bounded by the protocol's pin + cap. Used by the engine's adapter
     *         dispatch in lieu of `scorePrediction` (reserved for the
     *         type-0 binary path). Does NOT bump the per-user pending counter
     *         (the caller pre-bumps once via `bumpUnsettled`).
     */
    function recordAdapterPrediction(
        address user,
        uint32 gameId,
        uint256 round,
        bool boosted
    ) external override onlyCore {
        _recordAdapterCommit(user, gameId, round, boosted);
    }

    /// @dev Commit body for `recordAdapterPrediction`: mark pending. No
    /// delegation snapshot (an adapter game pays no SATORI, so nothing would
    /// read it) and no per-bet SATORI weight state (the score/total
    /// model decides the share at score time); no pending-counter mutation
    /// (the caller pre-bumps via `bumpUnsettled`). The bounty
    /// stake is NOT snapshotted here — the core snapshots the round's single
    /// ACTIVE bounty token via `snapshotAdapterStake` BEFORE `record`, and passes
    /// the resulting `boosted` bit (stake > 0) in here. The boosted bit is folded
    /// into `_adapterPending` so the score-time credit fires only for bets that
    /// actually snapshotted a stake.
    function _recordAdapterCommit(
        address user,
        uint32 gameId,
        uint256 round,
        bool boosted
    ) internal {
        _flushPool(user);
        // Mark the bet pending so score can pay it exactly once. The protocol —
        // not the adapter — owns double-pay prevention. 2 = pending-boosted,
        // 1 = pending-unboosted.
        _adapterPending[user][gameId][round] = boosted ? 2 : 1;
    }

    /**
     * @notice Adapter-game score-time entry. Consumes the protocol-recorded
     *         pending bet and credits the game's BOUNTY, if it had one.
     * @dev    It pays no SATORI, and there is no code here that could. An
     *         adapter game cannot hold vote weight — `SatoriVoting.vote` reverts
     *         `GameNotMintEligible` for any `gameTypeIdOf != 0`, and weight is
     *         written nowhere else — so `_gameRoundAllocation` yields 0, its
     *         pool is 0, and every payout computed from it is 0. It credits only
     *         the game's BOUNTY (separately funded escrow, stake-weighted,
     *         independent of any SATORI outcome).
     */
    function scoreAdapterPrediction(
        address user,
        uint32 gameId,
        uint256 round,
        uint256 userScore,
        uint256 bountyTotal
    ) external override onlyCore returns (bool finalized, bool wasBoosted) {
        // NOT finalized: these no-ops must NOT decrement the caller's shared
        // unsettled counter (F1). Off-chain games never pay through this lane;
        // an s == 0 slot means the user has no pending on this game/round (or a
        // hostile adapter is reporting a phantom finalize).
        uint8 s = _adapterPending[user][gameId][round];
        if (s == 0) return (false, false);              // not pending / already scored
        _adapterPending[user][gameId][round] = 0;       // consume → no double-pay
        finalized = true;                               // a real pending was consumed
        wasBoosted = (s == 2);

        // Bounty credit is STAKE-weighted, and gated on `wasBoosted` plus a
        // positive `bountyTotal` — never on any SATORI outcome. That
        // independence used to be the subtle part, because a boosted bet could
        // win nothing on SATORI and still win its bounty. With the mint lane
        // gone it is simply the whole function.
        // `userScore` is the accuracy returned by the adapter; SatoriBounties pays
        // pot × (userScore × stake) / bountyTotal for the round's active token,
        // pinning `bountyTotal` first-scorer and capping the running paid.
        if (wasBoosted && satoriBounties != address(0) && bountyTotal > 0) {
            ISatoriBounties(satoriBounties).creditAdapterBounty(user, gameId, round, userScore, bountyTotal);
        }

        return (true, wasBoosted);
    }


    /// @dev Auth + lockout check for `_claimFor` (SATORI mint). Returns the
    ///      current round so callers don't have to read it again.
    ///      Unclaimed rewards count toward prediction power, so once the owner has
    ///      predicted this round they may leave only to the owner, and a fee only to
    ///      the official relayer: a self-chosen relayer taking the whole bucket as
    ///      its "fee" would carry the same power to a second wallet.
    function _checkClaimAuth(address owner, address caller, address recipient, address feeTo, uint256 fee)
        internal view returns (uint256 currentRound)
    {
        currentRound = _currentRound();
        address ownerDelegate = claimDelegateInfo[owner];
        if (caller != owner) {
            if (ownerDelegate != caller && (ownerDelegate != address(0) || recipient != owner)) revert Unauthorized();
        } else {
            if (ownerDelegate != address(0) && ownerDelegate != owner) revert ClaimDelegatedAway();
        }
        if (_unsettledPredictionCount[owner][uint32(currentRound)] > 0) {
            if (recipient != owner) revert ClaimElsewhereAfterPredicting();
            if (fee > 0 && feeTo != officialRelayer) revert FeeNotToOfficialRelayer();
        }
    }

    // ========== Reward Distribution ==========

    /// @notice Split a predictor's SATORI reward between the predictor and
    /// their delegators. No platform fee here — the platform/dev take now lives
    /// in the immutable SatoriToken; this split is purely predictor-vs-delegators.
    /// @dev Returns the predictor's portion and the delegators' share, which is
    /// committed in full to the pull-rate accumulator. The predictor keeps
    /// their own-power portion in full plus a bonus on the delegated portion
    /// equal to their chosen `predictorFeeBps` (default 10%).
    function _splitReward(
        address user,
        uint32 gameId,
        uint256 round,
        uint256 totalReward
    ) internal returns (uint256 userPortion, uint256 delegatorsShare, uint256 committedDelegatorShare) {
        // The snapshot (ownPower, delegatedPower) is kept after _splitReward
        // reads it — used at claim time by the delegator-rate accrual to
        // reconstruct each round's split ratio. (Previously also held
        // `sumPower` as rawPower; that's now on the engine's packed slot,
        // recovered by the predictions(...) view via _predRaw.)
        SatoriTypes.PredictionDelegationInfo storage delInfo = predictionDelegationInfo[user][gameId][round];

        if (delInfo.delegatedPower == 0) {
            return (totalReward, 0, 0);
        }

        // Each side less what left it before the round ended (`totalReward` is
        // already scaled by the same amounts), so stakers who stayed are paid as
        // if nobody had left.
        uint256 delegatedPower = delInfo.delegatedPower;
        uint256 delegatedReward;
        {
            RoundStake storage rs = _roundStake[user][round];
            uint256 lostDel = rs.lostDel;
            delegatedPower = delegatedPower > lostDel ? delegatedPower - lostDel : 0;
            if (delegatedPower == 0) return (totalReward, 0, 0);
            uint256 lostOwn = rs.lostOwn;
            uint256 ownPower = delInfo.ownPower;
            ownPower = ownPower > lostOwn ? ownPower - lostOwn : 0;
            delegatedReward = (totalReward * delegatedPower) / (ownPower + delegatedPower);
        }

        {
            // Predictor's cut of the delegated portion = their chosen rate
            // (default 10%). At an explicit 0 the carve-out is skipped
            // entirely and delegators take the full delegated portion.
            uint16 feeBps = _effectivePredictorFee(predictorFeeStored[user]);
            if (feeBps == 0) {
                delegatorsShare = delegatedReward;
                userPortion = totalReward - delegatedReward;
            } else {
                uint256 predictorBonus = (delegatedReward * feeBps) / 10000;
                delegatorsShare = delegatedReward - predictorBonus;
                userPortion = (totalReward - delegatedReward) + predictorBonus;
            }
        }

        // Per-round delegator rate accumulator: the delegators' pot divided by the
        // delegated power snapshotted at predict time (never the live pool, which
        // a delegator leaving in between would shrink), so each delegator pulls
        // `capital × rate` in `_accrueDelegatorRewards`, pro rata to capital.
        // `delegatedPower != 0` here, so nothing evaporates.
        if (delegatorsShare > 0) {
            uint256 rateAdded = Math.mulDiv(delegatorsShare, SATORI_RATE_SCALE, delegatedPower);
            _delegatorRewardRatePerRound[user][round] += rateAdded;
            committedDelegatorShare = delegatorsShare;
            emit DelegatorRateAccrued(user, gameId, round, delegatedPower, rateAdded);
        }
    }

    // ========== Reward Claiming Functions ==========

    /**
     * @notice Claim rewards for `owner` to `recipient` (self-claim path).
     * @dev Self-claim only — `owner` is both the address whose unclaimed
     *      bucket is drained AND the original caller (`SatoriHub.claim()`
     *      passes `msg.sender` here under `onlyCore`). Claim delegation
     *      lives separately on `claimFor(owner, recipient)` below.
     */
    function claim(address owner, address recipient) external override onlyCore nonReentrant returns (uint256) {
        return _claimFor(owner, owner, recipient, address(0), 0);
    }

    /// @notice Self-claim that mints `fee` of the bucket to `feeTo` and the rest
    ///         to `recipient`. The hub's gasless relay uses it so a transfer-locked
    ///         wallet can still pay the relayer: nothing moves out of the wallet.
    function claimWithFee(address owner, address recipient, address feeTo, uint256 fee)
        external override onlyCore nonReentrant returns (uint256)
    {
        return _claimFor(owner, owner, recipient, feeTo, fee);
    }

    /**
     * @notice Claim `owner`'s rewards to `recipient`. `caller` is the owner's named
     *         claimer (any recipient), or anyone when no claimer is named and
     *         `recipient == owner`. A wallet that names itself opts out.
     */
    function claimFor(address owner, address caller, address recipient) external override onlyCore nonReentrant returns (uint256) {
        return _claimFor(owner, caller, recipient, address(0), 0);
    }

    /// @dev NOTE (audit F30 — accepted, working-as-intended): `recipient` is
    ///      DELIBERATELY caller-chosen for the owner and its named claimer, not
    ///      pinned to `owner`: locked wallets claim to a second wallet to get
    ///      rewards they can spend, and a claimer directing the rewards is the point
    ///      of naming one (consent-gated by `delegateClaimAbility`; while set the
    ///      owner can't self-claim). Do NOT pin it to `owner` — that breaks both.
    ///      Two limits only (`_checkClaimAuth`): a caller who is neither may claim
    ///      only to `owner`, and after the owner predicts this round, nothing goes
    ///      elsewhere (SatoriEngine#10).
    function _claimFor(address owner, address caller, address recipient, address feeTo, uint256 fee) internal returns (uint256) {
        if (recipient == address(0)) revert BadInput();
        uint256 currentRound = _checkClaimAuth(owner, caller, recipient, feeTo, fee);

        // v5: no `_settleRewards(owner)` — eager credit at score time keeps
        // `unclaimedRewards[owner]` always current. The delegator-rate walk
        // is still needed to fold the delegator's slice of any delegate
        // wins into their bucket.
        _accrueDelegatorRewards(owner);

        uint256 totalRewards = unclaimedRewards[owner];
        if (fee > totalRewards) revert BadInput();
        // Pay what the lane can still mint and leave the rest in the bucket for a
        // later claim, like the merkle lane does. With no headroom at all the mint
        // below still reverts BudgetExceeded.
        uint256 headroom = _onChainHeadroom();
        if (headroom != 0 && totalRewards > headroom) {
            if (fee > headroom) revert BadInput();
            unclaimedRewards[owner] = totalRewards - headroom;
            totalRewards = headroom;
            if (fee > 0) _rewardMint(feeTo, fee);
            _rewardMint(recipient, totalRewards - fee);
        } else if (totalRewards > 0) {
            unclaimedRewards[owner] = 0;
            // No referral split here anymore: the 5% cut is taken eagerly at
            // credit time (`_creditReward`), so `unclaimedRewards[owner]` is
            // already net of it — and the referral's own cut sits in ITS bucket,
            // to be claimed the same way. Claim simply mints the whole net bucket.
            if (fee > 0) _rewardMint(feeTo, fee);
            _rewardMint(recipient, totalRewards - fee);
        }

        emit RewardsClaimed(owner, recipient, totalRewards, currentRound);
        return totalRewards;
    }

    /// @dev What `SatoriHub.rewardMint` still accepts from this contract: the
    ///      mirror of its check `onChainMinted + amount + merkleReserveCumulative
    ///      <= generalAccrued`.
    function _onChainHeadroom() private view returns (uint256) {
        uint256 used = IHubLaneView(satoriCore).onChainMinted() + IHubLaneView(satoriCore).merkleReserveCumulative();
        uint256 accrued = ITokenLaneView(satoriToken).generalAccrued();
        return accrued > used ? accrued - used : 0;
    }

    /// @dev Walk every delegation period and accrue per-round delegator shares.
    ///      Under eager credit, `_delegatorRewardRatePerRound[delegate][round]`
    ///      is populated by `scoreCorrectPrediction` as soon as the delegate
    ///      is scored. Non-winning rounds are a single zero-SLOAD pass-through.
    ///
    ///      Pending-round handling: the walk does NOT halt at rounds where the
    ///      delegate still has unfinalized predictions. Instead it banks the
    ///      rate-as-of-now, records an `OpenRound(round, banked)` entry on
    ///      the period, and continues. Each subsequent claim's first step is
    ///      `_replayOpenRounds` — it collects any rate growth as a delta and
    ///      pops entries whose round has since closed. Net result: a dark
    ///      stream stops nothing — the delegator gets what's scored now and
    ///      the delta later (or no delta at all, if the stream never returns).
    /// @notice A8: per-call cap on rounds walked by `_accrueDelegatorRewards`.
    ///         Bounds the gas a long-lapse delegator pays on their first
    ///         claim after a multi-year inactivity. Hitting the cap returns
    ///         control with the cursors advanced — a subsequent claim picks
    ///         up where this one stopped. 512 rounds = 512 days ≈ 1.4 years
    ///         at the 24-hour round cadence; a five-year lapse clears in
    ///         ~4 claims.
    /// @dev Sized from measurement, not guesswork (2026-08-12). A walked round
    ///      costs ~10.1k gas idle and ~8.6k on a winning round. `_accrueDelegatorRewards`
    ///      gives the open-round REPLAY its own budget of the same size, so a
    ///      single claim can walk 2× this. At the old 1024 that was ~21M against
    ///      a 30M block — enough headroom to be a bug rather than a margin. 512
    ///      lands the worst case near 11M (~38% of a block) and still clears 512
    ///      days (≈ 1.4 years) of backlog per call at the 24-hour cadence; a
    ///      five-year lapse
    ///      drains in ~4 claims, which the resumable cursors already support.
    uint256 internal constant MAX_DELEGATOR_ROUNDS_PER_CALL = 512;

    /// @dev The per-call round budget, as a function so tests can override it to
    ///      a small value and exercise the cap/resumption cheaply.
    function _maxDelegatorRoundsPerCall() internal view virtual returns (uint256) {
        return MAX_DELEGATOR_ROUNDS_PER_CALL;
    }

    function _accrueDelegatorRewards(address user) internal {
        DelegationPeriod[] storage periods = _delegationPeriods[user];
        uint24 nowRound = uint24(_currentRound());
        uint256 len = periods.length;
        uint256 start = _firstActiveDelegationPeriod[user];

        // Accumulate every per-round share locally and apply ONE pair of
        // sstore's at the end (user bucket + global counter), instead of
        // one pair per round in the inner loop. With long-lived delegations
        // this saves N × (5k + 5k) gas where N is rounds covered.
        uint256 sumAccrued = 0;
        uint256 roundsWalked = 0;
        uint256 replayWalked = 0;   // F6: a SEPARATE per-call budget for the open-round replay.
        uint256 maxPerCall = _maxDelegatorRoundsPerCall();
        bool capHit = false;

        for (uint256 i = start; i < len && !capHit; i++) {
            DelegationPeriod storage p = periods[i];

            // First: replay any rounds we previously crossed while their rate
            // could still grow. Pay deltas and pop closed entries. Capped +
            // resumable (F6): the replay has its OWN per-call budget, so a large
            // open-round backlog can neither exceed block gas nor starve the main
            // round walk below; it resumes from p.replayCursor on the next call.
            if (replayWalked < maxPerCall) {
                (uint256 d, uint256 ex) = _replayOpenRounds(p, maxPerCall - replayWalked);
                sumAccrued += d;
                replayWalked += ex;
            }

            uint24 from = p.nextClaimRound;
            if (from < p.startRound) from = p.startRound;

            // Closed periods walk up to but not including endRound — the
            // close-out path subtracts the delegator's contribution from the
            // rate pool synchronously on endRound, so the close-day rate is
            // sized as if they're already out and crediting their period for
            // that day would be phantom mint. Open periods walk up to but
            // not including the current round (rates may not be final yet —
            // predictor could win on more streams).
            uint24 to;
            if (p.endRound != 0) {
                to = p.endRound - 1;
            } else {
                to = nowRound - 1;
            }

            if (from > to) {
                p.nextClaimRound = to + 1;
                continue;
            }

            // No forfeiture cutoff: delegators can claim indefinitely,
            // matching predictors. The per-call cap (A8) lets a long-lapse
            // claimer pay bounded gas; the cursor (`p.nextClaimRound = r`
            // at the end of the while) resumes on the next call.

            address delegate = p.delegate;
            uint24 r = from;
            // Carry an index into the checkpoints instead of rescanning them from
            // the newest every round (M14). Rounds only increase, so `k` (how many
            // checkpoints are at or before `r`) only moves forward: one binary
            // search per period, then O(1) per round.
            Checkpoint[] storage cps = p.checkpoints;
            uint256 nCp = cps.length;
            uint256 k = type(uint256).max;
            while (r <= to) {
                if (roundsWalked >= maxPerCall) {
                    capHit = true;
                    break;
                }
                uint256 rate = _delegatorRewardRatePerRound[delegate][r];
                // Hoist the rate check so non-winning rounds skip the
                // checkpoint lookup entirely.
                if (rate > 0) {
                    if (k == type(uint256).max) k = _checkpointsAtOrBefore(cps, r);
                    while (k < nCp && cps[k].round <= r) k++;
                    uint256 bal = k == 0 ? p.startBalance : uint256(cps[k - 1].value);
                    if (bal > 0) {
                        uint256 credit = Math.mulDiv(bal, rate, SATORI_RATE_SCALE);
                        if (credit > 0) {
                            sumAccrued += credit;
                        }
                    }
                }
                // Pending check AFTER the credit — if the round still has
                // unfinalized predictions by this delegate, record the
                // banked rate so subsequent claims can collect any deltas.
                if (_unsettledPredictionCount[delegate][r] > 0) {
                    p.openRounds.push(OpenRound({ round: r, banked: uint224(rate) }));
                }
                r++;
                roundsWalked++;
            }
            p.nextClaimRound = r;
        }

        // Single sstore instead of one per round.
        if (sumAccrued > 0) {
            _creditReward(user, sumAccrued); // delegator's accrued share pays the referral skim
            emit DelegatorRewardsAccrued(user, sumAccrued, unclaimedRewards[user]);
        }

        // Advance the cursor past any leading periods that are fully retired
        // (closed AND nextClaimRound has reached endRound AND no open-round
        // entries left to revisit). Periods with surviving open rounds may
        // still grow on future claims, so they're not safe to skip yet.
        uint256 cur = start;
        while (cur < len) {
            DelegationPeriod storage p2 = periods[cur];
            if (
                p2.endRound != 0 &&
                p2.nextClaimRound >= p2.endRound &&
                p2.openRounds.length == 0
            ) {
                cur++;
            } else {
                break;
            }
        }
        if (cur != start) _firstActiveDelegationPeriod[user] = cur;
    }

    /// @dev Walk this period's `openRounds`: for each entry, credit any rate
    ///      growth since it was banked, and pop the entry if the round has
    ///      since closed (counter hit zero). Swap-pop preserves the gas refund
    ///      on the trailing slot.
    ///
    ///      F6 — bounded + resumable. Examines at most `budget` entries per call
    ///      (the caller shares this out of a per-call replay budget), starting
    ///      from `p.replayCursor`, so an arbitrarily long open-round backlog can
    ///      never blow the block gas limit. On a full pass (cursor reaches the
    ///      end) the cursor resets to 0 so the next call re-collects deltas from
    ///      the front; on a partial pass it saves the resume index. Returns the
    ///      delta credited and the number of entries `examined` (charged to the
    ///      budget). Invariant across a pass: [0, cursor) are examined-and-still-
    ///      open, [cursor, n) are not-yet-examined; swap-pop keeps it as the
    ///      swapped-in entry (from the unexamined tail) lands at the cursor.
    function _replayOpenRounds(DelegationPeriod storage p, uint256 budget)
        internal returns (uint256 delta, uint256 examined)
    {
        uint256 n = p.openRounds.length;
        if (n == 0) { p.replayCursor = 0; return (0, 0); }
        if (budget == 0) return (0, 0);
        address delegate = p.delegate;
        uint256 i = p.replayCursor;
        if (i >= n) i = 0; // cursor stale (list shrank since last call) -> fresh pass
        while (i < n && examined < budget) {
            OpenRound storage o = p.openRounds[i];
            uint24 r = o.round;
            uint256 currentRate = _delegatorRewardRatePerRound[delegate][r];
            uint256 banked = uint256(o.banked);
            if (currentRate > banked) {
                uint256 bal = _lookupBalanceAt(p, r);
                if (bal > 0) {
                    uint256 add = Math.mulDiv(bal, currentRate - banked, SATORI_RATE_SCALE);
                    if (add > 0) {
                        delta += add;
                    }
                }
                o.banked = uint224(currentRate);
            }
            examined++;
            if (_unsettledPredictionCount[delegate][r] == 0) {
                // Round closed — pop the entry. Swap-pop so the popped slot
                // is the trailing one (gas refund), and re-process index i
                // since a new entry now lives there.
                uint256 last = n - 1;
                if (i != last) {
                    p.openRounds[i] = p.openRounds[last];
                }
                p.openRounds.pop();
                n--;
                // Do not increment i.
            } else {
                i++;
            }
        }
        // Full pass (reached the end) -> reset for the next call; else resume at i.
        p.replayCursor = uint24(i >= n ? 0 : i);
    }

    // ========== Lens read surface (raw delegation-walk state) ==========

    function delegationPeriodsLength(address user) external view returns (uint256) {
        return _delegationPeriods[user].length;
    }

    /// @notice F6 resume index into a period's openRounds for the capped replay.
    function delegationReplayCursor(address user, uint256 i) external view returns (uint256) {
        return _delegationPeriods[user][i].replayCursor;
    }

    function firstActiveDelegationPeriod(address user) external view returns (uint256) {
        return _firstActiveDelegationPeriod[user];
    }

    function delegationPeriodAt(address user, uint256 i)
        external view
        returns (
            address delegate,
            uint24 startRound,
            uint24 endRound,
            uint24 nextClaimRound,
            uint256 startBalance,
            uint256 checkpointsLength,
            uint256 openRoundsLength
        )
    {
        DelegationPeriod storage p = _delegationPeriods[user][i];
        return (
            p.delegate, p.startRound, p.endRound, p.nextClaimRound,
            p.startBalance, p.checkpoints.length, p.openRounds.length
        );
    }

    function delegationCheckpointAt(address user, uint256 i, uint256 j)
        external view returns (uint24 round, uint224 value)
    {
        Checkpoint storage cp = _delegationPeriods[user][i].checkpoints[j];
        return (cp.round, cp.value);
    }

    function delegationOpenRoundAt(address user, uint256 i, uint256 j)
        external view returns (uint24 round, uint224 banked)
    {
        OpenRound storage o = _delegationPeriods[user][i].openRounds[j];
        return (o.round, o.banked);
    }

    function delegatorRewardRatePerRound(address delegate, uint256 round) external view returns (uint256) {
        return _delegatorRewardRatePerRound[delegate][round];
    }

    // ========== Effective-Balance Helpers ==========

    /// @dev Effective delegated balance for period `p` at round `r`. Returns
    ///      the value of the latest checkpoint with round <= r, falling back
    ///      to the period's startBalance if no such checkpoint exists.
    function _lookupBalanceAt(DelegationPeriod storage p, uint24 r) internal view returns (uint256) {
        Checkpoint[] storage cps = p.checkpoints;
        uint256 k = _checkpointsAtOrBefore(cps, r);
        return k == 0 ? p.startBalance : uint256(cps[k - 1].value);
    }

    /// @dev How many checkpoints sit at or before round `r`. Checkpoint rounds only
    ///      increase, so this is a binary search: a delegator with a long history
    ///      costs O(log n) per lookup instead of a scan of everything newer.
    function _checkpointsAtOrBefore(Checkpoint[] storage cps, uint24 r) internal view returns (uint256) {
        uint256 lo = 0;
        uint256 hi = cps.length;
        while (lo < hi) {
            uint256 mid = (lo + hi) / 2;
            if (cps[mid].round <= r) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }

    /// @dev Append or overwrite the checkpoint at the given round. Multiple
    ///      same-day receipts collapse into a single cp(today+1) holding the
    ///      cumulative effective value.
    function _writeCheckpoint(Checkpoint[] storage cps, uint24 r, uint256 v) internal {
        uint224 vNarrow = uint224(v);
        uint256 n = cps.length;
        if (n > 0 && cps[n - 1].round == r) {
            cps[n - 1].value = vNarrow;
        } else {
            cps.push(Checkpoint({round: r, value: vNarrow}));
        }
    }

    function _currentRound() private view returns (uint256) {
        return ISatoriCore(satoriCore).getCurrentRound();
    }

    function _rewardMint(address recipient, uint256 amount) private {
        ISatoriCore(satoriCore).rewardMint(recipient, amount);
    }

    function _balanceOf(address user) private view returns (uint256) {
        return ISatoriCore(satoriCore).balanceOf(user);
    }

    /// @dev The round's reward denominator. Now owned by SatoriVoting, which
    ///      accumulates it across the round as each game's first predictor
    ///      arrives, rather than by the engine locking a heap total up front.
    ///      Reverts `RoundNotFinal` if `round` is still open — scoring an open
    ///      round would divide by a partial total and over-pay.
    function _roundTotals(uint256 round) private view returns (uint256) {
        return ISatoriVoting(satoriVoting).roundDenominator(round);
    }

    /// @dev Activate any pending pool increment whose activation round has
    ///      arrived, folding it into _delegatePowerForRate. Callers run this
    ///      before reading or mutating the pool so the pre/post invariants
    ///      hold (pool == Σ effective(delegator, today) after any flush).
    function _flushPool(address delegate) internal {
        Pending storage pend = _delegatePoolPending[delegate];
        if (pend.activationRound == 0) return;
        uint24 nowRound = uint24(_currentRound());
        if (nowRound >= pend.activationRound) {
            _delegatePowerForRate[delegate] += pend.amount;
            pend.amount = 0;
            pend.activationRound = 0;
        }
    }

    /**
     * @notice Compute the exact reward for a user on a specific game/round/direction.
     * @dev The totals are final: the engine scores a prediction only after its
     *      round ends. Every game-round credits at most its slice.
     */
    function _computeReward(
        uint32 gameId,
        uint256 round,
        uint256 userWeight,
        uint8 direction,
        bool named
    ) internal view returns (uint256) {
        if (userWeight == 0) return 0;

        uint256 _packedW = totalWeightPacked[gameId][round];
        uint256 totalWeight = direction == 1 ? (_packedW >> 128) : (_packedW & DIR_HALF_MASK);
        if (totalWeight == 0) return 0;

        // Eligibility + the nominal slice are governed by the round's OWN
        // recorded set (`eligibilityRound` is the identity — see
        // SatoriEngine.eligibilityRound). `nominalAllocation` = budget × votes /
        // ALL-eligible-votes; `gameVotes` is this game's snapshot weight.
        // `nominalAllocation == 0` ⇒ the game isn't in the snapshot.
        // (`totalWeight`/`userWeight` keep round R's divisor; it cancels in
        // userWeight/totalWeight, so its index is moot.)
        // Pool sizing (shared helper): the game's share of the round budget.
        // Nothing is skimmed on the way.
        (uint256 streamPool, , ) = _gameRoundAllocation(gameId, round);
        if (streamPool == 0) return 0;
        uint256 other = direction == 1 ? (_packedW & DIR_HALF_MASK) : (_packedW >> 128);
        if (named) {
            // Pari-mutuel: a side is paid only in proportion to what the OTHER
            // side committed, so a crowd that merely agrees with itself (the
            // counter is self-referential) draws nothing. Each unit on the
            // winning side is matched by at most one unit of the losing side, so
            // a dust wallet alone on the thin side earns dust, not the slice.
            // UP pool + DOWN pool is at most streamPool.
            uint256 smaller = totalWeight < other ? totalWeight : other;
            streamPool = (streamPool * smaller) / (totalWeight + other);
        } else {
            // Each prediction is scored on the values after its own hour, so an
            // UP and a DOWN made at different hours of one round can both win:
            // divide by both sides, or the round pays up to twice its slice.
            // The engine passes a right prediction's weight scaled so that the
            // slice goes to the round's right predictions alone
            // (`SatoriEngine._credit`).
            totalWeight += other;
        }
        return (streamPool * userWeight) / totalWeight;
    }

    // ========== Prediction Delegation Functions ==========

    /// The token's transfer hook, by way of SatoriEngine.onTransfer, which passes
    /// a side only if that wallet is marked participated (zero otherwise). Must not fail:
    /// SatoriController lets the transfer through all the same, and a move that
    /// went unrecorded could count twice. Keeps what has left a prediction made
    /// this round, and a staker's stake in its predictor's pool.
    function syncPredictionDelegation(address from, address to, uint256 value) external override onlyCore {
        // A zero-value move changes nothing, and `transfer(victim, 0)` is free for
        // anyone, so it must not write a checkpoint or pending entry (M14).
        if (value == 0) return;
        uint24 today = uint24(_currentRound());

        if (from != address(0)) {
            uint256 bal = _balanceOf(from);
            RoundStake storage rs = _roundStake[from][today];
            if (rs.power != 0) {
                uint256 backing = bal + unclaimedRewards[from];
                if (backing < rs.own && rs.own - backing > rs.lostOwn) rs.lostOwn = uint128(rs.own - backing);
            }
            _stakerSent(from, bal, today);
        }

        if (to != address(0)) {
            // Receipts to a staker count from the NEXT round: a checkpoint at
            // today+1 and the predictor's pending bucket. The rate pool itself
            // is not bumped, so same-day predictions still see the pre-receipt
            // pool and pool == Σ effective holds.
            address predDelegate = predictionDelegateInfo[to].delegate;
            if (predDelegate != address(0)) {
                PredictionDelegate storage di = predictionDelegateInfo[predDelegate];
                uint256 newPower = uint256(di.power) + value;
                if (newPower > type(uint96).max) revert Overflow();
                di.power = uint96(newPower);

                // Flush any prior pending so the bucket only holds today+1
                // activations after this call.
                _flushPool(predDelegate);
                uint24 activation = today + 1;

                Pending storage pend = _delegatePoolPending[predDelegate];
                if (pend.activationRound == activation) {
                    pend.amount = uint224(uint256(pend.amount) + value);
                } else {
                    pend.amount = uint224(value);
                    pend.activationRound = activation;
                }

                // Stamp a per-delegator checkpoint at the activation round,
                // CUMULATIVELY across same-round receipts. If a checkpoint
                // already sits at `activation` (a prior same-round receipt), add
                // `value` to ITS current value — it already includes the earlier
                // receipt(s). Recomputing from `_lookupBalanceAt(today)` would
                // re-read the PRE-receipt startBalance (the activation cp at
                // today+1 is invisible at today) and OVERWRITE the cp, silently
                // dropping the earlier receipt (audit adv_15). This keeps
                // cp(today+1) == startBalance + Σ same-round receipts, matching
                // the pool pending accumulated above, so pool == Σ effective.
                uint256 pLen = _delegationPeriods[to].length;
                if (pLen > 0) {
                    DelegationPeriod storage p = _delegationPeriods[to][pLen - 1];
                    if (p.endRound == 0) {
                        uint256 cpLen = p.checkpoints.length;
                        uint256 base = (cpLen > 0 && p.checkpoints[cpLen - 1].round == activation)
                            ? uint256(p.checkpoints[cpLen - 1].value)
                            : _lookupBalanceAt(p, today);
                        _writeCheckpoint(p.checkpoints, activation, base + value);
                    }
                }
                emit DelegatePowerSynced(predDelegate, to, value, activation, newPower);
            }
        }
    }

    /// A staker's balance fell to `bal`. Its stake is the LOWEST balance of the
    /// round: what counts today drops at once (pool, today's checkpoint), what
    /// was waiting for tomorrow drops first (pending bucket, tomorrow's
    /// checkpoint). The mirror of the receipt branch above; keep
    /// pool == Σ effective and pending == Σ (recorded - effective) in step with it.
    function _stakerSent(address from, uint256 bal, uint24 today) private {
        address delegate = predictionDelegateInfo[from].delegate;
        if (delegate == address(0)) return;
        DelegationPeriod[] storage periods = _delegationPeriods[from];
        DelegationPeriod storage p = periods[periods.length - 1];
        Checkpoint[] storage cps = p.checkpoints;
        uint256 n = cps.length;
        uint256 recorded = n > 0 ? uint256(cps[n - 1].value) : p.startBalance;
        // Only tokens the hook never booked left.
        if (bal >= recorded) return;

        _flushPool(delegate);
        uint256 eff = _lookupBalanceAt(p, today);
        uint256 newEff = bal < eff ? bal : eff;

        PredictionDelegate storage di = predictionDelegateInfo[delegate];
        uint256 gone = recorded - bal;
        di.power = uint96(di.power > gone ? di.power - gone : 0);

        if (n > 0 && cps[n - 1].round > today) {
            Pending storage pend = _delegatePoolPending[delegate];
            pend.amount = uint224(uint256(pend.amount) - ((recorded - eff) - (bal - newEff)));
            if (pend.amount == 0) pend.activationRound = 0;
            cps.pop();
        }
        if (newEff != eff) {
            _delegatePowerForRate[delegate] -= eff - newEff;
            _writeCheckpoint(cps, today, newEff);
            // The predictor already predicted this round with it.
            RoundStake storage rs = _roundStake[delegate][today];
            if (rs.power != 0) rs.lostDel += uint128(eff - newEff);
        }
        if (bal != newEff) _writeCheckpoint(cps, today + 1, bal);
        emit DelegatePowerSynced(delegate, from, gone, today, di.power);
    }

    /// The part of a wallet's balance that counts as power: the lowest it has
    /// been this round, nothing for a wallet not marked participated
    /// (SatoriEngine.stillBalance). `virtual` for the test harness only
    /// (mocks/RewardsInstantStill.sol).
    function _stillBalance(address user) internal view virtual returns (uint256) {
        return IEngineStill(satoriEngine).stillBalance(user);
    }

    /// @dev NOTE (audit F68 — accepted, working-as-intended liveness). A prediction
    ///      delegate that HOLDS inbound power may itself delegate away (become a
    ///      delegator via this call). It can then no longer PREDICT, so it stops
    ///      writing new `_delegatorRewardRatePerRound[delegate][·]` and its inbound
    ///      delegators' power sits IDLE — it is NOT forwarded on (delegation is not
    ///      transitive). This is a recoverable liveness wart, NOT a fund issue:
    ///      (1) already-earned delegator rewards are UNAFFECTED — `_accrueDelegatorRewards`
    ///      reads the delegate's IMMUTABLE historical per-round rates plus the
    ///      delegator's own checkpoints, with zero dependency on the delegate's
    ///      current state, so they stay claimable at any time; (2) this call never
    ///      touches the inbound delegators' periods; (3) each inbound delegator
    ///      recovers UNILATERALLY by re-delegating (or predicting) their own power —
    ///      no cooperation from the now-delegated delegate is required. The only cost
    ///      is that idle power earns nothing new until they act, with no on-chain
    ///      signal that it happened. Do NOT "fix" by blocking a delegate-with-inbound
    ///      from delegating out: that adds a state-coupling foot-gun for no fund gain.
    function delegatePredictionPower(address delegate, address delegator, uint256 power) external override onlyCore {
        // Defense-in-depth: collapse self-delegation to address(0) before
        // any storage read. predictionDelegate must only ever hold
        // address(0) (undelegated) or some-other-address (delegated).
        if (delegate == delegator) delegate = address(0);

        address previousDelegate = predictionDelegateInfo[delegator].delegate;

        // No-op if re-delegating to the same active delegate.
        if (delegate != address(0) && delegate == previousDelegate) {
            return;
        }

        uint24 today = uint24(_currentRound());

        // Close out the current active period, if any.
        if (previousDelegate != address(0)) {
            // Take back what this delegator put into the delegate's power (its
            // join balance plus every synced receipt), not its live balance: a
            // receipt the hook never saw was never added, and subtracting it
            // would trap the last delegator out.
            uint256 recorded = power;
            uint256 periods = _delegationPeriods[delegator].length;
            if (periods > 0) {
                DelegationPeriod storage open = _delegationPeriods[delegator][periods - 1];
                if (open.endRound == 0) {
                    uint256 n = open.checkpoints.length;
                    recorded = n > 0 ? open.checkpoints[n - 1].value : open.startBalance;
                }
            }
            uint96 had = predictionDelegateInfo[previousDelegate].power;
            uint96 prevLeft = had > recorded ? had - uint96(recorded) : 0;
            predictionDelegateInfo[previousDelegate].power = prevLeft;
            emit PredictionUndelegated(delegator, previousDelegate, had - prevLeft, prevLeft);

            // Flush so any activation that should have already happened is
            // reflected in the pool before we subtract this delegator's slice.
            _flushPool(previousDelegate);

            uint256 pLen = _delegationPeriods[delegator].length;
            if (pLen > 0) {
                DelegationPeriod storage active = _delegationPeriods[delegator][pLen - 1];
                if (active.endRound == 0) {
                    // Subtract this delegator's effective stake at today —
                    // exactly what the rate pool currently reflects from them.
                    uint256 effectiveAtToday = _lookupBalanceAt(active, today);
                    _delegatePowerForRate[previousDelegate] -= effectiveAtToday;
                    // A predictor that already predicted this round did so with it.
                    RoundStake storage rs = _roundStake[previousDelegate][today];
                    if (rs.power != 0) rs.lostDel += uint128(effectiveAtToday);

                    // If this delegator has a future cp (cp(today+1) by
                    // construction), its delta is sitting in pool pending —
                    // strip it out so the new period doesn't get double-counted
                    // when activation fires.
                    uint256 cpLen = active.checkpoints.length;
                    if (cpLen > 0) {
                        Checkpoint storage last = active.checkpoints[cpLen - 1];
                        if (last.round > today) {
                            uint256 pendingPortion = uint256(last.value) - effectiveAtToday;
                            Pending storage pend = _delegatePoolPending[previousDelegate];
                            pend.amount = uint224(uint256(pend.amount) - pendingPortion);
                            if (pend.amount == 0) pend.activationRound = 0;
                        }
                    }

                    active.endRound = today;
                }
            }
        }

        predictionDelegateInfo[delegator].delegate = delegate;

        if (delegate != address(0)) {
            // Self-delegation was normalized to address(0) above, so reaching
            // here means delegate is a genuinely different address.
            _flushPool(delegate);

            PredictionDelegate storage di = predictionDelegateInfo[delegate];
            uint256 newPower = uint256(di.power) + power;
            if (newPower > type(uint96).max) revert Overflow();
            di.power = uint96(newPower);

            // Open a new period for this delegator.
            _delegationPeriods[delegator].push();
            uint256 newIdx = _delegationPeriods[delegator].length - 1;
            DelegationPeriod storage p = _delegationPeriods[delegator][newIdx];
            p.delegate = delegate;
            p.startRound = today;
            p.endRound = 0;
            p.nextClaimRound = today;

            // What counts NOW is what was still this round, and only if the
            // delegate has not predicted yet; the rest counts from today+1,
            // exactly like a mid-round receipt (syncPredictionDelegation).
            //
            // OVER-MINT GUARD (audit H1). If the delegate has ALREADY predicted
            // this round, that prediction's split snapshot (`delegatedPower =
            // _delegatePowerForRate` at predict time) is frozen and EXCLUDES this
            // delegator. Activating immediately would let this delegator collect
            // round `today`'s delegator rate against a denominator that never
            // counted them — a phantom mint. `_unsettledPredictionCount[delegate]
            // [today] > 0` iff the delegate predicted this round: the engine never
            // finalizes a prediction inside its own round (SatoriEngine.
            // _scorePreviousPrediction, _scoreAdapterPrediction), so the count can
            // only have grown; `_flushPool(delegate)` above already folded any DUE
            // pending, so a non-zero pending here is this round's today+1 bucket.
            uint256 nowPart = 0;
            if (_unsettledPredictionCount[delegate][uint32(today)] == 0) {
                nowPart = _stillBalance(delegator);
                if (nowPart > power) nowPart = power;
            }
            if (nowPart != 0) {
                _delegatePowerForRate[delegate] += nowPart;
                p.startBalance = nowPart;
            }
            uint24 activation = today;
            if (nowPart != power) {
                activation = today + 1;
                Pending storage pend = _delegatePoolPending[delegate];
                if (pend.activationRound == activation) {
                    pend.amount = uint224(uint256(pend.amount) + (power - nowPart));
                } else {
                    pend.amount = uint224(power - nowPart);
                    pend.activationRound = activation;
                }
                _writeCheckpoint(p.checkpoints, activation, power);
            }
            emit PredictionDelegated(delegator, delegate, power, activation, newPower);
        }
    }

    function getPredictionPower(address user) external view override returns (uint256) {
        // Storage invariant (enforced at delegatePredictionPower entry):
        // predictionDelegate is either address(0) (undelegated) or a
        // genuinely different address (delegated). Self-delegation is
        // normalized away, so the only "you have power" case is address(0).
        PredictionDelegate storage di = predictionDelegateInfo[user];
        if (di.delegate != address(0)) {
            return 0;
        }
        // v5: under eager credit, `unclaimedRewards[user]` is the always-current
        // accrued SATORI shadow. Including it here lets a user predict with
        // their unclaimed rewards counted as stake without having to claim
        // them first — O(1) read.
        //
        // Inbound delegated power uses the DEFERRED rate pool
        // (`_delegatePowerForRate`, activated), NOT the live `di.power`. di.power
        // is bumped immediately on a same-round token receipt to a delegator,
        // but the reward split defers that receipt to next round (the rate pool
        // stays "pool == Σ effective"). Using di.power here would let a same-round
        // receipt inflate THIS predictor's pool slice without inflating the split
        // it is divided by — the delegate over-collects (audit adv_6). Mirror
        // `_flushPool` in this view: fold a pending increment in only once its
        // activation round has arrived, so the value equals the flushed pool the
        // predict-time split snapshots (`delegatedPower = _delegatePowerForRate`
        // after `_flushPool`). di.power is still maintained — its uint96 cap
        // bounds the pool so the uint128 snapshot at predict time can't truncate.
        uint256 inbound = _delegatePowerForRate[user];
        Pending storage pend = _delegatePoolPending[user];
        if (pend.activationRound != 0 && _currentRound() >= pend.activationRound) {
            inbound += uint256(pend.amount);
        }
        return _stillBalance(user)
             + unclaimedRewards[user]
             + inbound;
    }

    // ========== Claim Delegation Functions ==========

    function delegateClaimAbility(address delegate, address delegator) external override onlyCore {
        claimDelegateInfo[delegator] = delegate;
        if (delegate != address(0) && delegate != delegator) {
            emit ClaimDelegated(delegator, delegate);
        } else {
            emit ClaimUndelegated(delegator);
        }
    }


    /// @notice Where the referral cut goes when the earner has no referral.
    /// @dev    This was previously an `immutable`, i.e. a value compiled into the
    ///         implementation's BYTECODE. On an upgradeable contract that is a
    ///         weak guarantee: a new implementation carries a new value, which is
    ///         why an `_validateNewImplementation` pin had to be bolted on to
    ///         re-check it — and that pin was itself only a speed bump, since the
    ///         check runs in the OUTGOING implementation and a second upgrade
    ///         could simply drop it.
    ///
    ///         Living in PROXY STORAGE is strictly stronger on that axis: an
    ///         upgrade swaps code, not storage, so no implementation can change
    ///         this by being compiled differently. It also removes a permanent
    ///         failure mode — an immutable recipient whose key is lost burns 5%
    ///         of every un-referred reward forever, with no recovery.
    ///
    ///         Rotation is deliberately NOT an admin power. The admin's reach is
    ///         already wide (see `admin`), and letting it re-point this would
    ///         hand it 5% of un-referred emission. Only the CURRENT recipient may nominate a successor, and
    ///         the successor must accept — see `transferMarketingFeeRecipient`.
    address public marketingFeeRecipient;

    /// @notice Nominee from `transferMarketingFeeRecipient`, pending acceptance.
    address public pendingMarketingFeeRecipient;

    // ------------------------------------------------------------------
    // `admin` IS SPLIT, one level down from the token's governor split.
    //
    // `admin` was a single address holding several unrelated jobs: the
    // on-chain/off-chain dial, capability toggles, game approval, official
    // adapter registration, and appointing the off-chain reporter. That is the
    // same bundling `token.governor` had, and the same argument applies.
    //
    // THE DIAL is carved out: the largest economic lever in the protocol. It
    // decides how much of each round's emission goes to on-chain scoring versus
    // the off-chain Merkle channel, and it also BOUNDS the root publisher, since
    // a published root can only ever pay out of the reserve the dial accrued.
    // (Airdrop loading was the other carve-out until the airdrop moved into its
    // own contract — docs/issues/airdrop-own-contract.md.)
    //
    // Everything else stays with `admin`: capability toggles, game approval,
    // official adapter registration, reporter appointment. Those are denial or
    // noise, not theft, and splitting them further would be ceremony.
    //
    // APPENDED, never inserted — this contract is behind a proxy and its layout
    // is pinned slot-by-slot by scripts/check-storage-layout.js.
    //
    // ZERO MEANS "FALL BACK TO `admin`". A slot that has never been set behaves
    // exactly as it did before the split, so an already-deployed proxy keeps
    // working across the upgrade with no migration step and no window where a
    // job has no holder.
    // ------------------------------------------------------------------

    /// @notice Holds `setOffchainBudget`. Zero ⇒ `admin` holds it.
    address public emissionSplitAuthority;

    /// @dev A delegate's own power as pinned by `bumpUnsettled` at the start of a predict
    ///      batch, stamped with the round so a stale pin is never used.
    struct BatchOwnPower {
        uint64 round;
        uint128 power;
    }
    /// Retired (roundStake holds the batch's own power). Never reuse the slot.
    mapping(address => BatchOwnPower) private _batchOwnPower;

    /// @notice The SATORI the hub burns for registering a community stream or game
    ///         adapter. Zero in storage reads as the 0.001 default, so behaviour is
    ///         unchanged until the admin sets it. Stream and game creation keep the
    ///         hub's flat burns. Lives here, with the admin and the other dials,
    ///         because the hub has no bytes to spare; the hub reads it.
    uint256 private _registrationFee;

    /// See `setOffchainShareBps`. Appended.
    uint256 public offchainShareBps;

    /// @notice The one relayer that may be paid out of unclaimed rewards after the
    ///         owner has predicted this round (`_checkClaimAuth`). Zero: none may.
    ///         Anyone can still relay; this only decides who can be paid that way.
    address public officialRelayer;
    event OfficialRelayerSet(address indexed relayer, address indexed setter);

    /// @notice Admin-only. Zero unsets it.
    function setOfficialRelayer(address relayer) external {
        if (msg.sender != admin) revert Unauthorized();
        officialRelayer = relayer;
        emit OfficialRelayerSet(relayer, msg.sender);
    }

    uint256 public constant DEFAULT_REGISTRATION_FEE = 0.001 ether;
    event RegistrationFeeSet(uint256 fee, address indexed setter);

    function registrationFee() external view returns (uint256) {
        uint256 f = _registrationFee;
        return f == 0 ? DEFAULT_REGISTRATION_FEE : f;
    }

    /// @notice Admin-only. Raise it before opening community adapter registration
    ///         (capability bits 2 and 3): each registration takes one of 65,535 ids.
    function setRegistrationFee(uint256 fee) external {
        if (msg.sender != admin) revert Unauthorized();
        if (fee == 0) revert BadInput();
        _registrationFee = fee;
        emit RegistrationFeeSet(fee, msg.sender);
    }

    /// Upgrade authority = the token's upgrade authority (same key as the engine).
    /// Compile-time identity — pinned by SatoriUUPS.upgradeTo so only another
    /// SatoriRewards implementation can ever be installed here.
    /// What a wallet's prediction batch in a round was made with (`power`, of
    /// which `own` is its still balance plus unclaimed), and how much of each
    /// side has left before the round ended. Appended.
    struct RoundStake {
        uint128 power;
        uint128 own;
        uint128 lostOwn;
        uint128 lostDel;
    }
    mapping(address => mapping(uint256 => RoundStake)) private _roundStake;

    function _contractId() internal pure override returns (bytes32) {
        return keccak256("satori.impl.SatoriRewards");
    }

    function _upgradeGovernor() internal view override returns (address) {
        return ISatoriUpgradeAuthority(satoriToken).upgradeAuthority();
    }

    // No `_validateNewImplementation` override any more, and removing it was
    // REQUIRED, not optional. It used to compare a candidate implementation's
    // MARKETING_FEE_RECIPIENT() immutable against the live one (phase-2 review,
    // Finding 1). Now that the recipient is proxy STORAGE, calling that getter on
    // the implementation address reads the implementation's own uninitialized
    // storage — address(0) — which would mismatch and revert EVERY upgrade,
    // bricking the proxy's upgrade path permanently.
    //
    // Nothing is lost: the pin existed because immutables travel in bytecode and
    // an upgrade could silently re-point the cut. Storage does not travel in
    // bytecode, so a differently-compiled implementation cannot change it at all.
    // The storage form is the stronger guarantee, and it is self-enforcing rather
    // than depending on each successive implementation to keep re-checking.
}
