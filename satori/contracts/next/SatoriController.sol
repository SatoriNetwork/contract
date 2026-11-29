// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

interface IControlledToken {
    function accrueRewards(uint256 general) external returns (uint256 generalTotal, uint256 fee);
    function rewardMint(address to, uint256 amount) external;
    function setLock(address user, uint8 lane, uint24 untilRound) external;
    function lockUntil(address user, uint8 lane) external view returns (uint24);
    function transferLockedUntil(address user) external view returns (uint24);
    function markParticipated(address user) external;
    function unmarkParticipated(address user) external;
}

interface IControllerHub {
    function onTokenTransfer(address from, address to, uint256 value) external;
}

/// The token's controller AND its transfer hook. No upgrade path, no owner, no
/// setter: what this file cannot do to a wallet, nothing behind it can, whatever
/// the hub is upgraded to.
///   - Minting: only what the hub asks, inside the token's own ceiling.
///   - Locks: the one `setLock` call writes the literal 0 (`unlock`). No path
///     raises a lock on anyone.
///   - The hook: the token reports the transfers of a wallet marked
///     participated here, and this passes them to the hub. A transfer sent with
///     HOOK_GAS to spare goes through whatever the hub does. So the mark cannot
///     hold a wallet, and the hub may set and clear it (`markParticipated` /
///     `unmarkParticipated`), as it did when it was the controller.
/// SatoriToken._update reverts a transfer only when this hook fails with no
/// data: `onTokenTransfer` does that in one case, the sender's own short gas.
contract SatoriController {
    IControlledToken public immutable token;
    address public immutable hub;

    uint8 private constant LOCK_LANES = 10;      // SatoriToken.LOCK_LANES
    /// The most gas the hub's bookkeeping for one transfer may use: about four
    /// times its costliest case when this was written (test/LockFree.test.js,
    /// the random walk, holds it to half). Check SatoriHub.onTokenTransfer's
    /// worst case against it before upgrading the hub.
    uint256 public constant HOOK_GAS = 1_000_000;

    /// The hub failed to record a transfer it was given HOOK_GAS for. The
    /// transfer went through all the same. (SatoriToken's event of this name is
    /// for a hook that failed with data; this hook never does.)
    event TransferHookFailed(address indexed from, address indexed to, uint256 value);

    error Unauthorized();
    error BadInput();

    constructor(address token_, address hub_) {
        if (token_ == address(0) || hub_ == address(0)) revert BadInput();
        token = IControlledToken(token_);
        hub = hub_;
    }

    modifier onlyHub() {
        if (msg.sender != hub) revert Unauthorized();
        _;
    }

    // ---- minting, for the hub only ----

    function accrueRewards(uint256 general) external onlyHub returns (uint256 generalTotal, uint256 fee) {
        return token.accrueRewards(general);
    }

    function rewardMint(address to, uint256 amount) external onlyHub {
        token.rewardMint(to, amount);
    }

    // ---- locks: only ever cleared ----

    /// Anyone may free any wallet.
    function unlock(address user) external {
        if (token.transferLockedUntil(user) == 0) return;
        for (uint8 lane = 0; lane < LOCK_LANES; ++lane) {
            if (token.lockUntil(user, lane) != 0) token.setLock(user, lane, 0);
        }
    }

    // ---- the participated mark: the hub's, since the hook below cannot hold a wallet ----

    function markParticipated(address user) external onlyHub {
        token.markParticipated(user);
    }

    function unmarkParticipated(address user) external onlyHub {
        token.unmarkParticipated(user);
    }

    // ---- the hook ----

    /// With HOOK_GAS to spare the hub gets exactly HOOK_GAS and its failure is
    /// ignored: the transfer goes through. With less, the hub gets what there
    /// is, and a failure reverts the transfer with no data (the sender may have
    /// starved it: send more gas). So nobody skips the hub's bookkeeping by
    /// choosing the gas, and no hub stops a transfer sent with enough.
    function onTokenTransfer(address from, address to, uint256 value) external {
        if (msg.sender != address(token)) revert Unauthorized();
        if (gasleft() >= HOOK_GAS + HOOK_GAS / 16) {
            try IControllerHub(hub).onTokenTransfer{gas: HOOK_GAS}(from, to, value) {}
            catch { emit TransferHookFailed(from, to, value); }
        } else {
            try IControllerHub(hub).onTokenTransfer(from, to, value) {}
            catch { assembly ("memory-safe") { revert(0, 0) } }
        }
    }
}
