// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../next/SatoriEngine.sol";

/// Test harness: the engine with an hour's weight as it is for a prediction
/// made before the hours were kept (`SatoriEngine._hourWeight`), to test the
/// upgrade's own round.
contract EngineForgetsHours is SatoriEngine {
    function forgetHour(uint32 gameId, uint256 hour) external {
        delete _hourWeight[gameId][hour];
    }
}
