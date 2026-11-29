// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../next/SatoriEngine.sol";

/// Test harness: the engine with the prediction in a wallet's slot moved by
/// hand to its kept win (`SatoriEngine._keptWin`) as a held win, the slot left
/// empty, to test a held win that needs `_keptWin` while it holds another. The
/// engine never gets there itself: a win is held once its own hour is decided,
/// which decides every hour before it, so an older kept win is paid first.
contract EngineKeepsWin is SatoriEngine {
    function keep(address user, uint32 gameId, uint256 idx) external {
        uint256 slot = userPredictions[user][gameId];
        _keptWin[user][gameId] = _predAt(slot, idx) | (1 << PR_SCORED_OFFSET) | (1 << PR_UNPAID_OFFSET);
        userPredictions[user][gameId] = _writePredAt(slot, idx, 0);
    }
}
