// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Minimal token surface the engine reads (clock, deployment round).
interface IEngineToken {
    function getCurrentRound() external view returns (uint256);
    function deploymentRound() external view returns (uint256);
    function totalSupply() external view returns (uint256);
    function balanceOf(address account) external view returns (uint256);
    /// A wallet whose transfers the token's hook reports.
    function hasParticipated(address user) external view returns (bool);
    /// The governor was split into one slot per job (dao-governance.md v2). The
    /// engine needs two of them: `appoint` for the curve dials and the curve
    /// operator, `upgrade` for its own proxy gate.
    function appointAuthority() external view returns (address);
    function upgradeAuthority() external view returns (address);
}

/// What the engine reads from the hub.
interface IEngineGateway {
    /// The predictor a wallet last staked with, and the round it unstaked (0
    /// while staked): a wallet does not predict in the round it unstaked, since
    /// that predictor may already have predicted with its tokens.
    function lastPredictionDelegation(address user) external view returns (address delegate, uint24 undelegatedRound);
    /// Marks a wallet participated in the token (SatoriEngine.markParticipated).
    function markParticipated(address user) external;
    /// Minimum total prediction power required to grow a streak. One definition,
    /// owned by the hub (docs/design/farming-threshold.md).
    function farmingThreshold() external view returns (uint256);
}
