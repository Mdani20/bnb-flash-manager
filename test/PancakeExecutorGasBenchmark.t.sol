// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

// Reuse the deterministic mocks from the integration suite. This benchmark measures
// only the executor call, not deployment/setup, and is NOT a mainnet gas estimate.
import {
    FlashMockToken,
    FlashMockVToken,
    FlashMockComptroller,
    FlashMockLiquidator,
    FlashMockFactory,
    FlashMockRouter
} from "./PancakeV2FlashSwapExecutorIntegration.t.sol";
import {PancakeV2FlashSwapExecutor} from "../contracts/PancakeV2FlashSwapExecutor.sol";
import {IVTokenCoreExecutor} from "../contracts/VenusCoreFlashExecutor.sol";

contract PancakeExecutorGasBenchmarkTest {
    event MockExecutorGasUsed(uint256 gasUsed);

    function testGasBenchmarkSuccessfulMockFlashLiquidation() public {
        address borrower = address(0xB0B);
        FlashMockToken debt = new FlashMockToken();
        FlashMockToken collateral = new FlashMockToken();
        FlashMockToken wbnb = new FlashMockToken();
        FlashMockComptroller comptroller = new FlashMockComptroller();
        FlashMockVToken vDebt = new FlashMockVToken(address(debt), address(comptroller));
        FlashMockVToken vCollateral = new FlashMockVToken(address(collateral), address(comptroller));
        comptroller.setListed(address(vDebt), true);
        comptroller.setListed(address(vCollateral), true);
        FlashMockLiquidator liquidator = new FlashMockLiquidator(address(comptroller));
        liquidator.configure(address(vDebt), address(vCollateral));
        FlashMockFactory factory = new FlashMockFactory();
        FlashMockRouter router = new FlashMockRouter();
        address pair = factory.createPair(address(debt), address(wbnb));

        PancakeV2FlashSwapExecutor executor =
            new PancakeV2FlashSwapExecutor(address(comptroller), address(liquidator));
        executor.setProfitRecipient(address(0xBEEF));
        executor.setFactory(address(factory), true);
        executor.setRouter(address(router), true);
        executor.setToken(address(debt), true);
        executor.setToken(address(collateral), true);
        executor.setToken(address(wbnb), true);

        vDebt.setDebt(borrower, 1_000);
        vCollateral.setBalance(borrower, 1_000);
        collateral.mint(address(vCollateral), 10_000);
        debt.mint(pair, 1_000_000);
        debt.mint(address(router), 1_000_000);
        router.setOutput(1_200);

        address[] memory path = new address[](3);
        path[0] = address(collateral);
        path[1] = address(wbnb);
        path[2] = address(debt);
        PancakeV2FlashSwapExecutor.Params memory params =
            PancakeV2FlashSwapExecutor.Params({
                borrower: borrower,
                debtMarket: IVTokenCoreExecutor(address(vDebt)),
                collateralMarket: IVTokenCoreExecutor(address(vCollateral)),
                pairToken: address(wbnb),
                router: address(router),
                path: path,
                repayAmount: 1_000,
                amountOutMin: 1_100,
                minProfit: 100,
                deadline: block.timestamp + 60
            });

        uint256 gasBefore = gasleft();
        executor.flashLiquidate(address(factory), params);
        uint256 gasUsed = gasBefore - gasleft();
        emit MockExecutorGasUsed(gasUsed);

        require(gasUsed > 0, "GAS_NOT_MEASURED");
        require(debt.balanceOf(address(0xBEEF)) == 197, "PROFIT_NOT_SETTLED");
        require(debt.balanceOf(address(executor)) == 0, "EXECUTOR_RETAINED_PROFIT");
    }
}
