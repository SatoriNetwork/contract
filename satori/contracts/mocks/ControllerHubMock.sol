// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// Test hub for SatoriController: `onTokenTransfer` can be made to revert, with
/// or without a message, or to burn all the gas it is given, to prove no hub
/// stops a transfer sent with enough gas.
contract ControllerHubMock {
    uint8 public mode;          // 0 answers, 1 reverts with a message, 2 burns its gas, 3 reverts with none
    uint256 public told;        // transfers recorded
    uint256 public gasSeen;     // gas the last call arrived with

    function setMode(uint8 m) external { mode = m; }

    function onTokenTransfer(address, address, uint256) external {
        gasSeen = gasleft();
        if (mode == 1) revert("no");
        if (mode == 2) { while (true) {} }
        if (mode == 3) { assembly { revert(0, 0) } }
        told += 1;
    }

    function accrue(address controller, uint256 general) external returns (uint256, uint256) {
        (bool ok, bytes memory ret) = controller.call(abi.encodeWithSignature("accrueRewards(uint256)", general));
        require(ok, "accrue");
        return abi.decode(ret, (uint256, uint256));
    }

    function mint(address controller, address to, uint256 amount) external {
        (bool ok, ) = controller.call(abi.encodeWithSignature("rewardMint(address,uint256)", to, amount));
        require(ok, "mint");
    }

    function mark(address controller, address user, bool on) external {
        (bool ok, ) = controller.call(abi.encodeWithSignature(
            on ? "markParticipated(address)" : "unmarkParticipated(address)", user));
        require(ok, "mark");
    }
}

/// Reverts every call with a message: stands in for a broken rewards contract.
contract RevertsWithMessage {
    fallback() external { revert("broken"); }
}
