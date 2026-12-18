// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { PancakeV2FlashSwapExecutor } from "../contracts/PancakeV2FlashSwapExecutor.sol";

contract PancakeV2FlashSwapMathTest {
    function testRepaymentIncludesPancakeV2QuarterPercentFee() public {
        PancakeV2FlashSwapExecutor executor = _deploy();
        require(executor.requiredPairRepayment(10_000) == 10_026, "fee rounding mismatch");
        require(executor.requiredPairRepayment(1) == 2, "small amount must round up");
    }

    function testRepaymentRoundsUpForNonDivisibleAmounts() public {
        PancakeV2FlashSwapExecutor executor = _deploy();
        uint256 amount = 123_456_789;
        uint256 repayment = executor.requiredPairRepayment(amount);
        require(repayment * 9_975 >= amount * 10_000, "under-repayment");
        require((repayment - 1) * 9_975 < amount * 10_000, "not minimal ceil");
    }

    function testZeroFlashAmountReverts() public {
        PancakeV2FlashSwapExecutor executor = _deploy();
        (bool ok,) = address(executor).call(
            abi.encodeWithSelector(executor.requiredPairRepayment.selector, 0)
        );
        require(!ok, "zero amount must revert");
    }

    function testLargeRepaymentDoesNotOverflowIntermediateMultiplication() public {
        PancakeV2FlashSwapExecutor executor = _deploy();
        uint256 amount = type(uint256).max / 2;
        uint256 repayment = executor.requiredPairRepayment(amount);
        require(repayment > amount, "fee must be included");
        require(repayment < type(uint256).max, "valid repayment should fit uint256");
    }

    function _deploy() private returns (PancakeV2FlashSwapExecutor) {
        // Pure fee math is independent of constructor dependencies; use minimal code mocks.
        MockComptrollerForFee c = new MockComptrollerForFee();
        MockLiquidatorForFee l = new MockLiquidatorForFee(address(c));
        return new PancakeV2FlashSwapExecutor(address(c), address(l));
    }
}
contract MockComptrollerForFee {}
contract MockLiquidatorForFee {
    address public comptroller;
    constructor(address c) { comptroller = c; }
}
