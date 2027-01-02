// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor, IVTokenCoreExecutor } from "../contracts/VenusCoreFlashExecutor.sol";
import { PancakeV2FlashSwapExecutor, IPancakeV2FactoryFlash, IPancakeV2PairFlash } from "../contracts/PancakeV2FlashSwapExecutor.sol";

interface VmFork {
    function envString(string calldata key) external returns (string memory);
    function createSelectFork(string calldata url, uint256 blockNumber) external returns (uint256);
    function store(address target, bytes32 slot, bytes32 value) external;
    function load(address target, bytes32 slot) external view returns (bytes32);
    function txGasPrice(uint256 newGasPrice) external;
    struct Gas { uint64 gasLimit; uint64 gasTotalUsed; uint64 gasMemoryUsed; int64 gasRefunded; uint64 gasRemaining; int64 gasStateUsed; }
    function lastCallGas() external view returns (Gas memory gas);
    function prank(address msgSender) external;
}

interface IERC20Fork {
    function balanceOf(address account) external view returns (uint256);
}

interface IV2QuoteFork {
    function getAmountsOut(uint256 amountIn, address[] calldata path)
        external view returns (uint256[] memory amounts);
}

contract VenusCoreFlashExecutorForkTest {
    VmFork private constant vm = VmFork(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant UNITROLLER = 0xfD36E2c2a6789Db23113685031d7F16329158384;
    address private constant LIQUIDATOR = 0x0870793286aaDA55D39CE7f82fb2766e8004cF43;
    address private constant BORROWER = 0x42e3DA8e7C1DBFf7F9Fe544FFF5c4531ecd6F8A4;

    address private constant VCAKE = 0x1610bc33319e9398de5f57B33a5b184c806aD217;
    address private constant VCOLLATERAL = 0xecA88125a5ADbe82614ffC12D0DB554E2e2867C8;
    address private constant CAKE = 0x7083609fCE4d1d8Dc0C979AAb8c869Ea2C873402;
    address private constant COLLATERAL = 0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d;
    address private constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address private constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address private constant PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;

    uint256 private constant PINNED_BLOCK = 139735702;
    uint256 private constant REQUESTED_REPAY = 129600161063371323;
    uint256 private constant FLASH_AUTH_MAPPING_SLOT = 56;
    uint256 private constant FLASH_PAUSED_SLOT = 57;
    uint256 private constant GAS_PRICE_SCENARIO_WEI = 100000000; // 0.1 gwei
    uint256 private constant WAD = 1e18;
    uint256 private constant COLLATERAL_HEADROOM_BPS = 9_500; // leave 5% for state/rounding drift
    address private constant ESTIMATE_FROM = 0x000000000000000000000000000000000000b0b0;

    event CandidateSizing(
        uint256 requestedRepay,
        uint256 borrowerCollateralVTokens,
        uint256 requestedSeizeVTokens,
        uint256 maxCollateralBackedRepay,
        uint256 executionRepay
    );

    event CandidatePreflight(
        uint256 indexed blockNumber,
        uint256 requestedRepay,
        uint256 freshBorrowBalance,
        uint256 closeFactorMantissa,
        uint256 maxCloseFactorRepay,
        uint256 requestedPolicyError,
        uint256 cappedPolicyError
    );

    event TopLevelGasEstimate(
        uint256 indexed blockNumber,
        address indexed from,
        address indexed to,
        bytes32 calldataHash,
        uint256 executionGas,
        uint256 intrinsicGas,
        uint256 totalGasUpperBound,
        uint256 gasPriceWei
    );

    event ForkSimulationResult(
        uint256 indexed blockNumber,
        uint256 gasUsedUpperBound,
        uint256 gasPriceWei,
        uint256 debtTokenRawPerBnb,
        uint256 realizedProfitRaw,
        uint256 gasCostRaw,
        uint256 gasReserveRaw,
        uint256 netProfitRaw,
        uint256 breakEvenGasPriceWei
    );

    function testHistoricalBestCandidateOnPinnedBnbFork() public {
        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), PINNED_BLOCK);
        require(block.chainid == 56, "fork is not BNB Chain");
        require(block.number == PINNED_BLOCK, "fork block mismatch");

        // Do not override the protocol-wide pause. The historical snapshot must show it off.
        bytes32 pauseWord = vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT));
        require(uint256(pauseWord) & 0xff == 0, "Venus flash loans paused at pinned block");

        uint256 borrowerCollateral = IERC20Fork(VCOLLATERAL).balanceOf(BORROWER);
        require(borrowerCollateral > 0, "borrower has no collateral vTokens");

        // Use Venus' own same-block seize calculator, not an off-chain approximation.
        (uint256 requestedSeizeError, uint256 requestedSeize) =
            _quoteSeizeTokens(REQUESTED_REPAY);
        require(requestedSeizeError == 0, "Venus seize quote returned error");

        // Find the largest repayment whose protocol-calculated gross seize amount
        // does not exceed the borrower's actual vToken balance.
        uint256 low;
        uint256 high = REQUESTED_REPAY;
        while (low < high) {
            uint256 mid = low + (high - low + 1) / 2;
            (uint256 quoteError, uint256 seizeTokens) = _quoteSeizeTokens(mid);
            if (quoteError == 0 && seizeTokens <= borrowerCollateral) {
                low = mid;
            } else {
                high = mid - 1;
            }
        }
        uint256 maxCollateralBackedRepay = low;
        uint256 executionRepay = maxCollateralBackedRepay * COLLATERAL_HEADROOM_BPS / 10_000;
        require(executionRepay > 0, "no collateral-backed repay amount");

        (uint256 safeQuoteError, uint256 safeSeize) = _quoteSeizeTokens(executionRepay);
        require(safeQuoteError == 0 && safeSeize <= borrowerCollateral, "collateral cap calculation mismatch");
        emit CandidateSizing(
            REQUESTED_REPAY,
            borrowerCollateral,
            requestedSeize,
            maxCollateralBackedRepay,
            executionRepay
        );

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));

        // Simulate only governance authorization on this disposable local fork.
        // This is not a mainnet write and does not prove a deployed executor is authorized.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));

        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(CAKE, true);
        executor.setTokenAllowed(COLLATERAL, true);
        executor.setTokenAllowed(WBNB, true);

        require(IVTokenCoreExecutor(VCAKE).isFlashLoanEnabled(), "vCAKE flash loan disabled");
        require(IERC20Fork(CAKE).balanceOf(VCAKE) >= executionRepay, "vCAKE cash below capped repay");

        address[] memory bnbToCake = new address[](2);
        bnbToCake[0] = WBNB;
        bnbToCake[1] = CAKE;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToCake);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/CAKE quote unavailable");

        address[] memory path = new address[](3);
        path[0] = COLLATERAL;
        path[1] = WBNB;
        path[2] = CAKE;

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: BORROWER,
            debtMarket: IVTokenCoreExecutor(VCAKE),
            flashLoanMarket: IVTokenCoreExecutor(VCAKE),
            collateralMarket: IVTokenCoreExecutor(VCOLLATERAL),
            repayAmount: executionRepay,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: 1, // disposable local fork only; live execution must use a fresh slippage bound
            minProfit: 1, // measure actual proceeds first; net gas gate below decides viability
            deadline: block.timestamp + 60
        });

        vm.txGasPrice(GAS_PRICE_SCENARIO_WEI);
        uint256 gasBefore = gasleft();
        executor.flashLiquidate(params);
        uint256 gasUsedUpperBound = gasBefore - gasleft() + 21_000;

        uint256 realizedProfit = IERC20Fork(CAKE).balanceOf(address(0xBEEF));
        require(IERC20Fork(CAKE).balanceOf(address(executor)) == 0, "executor retained transferred profit");
        require(realizedProfit > 0, "capped liquidation produced no debt-token profit");

        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);
        emit ForkSimulationResult(
            block.number,
            gasUsedUpperBound,
            tx.gasprice,
            bnbQuote[1],
            realizedProfit,
            gasCostRaw,
            gasReserveRaw,
            netProfitRaw,
            breakEvenGasPriceWei
        );
        require(netProfitRaw == 0, "PINNED_HISTORICAL_CANDIDATE_EXPECTED_TO_FAIL_NET_PROFIT_GATE");
    }

    /// @notice Full disposable-fork execution of the read-only ADA/CAKE candidate.
    /// @dev Venus flash-loan authorization is overridden only in this local fork; this is not live authorization.
    function testDec25AdaCakeCandidateFullForkSimulation() public {
        uint256 candidateBlock = 141395331;
        address borrower = 0x5D1124FB77c539eC92E3ef853053bBcE1E98271b;
        address vAda = 0x9A0AF7FDb2065Ce470D72664DE73cAE409dA28Ec;
        address vCake = 0x86aC3974e2BD0d60825230fa6F355fF11409df5c;
        address ada = 0x3EE2200Efb3400fAbB9AacF31297cBdD1d435D47;
        address cake = 0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82;
        uint256 gasPriceScenarioWei = 50_000_000;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");

        // Match the accrual behavior before checking the live debt and seize amount.
        (bool accrueDebtOk, bytes memory accrueDebtData) =
            vAda.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueDebtOk && accrueDebtData.length >= 32, "vADA accrual failed");
        require(abi.decode(accrueDebtData, (uint256)) == 0, "vADA accrual error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) =
            vCake.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vCAKE accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vCAKE accrual error");

        uint256 freshDebt = IVTokenCoreExecutor(vAda).borrowBalanceCurrent(borrower);
        require(freshDebt == 682388897455244610, "candidate debt changed from pinned scan");
        (bool closeFactorOk, bytes memory closeFactorData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeFactorOk && closeFactorData.length >= 32, "close factor read unavailable");
        uint256 closeFactor = abi.decode(closeFactorData, (uint256));
        uint256 repayAmount = freshDebt * closeFactor / WAD;
        require(repayAmount > 0 && repayAmount < freshDebt, "expected live close-factor cap not found");

        // Venus' actual liquidation policy is authoritative: the full-debt request is
        // rejected by the close-factor rule; the capped request must pass.
        (bool fullPolicyOk, bytes memory fullPolicyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vAda, vCake, LIQUIDATOR, borrower, freshDebt
            )
        );
        require(fullPolicyOk && fullPolicyData.length >= 32, "full-debt policy read unavailable");
        uint256 fullPolicyError = abi.decode(fullPolicyData, (uint256));
        (bool cappedPolicyOk, bytes memory cappedPolicyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vAda, vCake, LIQUIDATOR, borrower, repayAmount
            )
        );
        require(cappedPolicyOk && cappedPolicyData.length >= 32, "capped-repay policy read unavailable");
        uint256 cappedPolicyError = abi.decode(cappedPolicyData, (uint256));
        require(fullPolicyError != 0 && cappedPolicyError == 0, "live policy did not enforce expected repay cap");
        emit CandidatePreflight(
            block.number, freshDebt, freshDebt, closeFactor,
            repayAmount, fullPolicyError, cappedPolicyError
        );

        uint256 borrowerCollateral = IERC20Fork(vCake).balanceOf(borrower);
        (bool seizeOk, bytes memory seizeData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateCalculateSeizeTokens(address,address,address,uint256)",
                borrower, vAda, vCake, repayAmount
            )
        );
        require(seizeOk && seizeData.length >= 64, "same-block seize quote unavailable");
        (uint256 seizeError, uint256 seizeTokens) = abi.decode(seizeData, (uint256, uint256));
        require(seizeError == 0 && seizeTokens > 0 && seizeTokens <= borrowerCollateral, "seize exceeds borrower collateral");

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", borrower, vCake)
        );
        require(incentiveOk && incentiveData.length >= 32, "effective liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        (bool treasuryOk, bytes memory treasuryData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("treasuryPercentMantissa()")
        );
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryShare = abi.decode(treasuryData, (uint256));
        (bool exchangeRateOk, bytes memory exchangeRateData) = vCake.staticcall(
            abi.encodeWithSignature("exchangeRateStored()")
        );
        require(exchangeRateOk && exchangeRateData.length >= 32, "collateral exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeRateData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryShare / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;

        // This is a normal shortfall liquidation, not a forced-liquidation case.
        // Confirm the same-block Comptroller shortfall before attempting the local-fork call.
        (bool liquidityOk, bytes memory liquidityData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("getAccountLiquidity(address)", borrower));
        require(liquidityOk && liquidityData.length >= 96, "account liquidity read unavailable");
        (uint256 liquidityError, , uint256 accountShortfall) =
            abi.decode(liquidityData, (uint256, uint256, uint256));
        require(liquidityError == 0 && accountShortfall > 0, "candidate is not shortfall-liquidatable");

        (bool liquidationPauseOk, bytes memory liquidationPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vAda, uint8(5))
        );
        require(liquidationPauseOk && liquidationPauseData.length >= 32, "liquidation pause read unavailable");
        require(!abi.decode(liquidationPauseData, (bool)), "borrow market liquidation paused");
        (bool seizePauseOk, bytes memory seizePauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vCake, uint8(4))
        );
        require(seizePauseOk && seizePauseData.length >= 32, "seize pause read unavailable");
        require(!abi.decode(seizePauseData, (bool)), "collateral seize paused");
        (bool redeemPauseOk, bytes memory redeemPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vCake, uint8(1))
        );
        require(redeemPauseOk && redeemPauseData.length >= 32, "redeem pause read unavailable");
        require(!abi.decode(redeemPauseData, (bool)), "collateral redeem paused");
        (bool restrictedOk, bytes memory restrictedData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("liquidationRestricted(address)", borrower)
        );
        require(restrictedOk && restrictedData.length >= 32, "Liquidator restriction read unavailable");
        bool restricted = abi.decode(restrictedData, (bool));
        require(!restricted, "borrower restriction requires allowlisting the exact project Executor");

        require(IVTokenCoreExecutor(vAda).isFlashLoanEnabled(), "vADA flash loan disabled");
        require(IERC20Fork(ada).balanceOf(vAda) >= repayAmount, "vADA flash cash insufficient");

        address[] memory path = new address[](2);
        path[0] = cake;
        path[1] = ada;
        uint256[] memory liquidationQuote =
            IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(collateralUnderlying, path);
        require(liquidationQuote.length == 2 && liquidationQuote[1] > repayAmount, "capped liquidation quote not profitable before gas");
        uint256 amountOutMin = liquidationQuote[1] * 9_900 / 10_000;

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));
        // Local-fork-only protocol authorization. Never written to BNB mainnet.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(ada, true);
        executor.setTokenAllowed(cake, true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vAda),
            flashLoanMarket: IVTokenCoreExecutor(vAda),
            collateralMarket: IVTokenCoreExecutor(vCake),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address recipient = address(0xBEEF);
        uint256 recipientBefore = IERC20Fork(ada).balanceOf(recipient);
        address[] memory bnbToUsdt = new address[](2);
        bnbToUsdt[0] = WBNB;
        bnbToUsdt[1] = ada;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToUsdt);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/USDT quote unavailable");

        bytes memory transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceScenarioWei);
        uint256 gasBefore = gasleft();
        (bool executionOk, ) = address(executor).call(transactionCalldata);
        require(executionOk, "executor flashLiquidate reverted on pinned fork");
        uint256 gasUsedUpperBound = gasBefore - gasleft() + _calldataIntrinsicGas(transactionCalldata);

        uint256 realizedProfit = IERC20Fork(ada).balanceOf(recipient) - recipientBefore;
        require(realizedProfit > 0, "fork liquidation completed without positive token proceeds");
        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);

        emit ForkSimulationResult(
            block.number,
            gasUsedUpperBound,
            tx.gasprice,
            bnbQuote[1],
            realizedProfit,
            gasCostRaw,
            gasReserveRaw,
            netProfitRaw,
            breakEvenGasPriceWei
        );
        // This is a measurement test, not a profitability assertion. The emitted net value
        // is the decision metric; no live opportunity is promoted by a passing test.
    }

    function testDec25UsdtBusdCandidateFullForkSimulation() public {
        uint256 candidateBlock = 141401792;
        address borrower = 0xF37A8fad82771Ee2C27b698163646cB99E228cA9;
        address vUsdt = 0xfD5840Cd36d94D7229439859C0112a4185BC0255;
        address vBusd = 0x95c78222B3D6e262426483D42CfA53685A67Ab9D;
        address usdt = 0x55d398326f99059fF775485246999027B3197955;
        address busd = 0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56;
        uint256 gasPriceScenarioWei = 50_000_000;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");

        // Match the accrual behavior before checking the live debt and seize amount.
        (bool accrueDebtOk, bytes memory accrueDebtData) =
            vUsdt.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueDebtOk && accrueDebtData.length >= 32, "vUSDT accrual failed");
        require(abi.decode(accrueDebtData, (uint256)) == 0, "vUSDT accrual error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) =
            vBusd.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vBUSD accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vBUSD accrual error");

        uint256 freshDebt = IVTokenCoreExecutor(vUsdt).borrowBalanceCurrent(borrower);
        require(freshDebt == 229771563225756675, "candidate debt changed from pinned scan");
        (bool closeFactorOk, bytes memory closeFactorData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeFactorOk && closeFactorData.length >= 32, "close factor read unavailable");
        uint256 closeFactor = abi.decode(closeFactorData, (uint256));
        uint256 repayAmount = freshDebt * closeFactor / WAD;
        require(repayAmount > 0 && repayAmount < freshDebt, "expected live close-factor cap not found");

        // Venus' actual liquidation policy is authoritative: the full-debt request is
        // rejected by the close-factor rule; the capped request must pass.
        (bool fullPolicyOk, bytes memory fullPolicyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vUsdt, vBusd, LIQUIDATOR, borrower, freshDebt
            )
        );
        require(fullPolicyOk && fullPolicyData.length >= 32, "full-debt policy read unavailable");
        uint256 fullPolicyError = abi.decode(fullPolicyData, (uint256));
        (bool cappedPolicyOk, bytes memory cappedPolicyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vUsdt, vBusd, LIQUIDATOR, borrower, repayAmount
            )
        );
        require(cappedPolicyOk && cappedPolicyData.length >= 32, "capped-repay policy read unavailable");
        uint256 cappedPolicyError = abi.decode(cappedPolicyData, (uint256));
        require(fullPolicyError != 0 && cappedPolicyError == 0, "live policy did not enforce expected repay cap");
        emit CandidatePreflight(
            block.number, freshDebt, freshDebt, closeFactor,
            repayAmount, fullPolicyError, cappedPolicyError
        );

        uint256 borrowerCollateral = IERC20Fork(vBusd).balanceOf(borrower);
        (bool seizeOk, bytes memory seizeData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateCalculateSeizeTokens(address,address,address,uint256)",
                borrower, vUsdt, vBusd, repayAmount
            )
        );
        require(seizeOk && seizeData.length >= 64, "same-block seize quote unavailable");
        (uint256 seizeError, uint256 seizeTokens) = abi.decode(seizeData, (uint256, uint256));
        require(seizeError == 0 && seizeTokens > 0 && seizeTokens <= borrowerCollateral, "seize exceeds borrower collateral");

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", borrower, vBusd)
        );
        require(incentiveOk && incentiveData.length >= 32, "effective liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        (bool treasuryOk, bytes memory treasuryData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("treasuryPercentMantissa()")
        );
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryShare = abi.decode(treasuryData, (uint256));
        (bool exchangeRateOk, bytes memory exchangeRateData) = vBusd.staticcall(
            abi.encodeWithSignature("exchangeRateStored()")
        );
        require(exchangeRateOk && exchangeRateData.length >= 32, "collateral exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeRateData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryShare / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;

        // This is a normal shortfall liquidation, not a forced-liquidation case.
        // Confirm the same-block Comptroller shortfall before attempting the local-fork call.
        (bool liquidityOk, bytes memory liquidityData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("getAccountLiquidity(address)", borrower));
        require(liquidityOk && liquidityData.length >= 96, "account liquidity read unavailable");
        (uint256 liquidityError, , uint256 accountShortfall) =
            abi.decode(liquidityData, (uint256, uint256, uint256));
        require(liquidityError == 0 && accountShortfall > 0, "candidate is not shortfall-liquidatable");

        (bool liquidationPauseOk, bytes memory liquidationPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vUsdt, uint8(5))
        );
        require(liquidationPauseOk && liquidationPauseData.length >= 32, "liquidation pause read unavailable");
        require(!abi.decode(liquidationPauseData, (bool)), "borrow market liquidation paused");
        (bool seizePauseOk, bytes memory seizePauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vBusd, uint8(4))
        );
        require(seizePauseOk && seizePauseData.length >= 32, "seize pause read unavailable");
        require(!abi.decode(seizePauseData, (bool)), "collateral seize paused");
        (bool redeemPauseOk, bytes memory redeemPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vBusd, uint8(1))
        );
        require(redeemPauseOk && redeemPauseData.length >= 32, "redeem pause read unavailable");
        require(!abi.decode(redeemPauseData, (bool)), "collateral redeem paused");
        (bool restrictedOk, bytes memory restrictedData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("liquidationRestricted(address)", borrower)
        );
        require(restrictedOk && restrictedData.length >= 32, "Liquidator restriction read unavailable");
        bool restricted = abi.decode(restrictedData, (bool));
        require(!restricted, "borrower restriction requires allowlisting the exact project Executor");

        require(IVTokenCoreExecutor(vUsdt).isFlashLoanEnabled(), "vUSDT flash loan disabled");
        require(IERC20Fork(usdt).balanceOf(vUsdt) >= repayAmount, "vUSDT flash cash insufficient");

        address[] memory path = new address[](2);
        path[0] = busd;
        path[1] = usdt;
        uint256[] memory liquidationQuote =
            IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(collateralUnderlying, path);
        require(liquidationQuote.length == 2 && liquidationQuote[1] > repayAmount, "capped liquidation quote not profitable before gas");
        uint256 amountOutMin = liquidationQuote[1] * 9_900 / 10_000;

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));
        // Local-fork-only protocol authorization. Never written to BNB mainnet.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(usdt, true);
        executor.setTokenAllowed(busd, true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vUsdt),
            flashLoanMarket: IVTokenCoreExecutor(vUsdt),
            collateralMarket: IVTokenCoreExecutor(vBusd),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address recipient = address(0xBEEF);
        uint256 recipientBefore = IERC20Fork(usdt).balanceOf(recipient);
        address[] memory bnbToUsdt = new address[](2);
        bnbToUsdt[0] = WBNB;
        bnbToUsdt[1] = usdt;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToUsdt);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/USDT quote unavailable");

        bytes memory transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceScenarioWei);
        uint256 gasBefore = gasleft();
        (bool executionOk, ) = address(executor).call(transactionCalldata);
        require(executionOk, "executor flashLiquidate reverted on pinned fork");
        uint256 gasUsedUpperBound = gasBefore - gasleft() + _calldataIntrinsicGas(transactionCalldata);

        uint256 realizedProfit = IERC20Fork(usdt).balanceOf(recipient) - recipientBefore;
        require(realizedProfit > 0, "fork liquidation completed without positive token proceeds");
        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);

        emit ForkSimulationResult(
            block.number,
            gasUsedUpperBound,
            tx.gasprice,
            bnbQuote[1],
            realizedProfit,
            gasCostRaw,
            gasReserveRaw,
            netProfitRaw,
            breakEvenGasPriceWei
        );
        // This is a measurement test, not a profitability assertion. The emitted net value
        // is the decision metric; no live opportunity is promoted by a passing test.
    }

    function testPancakeV2FactoryAndCakeWbnbPairOnPinnedBnbFork() public {
        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), PINNED_BLOCK);
        require(block.chainid == 56 && block.number == PINNED_BLOCK, "wrong BNB fork");

        address pair = IPancakeV2FactoryFlash(PANCAKE_V2_FACTORY).getPair(CAKE, WBNB);
        require(pair != address(0) && pair.code.length > 0, "CAKE/WBNB Pancake V2 pair missing");
        require(IPancakeV2PairFlash(pair).factory() == PANCAKE_V2_FACTORY, "pair factory mismatch");
        address token0 = IPancakeV2PairFlash(pair).token0();
        address token1 = IPancakeV2PairFlash(pair).token1();
        require(
            (token0 == CAKE && token1 == WBNB) || (token0 == WBNB && token1 == CAKE),
            "pair token orientation mismatch"
        );

        PancakeV2FlashSwapExecutor executor = new PancakeV2FlashSwapExecutor(UNITROLLER, LIQUIDATOR);
        uint256 amountOut = 1 ether;
        uint256 expectedRepayment = (amountOut * 10_000 + 9_975 - 1) / 9_975;
        require(executor.requiredPairRepayment(amountOut) == expectedRepayment, "V2 fee invariant mismatch");
    }

    /// @notice Confirms the 2026-12-24 scan repay is rejected by Venus' live close-factor rule at its pinned block.
    /// @dev This is a read-only protocol preflight on a disposable fork; it does not attempt liquidation.
    function testDec24CandidateMustFailClosedAtCurrentCloseFactor() public {
        uint256 candidateBlock = 141267797;
        address borrower = 0xF37A8fad82771Ee2C27b698163646cB99E228cA9;
        address vUsdt = 0xfD5840Cd36d94D7229439859C0112a4185BC0255;
        address vBusd = 0x95c78222B3D6e262426483D42CfA53685A67Ab9D;
        uint256 requestedRepay = 229753346413223019;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "candidate fork block mismatch");

        // Match the accrual sequence performed by Liquidator before it calls VToken liquidation.
        (bool accrueBorrowOk, bytes memory accrueBorrowData) = vUsdt.call(
            abi.encodeWithSignature("accrueInterest()")
        );
        require(accrueBorrowOk && accrueBorrowData.length >= 32, "vUSDT interest accrual failed");
        require(abi.decode(accrueBorrowData, (uint256)) == 0, "vUSDT accrual returned error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) = vBusd.call(
            abi.encodeWithSignature("accrueInterest()")
        );
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vBUSD interest accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vBUSD accrual returned error");

        (bool borrowBalanceOk, bytes memory borrowBalanceData) = vUsdt.staticcall(
            abi.encodeWithSignature("borrowBalanceStored(address)", borrower)
        );
        require(borrowBalanceOk && borrowBalanceData.length >= 32, "borrow balance read unavailable");
        uint256 freshBorrowBalance = abi.decode(borrowBalanceData, (uint256));

        (bool closeFactorOk, bytes memory closeFactorData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("closeFactorMantissa()")
        );
        require(closeFactorOk && closeFactorData.length >= 32, "close factor read unavailable");
        uint256 closeFactor = abi.decode(closeFactorData, (uint256));
        uint256 maxCloseFactorRepay = freshBorrowBalance * closeFactor / WAD;
        require(maxCloseFactorRepay > 0, "close-factor repayment cap is zero");
        require(requestedRepay > maxCloseFactorRepay, "scan repay is not above current close-factor cap");

        // The Liquidator contract is the caller seen by VToken and passed to Comptroller policy.
        (bool requestedCheckOk, bytes memory requestedCheckData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vUsdt,
                vBusd,
                LIQUIDATOR,
                borrower,
                requestedRepay
            )
        );
        require(requestedCheckOk && requestedCheckData.length >= 32, "requested-repay policy read failed");
        uint256 requestedPolicyError = abi.decode(requestedCheckData, (uint256));
        require(requestedPolicyError == 17, "candidate rejected for a reason other than TOO_MUCH_REPAY");

        (bool cappedCheckOk, bytes memory cappedCheckData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vUsdt,
                vBusd,
                LIQUIDATOR,
                borrower,
                maxCloseFactorRepay
            )
        );
        require(cappedCheckOk && cappedCheckData.length >= 32, "capped-repay policy read failed");
        uint256 cappedPolicyError = abi.decode(cappedCheckData, (uint256));
        require(cappedPolicyError == 0, "borrower is not liquidatable at the close-factor cap");

        emit CandidatePreflight(
            block.number,
            requestedRepay,
            freshBorrowBalance,
            closeFactor,
            maxCloseFactorRepay,
            requestedPolicyError,
            cappedPolicyError
        );
    }

    /// @notice Full local-fork execution of the Dec 27 ADA-debt/BUSD-collateral candidate.
    /// @dev Uses the exact live-scan block. Any authorization slot override is confined to this disposable fork.
    function testDec27AdaBusdCandidateFullForkSimulation() public {
        uint256 candidateBlock = 141675994;
        address borrower = 0x5D1124FB77c539eC92E3ef853053bBcE1E98271b;
        address vAda = 0x9A0AF7FDb2065Ce470D72664DE73cAE409dA28Ec;
        address vBusd = 0x95c78222B3D6e262426483D42CfA53685A67Ab9D;
        address ada = 0x3EE2200Efb3400fAbB9AacF31297cBdD1d435D47;
        address busd = 0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56;
        uint256 gasPriceScenarioWei = 50_000_000;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "Dec 27 candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");

        (bool accrueDebtOk, bytes memory accrueDebtData) =
            vAda.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueDebtOk && accrueDebtData.length >= 32, "vADA accrual failed");
        require(abi.decode(accrueDebtData, (uint256)) == 0, "vADA accrual error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) =
            vBusd.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vBUSD accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vBUSD accrual error");

        uint256 freshDebt = IVTokenCoreExecutor(vAda).borrowBalanceCurrent(borrower);
        require(freshDebt > 0, "candidate debt is zero");
        (bool closeFactorOk, bytes memory closeFactorData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeFactorOk && closeFactorData.length >= 32, "close factor read unavailable");
        uint256 maxCloseFactorRepay = freshDebt * abi.decode(closeFactorData, (uint256)) / WAD;
        require(maxCloseFactorRepay > 0, "close-factor repay cap is zero");

        uint256 borrowerCollateral = IERC20Fork(vBusd).balanceOf(borrower);
        require(borrowerCollateral > 0, "candidate BUSD collateral is zero");
        uint256 low;
        uint256 high = maxCloseFactorRepay;
        while (low < high) {
            uint256 mid = low + (high - low + 1) / 2;
            (uint256 quoteError, uint256 seizeTokens) =
                _quoteCandidateSeizeTokens(borrower, vAda, vBusd, mid);
            if (quoteError == 0 && seizeTokens <= borrowerCollateral) low = mid;
            else high = mid - 1;
        }
        uint256 collateralBackedRepay = low;
        uint256 repayAmount = collateralBackedRepay * COLLATERAL_HEADROOM_BPS / 10_000;
        require(repayAmount > 0, "no collateral-backed repay amount");

        (bool policyOk, bytes memory policyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vAda, vBusd, LIQUIDATOR, borrower, repayAmount
            )
        );
        require(policyOk && policyData.length >= 32, "Venus liquidation policy read failed");
        uint256 policyError = abi.decode(policyData, (uint256));
        require(policyError == 0, "Venus rejected collateral-backed repay");

        (uint256 seizeError, uint256 seizeTokens) =
            _quoteCandidateSeizeTokens(borrower, vAda, vBusd, repayAmount);
        require(seizeError == 0 && seizeTokens > 0 && seizeTokens <= borrowerCollateral,
            "candidate seize exceeds borrower collateral");

        (bool restrictionOk, bytes memory restrictionData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("liquidationRestricted(address)", borrower)
        );
        require(restrictionOk && restrictionData.length >= 32, "borrower restriction read unavailable");
        require(!abi.decode(restrictionData, (bool)),
            "borrower restriction requires allowlisting the exact project Executor");

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", borrower, vBusd)
        );
        require(incentiveOk && incentiveData.length >= 32, "liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        (bool treasuryOk, bytes memory treasuryData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("treasuryPercentMantissa()")
        );
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryShare = abi.decode(treasuryData, (uint256));
        (bool exchangeOk, bytes memory exchangeData) = vBusd.staticcall(
            abi.encodeWithSignature("exchangeRateStored()")
        );
        require(exchangeOk && exchangeData.length >= 32, "BUSD exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryShare / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;
        require(collateralUnderlying > 0, "no BUSD underlying received");

        require(IVTokenCoreExecutor(vAda).isFlashLoanEnabled(), "vADA flash loan disabled");
        require(IERC20Fork(ada).balanceOf(vAda) >= repayAmount, "vADA flash cash insufficient");

        address[] memory path = new address[](2);
        path[0] = busd;
        path[1] = ada;
        uint256[] memory liquidationQuote =
            IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(collateralUnderlying, path);
        require(liquidationQuote.length == 2 && liquidationQuote[1] > repayAmount,
            "same-block BUSD/ADA quote not gross-profitable");
        uint256 amountOutMin = liquidationQuote[1] * 9_900 / 10_000;

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));
        // Simulate only Unitroller flash-loan authorization on this disposable local fork.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(ada, true);
        executor.setTokenAllowed(busd, true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vAda),
            flashLoanMarket: IVTokenCoreExecutor(vAda),
            collateralMarket: IVTokenCoreExecutor(vBusd),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address recipient = address(0xBEEF);
        uint256 recipientBefore = IERC20Fork(ada).balanceOf(recipient);
        address[] memory bnbToAda = new address[](2);
        bnbToAda[0] = WBNB;
        bnbToAda[1] = ada;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToAda);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/ADA gas conversion unavailable");

        // Estimate the exact top-level transaction envelope with a fixed, explicit caller.
        // The caller is allowlisted only on this disposable fork; no mainnet authorization is changed.
        executor.setOperator(ESTIMATE_FROM, true);
        bytes memory transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceScenarioWei);
        vm.prank(ESTIMATE_FROM);
        (bool executionOk, bytes memory executionResult) = address(executor).call(transactionCalldata);
        if (!executionOk) {
            assembly { revert(add(executionResult, 32), mload(executionResult)) }
        }
        VmFork.Gas memory measuredCall = vm.lastCallGas();
        uint256 intrinsicGas = _calldataIntrinsicGas(transactionCalldata);
        uint256 gasUsedUpperBound = uint256(measuredCall.gasTotalUsed) + intrinsicGas;
        require(measuredCall.gasTotalUsed > 0, "top-level executor call gas measurement unavailable");
        emit TopLevelGasEstimate(
            block.number, ESTIMATE_FROM, address(executor), keccak256(transactionCalldata),
            measuredCall.gasTotalUsed, intrinsicGas, gasUsedUpperBound, tx.gasprice
        );

        uint256 realizedProfit = IERC20Fork(ada).balanceOf(recipient) - recipientBefore;
        require(realizedProfit > 0, "fork liquidation completed without positive ADA proceeds");
        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);

        emit CandidateSizing(
            maxCloseFactorRepay, borrowerCollateral, seizeTokens,
            collateralBackedRepay, repayAmount
        );
        emit ForkSimulationResult(
            block.number, gasUsedUpperBound, tx.gasprice, bnbQuote[1],
            realizedProfit, gasCostRaw, gasReserveRaw, netProfitRaw, breakEvenGasPriceWei
        );
        // Measurement only: netProfitRaw is the decision metric; no live trade is promoted here.
    }


    /// @notice Full local-fork simulation of the live ETH-debt/XVS-collateral candidate.
    /// @dev Pinned to the live scan's evaluated block; all authorization changes stay on the disposable fork.
    function testDec27EthXvsCandidateFullForkSimulation() public {
        uint256 candidateBlock = 141679451;
        address borrower = 0xb3fc535F715a163bfeB71F40082f5fC1C60e1667;
        address vEth = 0xf508fCD89b8bd15579dc79A6827cB4686A3592c8;
        address vXvs = 0x151B1e2635A717bcDc836ECd6FbB62B674FE3E1D;
        address ethToken = 0x2170Ed0880ac9A755fd29B2688956BD959F933F8;
        address xvsToken = 0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63;
        uint256 gasPriceScenarioWei = 50_000_000;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "ETH/XVS candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");

        (bool accrueDebtOk, bytes memory accrueDebtData) =
            vEth.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueDebtOk && accrueDebtData.length >= 32, "vETH accrual failed");
        require(abi.decode(accrueDebtData, (uint256)) == 0, "vETH accrual error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) =
            vXvs.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vXVS accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vXVS accrual error");

        uint256 freshDebt = IVTokenCoreExecutor(vEth).borrowBalanceCurrent(borrower);
        require(freshDebt > 0, "candidate ETH debt is zero");
        (bool closeFactorOk, bytes memory closeFactorData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeFactorOk && closeFactorData.length >= 32, "close factor unavailable");
        uint256 maxCloseFactorRepay = freshDebt * abi.decode(closeFactorData, (uint256)) / WAD;
        require(maxCloseFactorRepay > 0, "close-factor repay cap is zero");

        uint256 borrowerCollateral = IERC20Fork(vXvs).balanceOf(borrower);
        require(borrowerCollateral > 0, "candidate XVS collateral is zero");
        uint256 low;
        uint256 high = maxCloseFactorRepay;
        while (low < high) {
            uint256 mid = low + (high - low + 1) / 2;
            (uint256 quoteError, uint256 seizeTokens) =
                _quoteCandidateSeizeTokens(borrower, vEth, vXvs, mid);
            if (quoteError == 0 && seizeTokens <= borrowerCollateral) low = mid;
            else high = mid - 1;
        }
        uint256 collateralBackedRepay = low;
        uint256 repayAmount = collateralBackedRepay * COLLATERAL_HEADROOM_BPS / 10_000;
        require(repayAmount > 0, "no collateral-backed ETH repay");

        (bool policyOk, bytes memory policyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vEth, vXvs, LIQUIDATOR, borrower, repayAmount
            )
        );
        require(policyOk && policyData.length >= 32, "Venus liquidation policy unavailable");
        require(abi.decode(policyData, (uint256)) == 0, "Venus rejected ETH/XVS liquidation");

        (uint256 seizeError, uint256 seizeTokens) =
            _quoteCandidateSeizeTokens(borrower, vEth, vXvs, repayAmount);
        require(seizeError == 0 && seizeTokens > 0 && seizeTokens <= borrowerCollateral,
            "XVS seize exceeds borrower collateral");

        (bool restrictionOk, bytes memory restrictionData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("liquidationRestricted(address)", borrower));
        require(restrictionOk && restrictionData.length >= 32, "borrower restriction read unavailable");
        require(!abi.decode(restrictionData, (bool)),
            "borrower restriction requires exact project Executor allowlist");

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", borrower, vXvs)
        );
        require(incentiveOk && incentiveData.length >= 32, "liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        (bool treasuryOk, bytes memory treasuryData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("treasuryPercentMantissa()"));
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryShare = abi.decode(treasuryData, (uint256));
        (bool exchangeOk, bytes memory exchangeData) =
            vXvs.staticcall(abi.encodeWithSignature("exchangeRateStored()"));
        require(exchangeOk && exchangeData.length >= 32, "vXVS exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryShare / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;
        require(collateralUnderlying > 0, "no XVS underlying received");

        require(IVTokenCoreExecutor(vEth).isFlashLoanEnabled(), "vETH flash loan disabled");
        require(IERC20Fork(ethToken).balanceOf(vEth) >= repayAmount, "vETH flash cash insufficient");

        address[] memory path = new address[](3);
        path[0] = xvsToken;
        path[1] = WBNB;
        path[2] = ethToken;
        uint256[] memory liquidationQuote =
            IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(collateralUnderlying, path);
        require(liquidationQuote.length == 3 && liquidationQuote[2] > repayAmount,
            "same-block XVS/ETH quote is not gross-profitable");
        uint256 amountOutMin = liquidationQuote[2] * 9_900 / 10_000;

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(ethToken, true);
        executor.setTokenAllowed(xvsToken, true);
        executor.setTokenAllowed(WBNB, true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vEth),
            flashLoanMarket: IVTokenCoreExecutor(vEth),
            collateralMarket: IVTokenCoreExecutor(vXvs),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address recipient = address(0xBEEF);
        uint256 recipientBefore = IERC20Fork(ethToken).balanceOf(recipient);
        address[] memory bnbToEth = new address[](2);
        bnbToEth[0] = WBNB;
        bnbToEth[1] = ethToken;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToEth);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/ETH gas conversion unavailable");

        bytes memory transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceScenarioWei);
        uint256 gasBefore = gasleft();
        (bool executionOk, bytes memory executionResult) = address(executor).call(transactionCalldata);
        if (!executionOk) {
            assembly { revert(add(executionResult, 32), mload(executionResult)) }
        }
        uint256 gasUsedUpperBound = gasBefore - gasleft() + _calldataIntrinsicGas(transactionCalldata);

        uint256 realizedProfit = IERC20Fork(ethToken).balanceOf(recipient) - recipientBefore;
        require(realizedProfit > 0, "fork liquidation produced no positive ETH proceeds");
        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);

        emit CandidateSizing(maxCloseFactorRepay, borrowerCollateral, seizeTokens, collateralBackedRepay, repayAmount);
        emit ForkSimulationResult(
            block.number, gasUsedUpperBound, tx.gasprice, bnbQuote[1],
            realizedProfit, gasCostRaw, gasReserveRaw, netProfitRaw, breakEvenGasPriceWei
        );
    }

    function _quoteCandidateSeizeTokens(
        address borrower,
        address debtMarket,
        address collateralMarket,
        uint256 repayAmount
    ) private view returns (uint256 errorCode, uint256 seizeTokens) {
        (bool ok, bytes memory result) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateCalculateSeizeTokens(address,address,address,uint256)",
                borrower, debtMarket, collateralMarket, repayAmount
            )
        );
        require(ok && result.length >= 64, "candidate seize quote unavailable");
        return abi.decode(result, (uint256, uint256));
    }

    function _quoteSeizeTokens(uint256 repayAmount) private view returns (uint256 errorCode, uint256 seizeTokens) {
        (bool ok, bytes memory result) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateCalculateSeizeTokens(address,address,address,uint256)",
                BORROWER,
                VCAKE,
                VCOLLATERAL,
                repayAmount
            )
        );
        require(ok && result.length >= 64, "VENUS_SEIZE_QUOTE_UNAVAILABLE_AT_PINNED_BLOCK");
        return abi.decode(result, (uint256, uint256));
    }

    function _calldataIntrinsicGas(bytes memory data) private pure returns (uint256 gasCost) {
        gasCost = 21_000;
        for (uint256 i; i < data.length; ++i) {
            gasCost += data[i] == 0 ? 4 : 16;
        }
    }

    function _ceilDiv(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        require(denominator != 0, "division by zero");
        return numerator == 0 ? 0 : (numerator - 1) / denominator + 1;
    }

    /// @notice Re-simulates the strongest Dec 27 live-screen USDT/BUSD candidate at its exact scan block.
    /// @dev All protocol authorization changes are confined to this disposable local fork.
    function testDec27LiveUsdtBusdCandidateFullForkSimulation() public {
        uint256 candidateBlock = 141740926;
        address borrower = 0xF37A8fad82771Ee2C27b698163646cB99E228cA9;
        address vUsdt = 0xfD5840Cd36d94D7229439859C0112a4185BC0255;
        address vBusd = 0x95c78222B3D6e262426483D42CfA53685A67Ab9D;
        address usdt = 0x55d398326f99059fF775485246999027B3197955;
        address busd = 0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56;
        uint256 gasPriceScenarioWei = 50_000_000;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "live candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");

        (bool accrueDebtOk, bytes memory accrueDebtData) =
            vUsdt.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueDebtOk && accrueDebtData.length >= 32, "vUSDT accrual failed");
        require(abi.decode(accrueDebtData, (uint256)) == 0, "vUSDT accrual error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) =
            vBusd.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vBUSD accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vBUSD accrual error");

        uint256 freshDebt = IVTokenCoreExecutor(vUsdt).borrowBalanceCurrent(borrower);
        require(freshDebt > 0, "candidate USDT debt is zero");
        (bool closeFactorOk, bytes memory closeFactorData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeFactorOk && closeFactorData.length >= 32, "close factor unavailable");
        uint256 closeFactor = abi.decode(closeFactorData, (uint256));
        uint256 repayAmount = freshDebt * closeFactor / WAD;
        require(repayAmount > 0 && repayAmount < freshDebt, "invalid live close-factor cap");

        (bool policyOk, bytes memory policyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vUsdt, vBusd, LIQUIDATOR, borrower, repayAmount
            )
        );
        require(policyOk && policyData.length >= 32, "Venus liquidation policy unavailable");
        require(abi.decode(policyData, (uint256)) == 0, "Venus rejected live candidate repay");

        uint256 borrowerCollateral = IERC20Fork(vBusd).balanceOf(borrower);
        (uint256 seizeError, uint256 seizeTokens) =
            _quoteCandidateSeizeTokens(borrower, vUsdt, vBusd, repayAmount);
        require(
            seizeError == 0 && seizeTokens > 0 && seizeTokens <= borrowerCollateral,
            "live candidate seize exceeds borrower collateral"
        );

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", borrower, vBusd)
        );
        require(incentiveOk && incentiveData.length >= 32, "effective liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        (bool treasuryOk, bytes memory treasuryData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("treasuryPercentMantissa()"));
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryShare = abi.decode(treasuryData, (uint256));
        (bool exchangeOk, bytes memory exchangeData) =
            vBusd.staticcall(abi.encodeWithSignature("exchangeRateStored()"));
        require(exchangeOk && exchangeData.length >= 32, "vBUSD exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryShare / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;
        require(collateralUnderlying > 0, "no BUSD underlying received");

        (bool restrictionOk, bytes memory restrictionData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("liquidationRestricted(address)", borrower));
        require(restrictionOk && restrictionData.length >= 32, "borrower restriction unavailable");
        require(!abi.decode(restrictionData, (bool)), "borrower requires exact Executor allowlisting");

        (bool liquidationPauseOk, bytes memory liquidationPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vUsdt, uint8(5))
        );
        require(liquidationPauseOk && liquidationPauseData.length >= 32, "liquidation pause unavailable");
        require(!abi.decode(liquidationPauseData, (bool)), "borrow market liquidation paused");
        (bool seizePauseOk, bytes memory seizePauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vBusd, uint8(4))
        );
        require(seizePauseOk && seizePauseData.length >= 32, "seize pause unavailable");
        require(!abi.decode(seizePauseData, (bool)), "collateral seize paused");
        (bool redeemPauseOk, bytes memory redeemPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vBusd, uint8(1))
        );
        require(redeemPauseOk && redeemPauseData.length >= 32, "redeem pause unavailable");
        require(!abi.decode(redeemPauseData, (bool)), "collateral redeem paused");

        require(IVTokenCoreExecutor(vUsdt).isFlashLoanEnabled(), "vUSDT flash loan disabled");
        require(IERC20Fork(usdt).balanceOf(vUsdt) >= repayAmount, "vUSDT flash cash insufficient");

        address[] memory path = new address[](2);
        path[0] = busd;
        path[1] = usdt;
        uint256[] memory liquidationQuote =
            IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(collateralUnderlying, path);
        require(
            liquidationQuote.length == 2 && liquidationQuote[1] > repayAmount,
            "same-block BUSD/USDT quote is not gross-profitable"
        );
        uint256 amountOutMin = liquidationQuote[1] * 9_900 / 10_000;

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));
        // Disposable-fork-only Venus flash-loan authorization; never a mainnet write.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(usdt, true);
        executor.setTokenAllowed(busd, true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vUsdt),
            flashLoanMarket: IVTokenCoreExecutor(vUsdt),
            collateralMarket: IVTokenCoreExecutor(vBusd),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address recipient = address(0xBEEF);
        uint256 recipientBefore = IERC20Fork(usdt).balanceOf(recipient);
        address[] memory bnbToUsdt = new address[](2);
        bnbToUsdt[0] = WBNB;
        bnbToUsdt[1] = usdt;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToUsdt);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/USDT gas conversion unavailable");

        // Exact calldata, explicit operator/from address, and local-fork-only operator authorization.
        executor.setOperator(ESTIMATE_FROM, true);
        bytes memory transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceScenarioWei);
        vm.prank(ESTIMATE_FROM);
        (bool executionOk, bytes memory executionResult) = address(executor).call(transactionCalldata);
        if (!executionOk) {
            assembly { revert(add(executionResult, 32), mload(executionResult)) }
        }
        VmFork.Gas memory measuredCall = vm.lastCallGas();
        uint256 intrinsicGas = _calldataIntrinsicGas(transactionCalldata);
        uint256 gasUsedUpperBound = uint256(measuredCall.gasTotalUsed) + intrinsicGas;
        require(measuredCall.gasTotalUsed > 0, "top-level executor call gas measurement unavailable");
        emit TopLevelGasEstimate(
            block.number, ESTIMATE_FROM, address(executor), keccak256(transactionCalldata),
            measuredCall.gasTotalUsed, intrinsicGas, gasUsedUpperBound, tx.gasprice
        );

        uint256 realizedProfit = IERC20Fork(usdt).balanceOf(recipient) - recipientBefore;
        require(realizedProfit > 0, "fork liquidation produced no positive USDT proceeds");
        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);

        emit CandidateSizing(repayAmount, borrowerCollateral, seizeTokens, repayAmount, repayAmount);
        emit ForkSimulationResult(
            block.number, gasUsedUpperBound, tx.gasprice, bnbQuote[1],
            realizedProfit, gasCostRaw, gasReserveRaw, netProfitRaw, breakEvenGasPriceWei
        );
        // Measurement only: a passing test does not promote this candidate to live execution.
    }

    function testDec27LiveUsdtXvsCandidateFullForkSimulation() public {
        uint256 candidateBlock = 141743424;
        address borrower = 0xF37A8fad82771Ee2C27b698163646cB99E228cA9;
        address vUsdt = 0xfD5840Cd36d94D7229439859C0112a4185BC0255;
        address vXvs = 0x151B1e2635A717bcDc836ECd6FbB62B674FE3E1D;
        address usdt = 0x55d398326f99059fF775485246999027B3197955;
        address xvsToken = 0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63;
        uint256 gasPriceScenarioWei = 50_000_000;

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "live candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");

        (bool accrueDebtOk, bytes memory accrueDebtData) =
            vUsdt.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueDebtOk && accrueDebtData.length >= 32, "vUSDT accrual failed");
        require(abi.decode(accrueDebtData, (uint256)) == 0, "vUSDT accrual error");
        (bool accrueCollateralOk, bytes memory accrueCollateralData) =
            vXvs.call(abi.encodeWithSignature("accrueInterest()"));
        require(accrueCollateralOk && accrueCollateralData.length >= 32, "vXVS accrual failed");
        require(abi.decode(accrueCollateralData, (uint256)) == 0, "vXVS accrual error");

        uint256 freshDebt = IVTokenCoreExecutor(vUsdt).borrowBalanceCurrent(borrower);
        require(freshDebt > 0, "candidate USDT debt is zero");
        (bool closeFactorOk, bytes memory closeFactorData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeFactorOk && closeFactorData.length >= 32, "close factor unavailable");
        uint256 closeFactor = abi.decode(closeFactorData, (uint256));
        uint256 repayAmount = freshDebt * closeFactor / WAD;
        require(repayAmount > 0 && repayAmount < freshDebt, "invalid live close-factor cap");

        (bool policyOk, bytes memory policyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                vUsdt, vXvs, LIQUIDATOR, borrower, repayAmount
            )
        );
        require(policyOk && policyData.length >= 32, "Venus liquidation policy unavailable");
        require(abi.decode(policyData, (uint256)) == 0, "Venus rejected live candidate repay");

        uint256 borrowerCollateral = IERC20Fork(vXvs).balanceOf(borrower);
        (uint256 seizeError, uint256 seizeTokens) =
            _quoteCandidateSeizeTokens(borrower, vUsdt, vXvs, repayAmount);
        require(
            seizeError == 0 && seizeTokens > 0 && seizeTokens <= borrowerCollateral,
            "live candidate seize exceeds borrower collateral"
        );

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", borrower, vXvs)
        );
        require(incentiveOk && incentiveData.length >= 32, "effective liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        (bool treasuryOk, bytes memory treasuryData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("treasuryPercentMantissa()"));
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryShare = abi.decode(treasuryData, (uint256));
        (bool exchangeOk, bytes memory exchangeData) =
            vXvs.staticcall(abi.encodeWithSignature("exchangeRateStored()"));
        require(exchangeOk && exchangeData.length >= 32, "vXVS exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryShare / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;
        require(collateralUnderlying > 0, "no XVS underlying received");

        (bool restrictionOk, bytes memory restrictionData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("liquidationRestricted(address)", borrower));
        require(restrictionOk && restrictionData.length >= 32, "borrower restriction unavailable");
        require(!abi.decode(restrictionData, (bool)), "borrower requires exact Executor allowlisting");

        (bool liquidationPauseOk, bytes memory liquidationPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vUsdt, uint8(5))
        );
        require(liquidationPauseOk && liquidationPauseData.length >= 32, "liquidation pause unavailable");
        require(!abi.decode(liquidationPauseData, (bool)), "borrow market liquidation paused");
        (bool seizePauseOk, bytes memory seizePauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vXvs, uint8(4))
        );
        require(seizePauseOk && seizePauseData.length >= 32, "seize pause unavailable");
        require(!abi.decode(seizePauseData, (bool)), "collateral seize paused");
        (bool redeemPauseOk, bytes memory redeemPauseData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", vXvs, uint8(1))
        );
        require(redeemPauseOk && redeemPauseData.length >= 32, "redeem pause unavailable");
        require(!abi.decode(redeemPauseData, (bool)), "collateral redeem paused");

        require(IVTokenCoreExecutor(vUsdt).isFlashLoanEnabled(), "vUSDT flash loan disabled");
        require(IERC20Fork(usdt).balanceOf(vUsdt) >= repayAmount, "vUSDT flash cash insufficient");

        address[] memory path = new address[](3);
        path[0] = xvsToken;
        path[1] = WBNB;
        path[2] = usdt;
        uint256[] memory liquidationQuote =
            IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(collateralUnderlying, path);
        require(
            liquidationQuote.length == 3 && liquidationQuote[2] > repayAmount,
            "same-block XVS/WBNB/USDT quote is not gross-profitable"
        );
        uint256 amountOutMin = liquidationQuote[2] * 9_900 / 10_000;

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executor.setProfitRecipient(address(0xBEEF));
        // Disposable-fork-only Venus flash-loan authorization; never a mainnet write.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(usdt, true);
        executor.setTokenAllowed(xvsToken, true);
        executor.setTokenAllowed(WBNB, true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vUsdt),
            flashLoanMarket: IVTokenCoreExecutor(vUsdt),
            collateralMarket: IVTokenCoreExecutor(vXvs),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address recipient = address(0xBEEF);
        uint256 recipientBefore = IERC20Fork(usdt).balanceOf(recipient);
        address[] memory bnbToUsdt = new address[](2);
        bnbToUsdt[0] = WBNB;
        bnbToUsdt[1] = usdt;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToUsdt);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/USDT gas conversion unavailable");

        // Exact calldata, explicit operator/from address, and local-fork-only operator authorization.
        executor.setOperator(ESTIMATE_FROM, true);
        bytes memory transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceScenarioWei);
        vm.prank(ESTIMATE_FROM);
        (bool executionOk, bytes memory executionResult) = address(executor).call(transactionCalldata);
        if (!executionOk) {
            assembly { revert(add(executionResult, 32), mload(executionResult)) }
        }
        VmFork.Gas memory measuredCall = vm.lastCallGas();
        uint256 intrinsicGas = _calldataIntrinsicGas(transactionCalldata);
        uint256 gasUsedUpperBound = uint256(measuredCall.gasTotalUsed) + intrinsicGas;
        require(measuredCall.gasTotalUsed > 0, "top-level executor call gas measurement unavailable");
        emit TopLevelGasEstimate(
            block.number, ESTIMATE_FROM, address(executor), keccak256(transactionCalldata),
            measuredCall.gasTotalUsed, intrinsicGas, gasUsedUpperBound, tx.gasprice
        );

        uint256 realizedProfit = IERC20Fork(usdt).balanceOf(recipient) - recipientBefore;
        require(realizedProfit > 0, "fork liquidation produced no positive USDT proceeds");
        uint256 gasCostWei = gasUsedUpperBound * tx.gasprice;
        uint256 gasCostRaw = _ceilDiv(gasCostWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1]);

        emit CandidateSizing(repayAmount, borrowerCollateral, seizeTokens, repayAmount, repayAmount);
        emit ForkSimulationResult(
            block.number, gasUsedUpperBound, tx.gasprice, bnbQuote[1],
            realizedProfit, gasCostRaw, gasReserveRaw, netProfitRaw, breakEvenGasPriceWei
        );
        // Measurement only: a passing test does not promote this candidate to live execution.
    }
}
