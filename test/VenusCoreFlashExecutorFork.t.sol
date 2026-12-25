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

    event CandidateSizing(
        uint256 requestedRepay,
        uint256 borrowerCollateralVTokens,
        uint256 requestedSeizeVTokens,
        uint256 maxCollateralBackedRepay,
        uint256 executionRepay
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

    /// @notice Replays the best reconciled candidate from the 2026-12-24 read-only scan.
    /// @dev Authorization is overridden only in this disposable local fork; this is not mainnet proof.
    function testDec24CandidateMustClearExactForkGasAndNetProfitGate() public {
        uint256 candidateBlock = 141267797;
        address borrower = 0xf37a8fad82771ee2c27b698163646cb99e228ca9;
        address vUsdt = 0xfd5840cd36d94d7229439859c0112a4185bc0255;
        address vBusd = 0x95c78222b3d6e262426483d42cfa53685a67ab9d;
        address usdt = 0x55d398326f99059ff775485246999027b3197955;
        address busd = 0xe9e7cea3dedca5984780bafc599bd69add087d56;
        address wbnb = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
        uint256 repayAmount = 229753346413223019;
        uint256 gasPriceWei = 50_000_000; // pinned scan scenario: 0.05 gwei

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), candidateBlock);
        require(block.chainid == 56 && block.number == candidateBlock, "candidate fork block mismatch");
        require(uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff == 0, "Venus flash loans paused");
        require(IVTokenCoreExecutor(vUsdt).isFlashLoanEnabled(), "vUSDT flash loan disabled");
        require(IERC20Fork(usdt).balanceOf(vUsdt) >= repayAmount, "vUSDT cash below repay amount");

        // The scan's candidate is only eligible if Venus' account restriction permits this Executor.
        // Do not mutate Liquidator restrictions or borrower allowlists on the fork.
        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        (bool restrictedOk, bytes memory restrictedData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("liquidationRestricted(address)", borrower)
        );
        require(restrictedOk && restrictedData.length >= 32, "borrower restriction read unavailable");
        bool restricted = abi.decode(restrictedData, (bool));
        (bool allowedOk, bytes memory allowedData) = LIQUIDATOR.staticcall(
            abi.encodeWithSignature("allowedLiquidatorsByAccount(address,address)", borrower, address(executor))
        );
        require(allowedOk && allowedData.length >= 32, "borrower allowlist read unavailable");
        bool allowed = abi.decode(allowedData, (bool));
        require(!restricted || allowed, "project Executor is not permitted for this borrower");

        // This storage override exists only inside the disposable fork and deliberately
        // does not represent live Venus authorization for any deployed project address.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setProfitRecipient(address(0xBEEF));
        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(usdt, true);
        executor.setTokenAllowed(busd, true);
        executor.setTokenAllowed(wbnb, true);

        address[] memory collateralToDebt = new address[](2);
        collateralToDebt[0] = busd;
        collateralToDebt[1] = usdt;
        uint256[] memory collateralQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(
            241077179057707468,
            collateralToDebt
        );
        require(collateralQuote.length == 2 && collateralQuote[1] > 0, "BUSD/USDT quote unavailable");
        uint256 amountOutMin = collateralQuote[1] * 9_900 / 10_000;

        address[] memory bnbToDebt = new address[](2);
        bnbToDebt[0] = wbnb;
        bnbToDebt[1] = usdt;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToDebt);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "BNB/USDT gas valuation quote unavailable");

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(vUsdt),
            flashLoanMarket: IVTokenCoreExecutor(vUsdt),
            collateralMarket: IVTokenCoreExecutor(vBusd),
            repayAmount: repayAmount,
            router: PANCAKE_V2_ROUTER,
            path: collateralToDebt,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        vm.txGasPrice(gasPriceWei);
        uint256 gasBefore = gasleft();
        executor.flashLiquidate(params);
        uint256 gasUsedUpperBound = gasBefore - gasleft() + 21_000;
        uint256 realizedProfit = IERC20Fork(usdt).balanceOf(address(0xBEEF));
        require(IERC20Fork(usdt).balanceOf(address(executor)) == 0, "Executor retained USDT");
        require(realizedProfit > 0, "candidate produced no realized USDT profit");

        uint256 gasCostRaw = _ceilDiv(gasUsedUpperBound * gasPriceWei * bnbQuote[1], WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * 12_000, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        emit ForkSimulationResult(
            block.number,
            gasUsedUpperBound,
            gasPriceWei,
            bnbQuote[1],
            realizedProfit,
            gasCostRaw,
            gasReserveRaw,
            netProfitRaw,
            realizedProfit * WAD / (gasUsedUpperBound * bnbQuote[1])
        );
        require(netProfitRaw > 0, "candidate fails net-profit gate after 20% gas reserve");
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

    function _ceilDiv(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        require(denominator != 0, "division by zero");
        return numerator == 0 ? 0 : (numerator - 1) / denominator + 1;
    }
}
