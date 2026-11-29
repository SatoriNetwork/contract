// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../../libraries/SatoriTypes.sol";

/// Full token surface the hub (token controller) needs.
interface ISatoriTokenFull {
    function balanceOf(address) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    /// ERC20Burnable — spends the caller's allowance and destroys the tokens.
    /// The burn-to-vote path; the hub is the only caller.
    function burnFrom(address from, uint256 amount) external;
    /// The token's ERC-1271 permit overload: an arbitrary-length signature, so a
    /// Safe or passkey account can approve by signature and not only an EOA.
    /// Used by the hub's `...WithPermit` entry points, always inside try/catch.
    function permit(
        address owner, address spender, uint256 value, uint256 deadline, bytes calldata signature
    ) external;
    function getCurrentRound() external view returns (uint256);
    function deploymentRound() external view returns (uint256);
    function devFeeBps() external view returns (uint256);
    function generalAccrued() external view returns (uint256);
    function devFeeAccrued() external view returns (uint256);
    function generalMinted() external view returns (uint256);
    /// The governor was split into one slot per job (dao-governance.md v2). The
    /// hub's `setSatoriMerkle` is a pointer binding, so it reads `wiring`.
    function wiringAuthority() external view returns (address);
    function appointAuthority() external view returns (address);
    function hasParticipated(address) external view returns (bool);
    /// SatoriController: the only caller of the token's controller-only calls.
    function controller() external view returns (address);
}

/// What the hub asks of the token's controller (SatoriController): minting and
/// the participated mark. Locks are not the hub's to set.
interface ISatoriController {
    function accrueRewards(uint256 general) external returns (uint256 generalTotal, uint256 fee);
    function rewardMint(address to, uint256 amount) external;
    function markParticipated(address user) external;
    function unmarkParticipated(address user) external;
}

/// Engine views + hub-only setters the hub calls.
interface ISatoriEngineView {
    function roundPredictionCount(uint256 round) external view returns (uint256);
    function eligibilityRound(uint256 round) external view returns (uint256);
    function predictedStreamsCount(address user, uint256 round) external view returns (uint256);
    function streaks(address user, uint32 gameId) external view returns (uint256);
    function predictions(address user, uint32 gameId, uint256 round)
        external view returns (SatoriTypes.Prediction memory);
    function getLatestPrediction(address user, uint32 gameId)
        external view returns (SatoriTypes.Prediction memory);
    function predictMultipleFor(
        address user, address referrer, SatoriTypes.PredictionRequestWithPayload[] calldata requests
    ) external;
    function onTransfer(address from, address to, uint256 value) external;
    function claimedToSelf(address user, uint256 amount) external;
    function markParticipated(address user) external;
}
