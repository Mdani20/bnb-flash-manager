// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor } from "../contracts/VenusCoreFlashExecutor.sol";
import { PancakeV2FlashSwapExecutor } from "../contracts/PancakeV2FlashSwapExecutor.sol";

/// @dev Compile-time ABI guard for the selectors used by the off-chain scanner.
contract ExecutorAbiParityTest {
    function testVenusFlashLiquidateSelectorMatchesScannerTuple() public pure {
        bytes4 contractSelector = VenusCoreFlashExecutor.flashLiquidate.selector;
        bytes4 scannerSelector = bytes4(keccak256(
            "flashLiquidate((address,address,address,address,uint256,address,address[],uint256,uint256,uint256))"
        ));
        require(contractSelector == scannerSelector, "Venus scanner ABI selector mismatch");
    }

    function testPancakeFlashLiquidateSelectorMatchesScannerTuple() public pure {
        bytes4 contractSelector = PancakeV2FlashSwapExecutor.flashLiquidate.selector;
        bytes4 scannerSelector = bytes4(keccak256(
            "flashLiquidate(address,(address,address,address,address,address,address[],uint256,uint256,uint256,uint256))"
        ));
        require(contractSelector == scannerSelector, "Pancake scanner ABI selector mismatch");
    }
}
