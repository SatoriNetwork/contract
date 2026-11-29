// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "../SatoriRewards.sol";

/// Test harness for the suites written before the still rule: a wallet's whole
/// balance counts at once, marked participated or not, so they can fund a wallet
/// and predict in the same round. The still rule itself is tested on the real
/// SatoriRewards (test/LockFree*.test.js).
contract RewardsInstantStill is SatoriRewards {
    constructor(address voting_, address admin_, address marketing_)
        SatoriRewards(voting_, admin_, marketing_) {}

    function _stillBalance(address user) internal view override returns (uint256) {
        return ISatoriCore(satoriCore).balanceOf(user);
    }
}
