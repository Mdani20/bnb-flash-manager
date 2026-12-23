// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor, IVTokenCoreExecutor, IComptrollerCoreExecutor } from "../contracts/VenusCoreFlashExecutor.sol";

interface VmCurrentFork {
    function envString(string calldata key) external returns (string memory);
    function createSelectFork(string calldata url, uint256 blockNumber) external returns (uint256);
    function store(address target, bytes32 slot, bytes32 value) external;
    function load(address target, bytes32 slot) external view returns (bytes32);
    function txGasPrice(uint256 newGasPrice) external;
}

interface IERC20CurrentFork {
    function balanceOf(address account) external view returns (uint256);
}

interface IVTokenExchangeCurrentFork {
    function exchangeRateCurrent() external returns (uint256);
}

interface IComptrollerCurrentFork {
    function getAccountLiquidity(address borrower) external view returns (uint256, uint256, uint256);
    function liquidateCalculateSeizeTokens(
        address borrower,
        address vTokenBorrowed,
        address vTokenCollateral,
        uint256 repayAmount
    ) external view returns (uint256, uint256);
}

interface ILiquidatorCurrentFork {
    function comptroller() external view returns (address);
    function liquidationRestricted(address borrower) external view returns (bool);
    function allowedLiquidatorsByAccount(address borrower, address liquidator) external view returns (bool);
    function treasuryPercentMantissa() external view returns (uint256);
}

interface IV2QuoteCurrentFork {
    function getAmountsOut(uint256 amountIn, address[] calldata path)
        external view returns (uint256[] memory amounts);
}

contract VenusCurrentShortfallForkTest {
    VmCurrentFork private constant vm =
        VmCurrentFork(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant UNITROLLER = 0xfD36E2c2a6789Db23113685031d7F16329158384;
    address private constant LIQUIDATOR = 0x0870793286aaDA55D39CE7f82fb2766e8004cF43;
    address private constant BORROWER = 0x5d1124fb77c539ec92e3ef853053bbce1e98271b;

    address private constant VTUSDOLD = 0x08ceb3f4a7ed3500ca0982bcd0fc7816688084c3;
    address private constant TUSDOLD = 0x14016e85a25aeb13065688cafb43044c2ef86784;

    address private constant VXVS = 0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d;
    address private constant XVS = 0xcf6bb5389c92bdda8a3747ddb454cb7a64626c63;
    address private constant VCAKE = 0x86ac3974e2bd0d60825230fa6f355ff11409df5c;
    address private constant CAKE = 0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82;
    address private constant VUSDC = 0xeca88125a5adbe82614ffc12d0db554e2e2867c8;
    address private constant USDC = 0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d;

    address private constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address private constant USDT = 0x55d398326f99059ff775485246999027b3197955;
    address private constant BUSD = 0xe9e7cea3dedca5984780bafc599bd69add087d56;
    address private constant DAI = 0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3;
    address private constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;

    uint256 private constant PINNED_BLOCK = 140926380;
    uint256 private constant FLASH_AUTH_MAPPING_SLOT = 56;
    uint256 private constant FLASH_PAUSED_SLOT = 57;
    uint256 private constant PROTOCOL_STORAGE_SLOT = 24;
    uint256 private constant CLOSE_FACTOR_STORAGE_SLOT = 5;
    uint256 private constant WAD = 1e18;
    uint256 private constant COLLATERAL_HEADROOM_BPS = 9_500;
    uint256 private constant SLIPPAGE_BPS = 100;
    uint256 private constant GAS_RESERVE_BPS = 12_000;
    uint256 private constant GAS_PRICE_01_GWEI = 100_000_000;
    uint256 private constant GAS_PRICE_1_GWEI = 1_000_000_000;

    event CandidateSkipped(address indexed collateralMarket, string reason);
    event CandidateRejected(address indexed collateralMarket, bytes reason);
    event CandidateSizing(
        address indexed collateralMarket,
        uint256 borrowerDebtRaw,
        uint256 borrowerCollateralVTokens,
        uint256 closeFactorMaxRepay,
        uint256 collateralBackedRepay,
        uint256 executionRepay,
        uint256 grossSeizeVTokens,
        uint256 liquidatorSeizeVTokens,
        uint256 collateralUnderlyingRaw,
        uint256 quotedOutputRaw,
        address[] swapPath
    );
    event CandidateSimulationResult(
        address indexed collateralMarket,
        uint256 blockNumber,
        uint256 repayRaw,
        uint256 profitBeforeGasRaw,
        uint256 gasUsedUpperBound,
        uint256 gasCostAt01GweiRaw,
        uint256 netAt01GweiRaw,
        uint256 gasCostAt1GweiRaw,
        uint256 netAt1GweiRaw,
        uint256 breakEvenGasPriceWei
    );

    function testCurrentShortfallTUSDOLDAgainstXVS() public {
        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), PINNED_BLOCK);
        require(block.chainid == 56 && block.number == PINNED_BLOCK, "wrong BNB fork");
        _simulatePair(VXVS, XVS);
    }

    function testCurrentShortfallTUSDOLDAgainstCAKE() public {
        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), PINNED_BLOCK);
        require(block.chainid == 56 && block.number == PINNED_BLOCK, "wrong BNB fork");
        _simulatePair(VCAKE, CAKE);
    }

    function testCurrentShortfallTUSDOLDAgainstUSDC() public {
        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), PINNED_BLOCK);
        require(block.chainid == 56 && block.number == PINNED_BLOCK, "wrong BNB fork");
        _simulatePair(VUSDC, USDC);
    }

    function _simulatePair(address collateralMarket, address collateralToken) private {
        uint256 flashPause = uint256(vm.load(UNITROLLER, bytes32(FLASH_PAUSED_SLOT))) & 0xff;
        if (flashPause != 0) {
            emit CandidateSkipped(collateralMarket, "Venus flash loans are paused at the pinned block");
            return;
        }
        uint256 protocolPauseWord = uint256(vm.load(UNITROLLER, bytes32(PROTOCOL_STORAGE_SLOT)));
        if (((protocolPauseWord >> 16) & 0xff) != 0) {
            emit CandidateSkipped(collateralMarket, "Venus Core protocol is paused at the pinned block");
            return;
        }

        (uint256 liquidityError, , uint256 shortfall) =
            IComptrollerCurrentFork(UNITROLLER).getAccountLiquidity(BORROWER);
        if (liquidityError != 0 || shortfall == 0) {
            emit CandidateSkipped(collateralMarket, "Borrower is not Shortfall at the pinned block");
            return;
        }

        IVTokenCoreExecutor debtMarket = IVTokenCoreExecutor(VTUSDOLD);
        IVTokenCoreExecutor collateral = IVTokenCoreExecutor(collateralMarket);
        if (debtMarket.underlying() != TUSDOLD || collateral.underlying() != collateralToken) {
            emit CandidateSkipped(collateralMarket, "vToken underlying identity mismatch");
            return;
        }
        if (!debtMarket.isFlashLoanEnabled()) {
            emit CandidateSkipped(collateralMarket, "TUSDOLD vToken flash loan is disabled");
            return;
        }

        (bool debtListed, , ) = IComptrollerCoreExecutor(UNITROLLER).markets(VTUSDOLD);
        (bool collateralListed, , ) = IComptrollerCoreExecutor(UNITROLLER).markets(collateralMarket);
        if (!debtListed || !collateralListed) {
            emit CandidateSkipped(collateralMarket, "Debt or collateral market is not listed");
            return;
        }

        if (_isActionPaused(VTUSDOLD, 5) || _isActionPaused(collateralMarket, 4) ||
            _isActionPaused(collateralMarket, 1)) {
            emit CandidateSkipped(collateralMarket, "Liquidation, seize, or redeem action is paused");
            return;
        }

        uint256 borrowerDebt = debtMarket.borrowBalanceCurrent(BORROWER);
        uint256 borrowerCollateral = IERC20CurrentFork(collateralMarket).balanceOf(BORROWER);
        if (borrowerDebt == 0 || borrowerCollateral == 0) {
            emit CandidateSkipped(collateralMarket, "No positive accrued debt or collateral balance");
            return;
        }

        uint256 closeFactor = uint256(vm.load(UNITROLLER, bytes32(CLOSE_FACTOR_STORAGE_SLOT)));
        bool forcedMarket = uint256(vm.load(
            UNITROLLER, keccak256(abi.encode(collateralMarket, uint256(45)))
        )) & 0xff != 0;
        bytes32 userBase = keccak256(abi.encode(BORROWER, uint256(50)));
        bool forcedForUser = uint256(vm.load(
            UNITROLLER, keccak256(abi.encode(collateralMarket, userBase))
        )) & 0xff != 0;
        bool forcedLiquidation = forcedMarket || forcedForUser;
        uint256 maxRepay = forcedLiquidation ? borrowerDebt : borrowerDebt * closeFactor / WAD;
        if (maxRepay == 0) {
            emit CandidateSkipped(collateralMarket, "Close-factor repay amount rounds to zero");
            return;
        }

        uint256 incentive;
        try IComptrollerEffectiveIncentive(UNITROLLER).getEffectiveLiquidationIncentive(
            BORROWER, collateralMarket
        ) returns (uint256 value) {
            incentive = value;
        } catch {
            emit CandidateSkipped(collateralMarket, "Borrower-specific effective liquidation incentive is unavailable");
            return;
        }
        if (incentive < WAD) {
            emit CandidateSkipped(collateralMarket, "Effective liquidation incentive is invalid");
            return;
        }
        uint256 treasuryPercent = ILiquidatorCurrentFork(LIQUIDATOR).treasuryPercentMantissa();
        if (treasuryPercent > WAD) {
            emit CandidateSkipped(collateralMarket, "Liquidator treasury share is invalid");
            return;
        }

        uint256 low = 1;
        uint256 high = maxRepay;
        uint256 collateralBackedRepay;
        uint256 maxGrossSeize;
        for (uint256 i; i < 128 && low <= high; ++i) {
            uint256 mid = low + (high - low + 1) / 2;
            (uint256 quoteError, uint256 seizeTokens) =
                IComptrollerCurrentFork(UNITROLLER).liquidateCalculateSeizeTokens(
                    BORROWER, VTUSDOLD, collateralMarket, mid
                );
            if (quoteError == 0 && seizeTokens <= borrowerCollateral) {
                collateralBackedRepay = mid;
                maxGrossSeize = seizeTokens;
                low = mid + 1;
            } else {
                high = mid - 1;
            }
        }
        if (collateralBackedRepay == 0) {
            emit CandidateSkipped(collateralMarket, "No positive collateral-backed repay amount");
            return;
        }

        uint256 executionRepay = collateralBackedRepay * COLLATERAL_HEADROOM_BPS / 10_000;
        if (executionRepay == 0) {
            emit CandidateSkipped(collateralMarket, "Collateral headroom reduced repay to zero");
            return;
        }
        (uint256 seizeError, uint256 grossSeize) =
            IComptrollerCurrentFork(UNITROLLER).liquidateCalculateSeizeTokens(
                BORROWER, VTUSDOLD, collateralMarket, executionRepay
            );
        if (seizeError != 0 || grossSeize > borrowerCollateral) {
            emit CandidateSkipped(collateralMarket, "Final collateral-backed seize quote failed");
            return;
        }

        uint256 bonusAmount = grossSeize * (incentive - WAD) / incentive;
        uint256 protocolSeize = bonusAmount * treasuryPercent / WAD;
        uint256 liquidatorSeize = grossSeize - protocolSeize;
        uint256 exchangeRate = IVTokenExchangeCurrentFork(collateralMarket).exchangeRateCurrent();
        uint256 collateralUnderlying = liquidatorSeize * exchangeRate / WAD;
        if (collateralUnderlying == 0) {
            emit CandidateSkipped(collateralMarket, "Liquidator collateral underlying rounds to zero");
            return;
        }

        (address[] memory swapPath, uint256 quotedOutput) =
            _bestPath(collateralToken, TUSDOLD, collateralUnderlying);
        if (quotedOutput == 0 || swapPath.length < 2) {
            emit CandidateSkipped(collateralMarket, "No Pancake V2 route to repay TUSDOLD");
            return;
        }
        (address[] memory gasPath, uint256 bnbToDebtQuote) = _bestPath(WBNB, TUSDOLD, WAD);
        if (bnbToDebtQuote == 0 || gasPath.length < 2) {
            emit CandidateSkipped(collateralMarket, "No Pancake V2 BNB-to-TUSDOLD gas conversion route");
            return;
        }

        uint256 debtCash = IERC20CurrentFork(TUSDOLD).balanceOf(VTUSDOLD);
        if (debtCash < executionRepay) {
            emit CandidateSkipped(collateralMarket, "TUSDOLD flash-loan cash is below execution repay");
            return;
        }

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        if (
            ILiquidatorCurrentFork(LIQUIDATOR).liquidationRestricted(BORROWER) &&
            !ILiquidatorCurrentFork(LIQUIDATOR).allowedLiquidatorsByAccount(BORROWER, address(executor))
        ) {
            emit CandidateSkipped(collateralMarket, "Borrower is restricted and local fork executor is not allowlisted");
            return;
        }

        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));

        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(TUSDOLD, true);
        executor.setTokenAllowed(collateralToken, true);
        executor.setTokenAllowed(WBNB, true);
        executor.setTokenAllowed(USDT, true);
        executor.setTokenAllowed(USDC, true);
        executor.setTokenAllowed(BUSD, true);
        executor.setTokenAllowed(DAI, true);
        executor.setTokenAllowed(XVS, true);
        executor.setTokenAllowed(CAKE, true);

        address[] memory path = swapPath;
        uint256 amountOutMin = quotedOutput * (10_000 - SLIPPAGE_BPS) / 10_000;
        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: BORROWER,
            debtMarket: debtMarket,
            flashLoanMarket: debtMarket,
            collateralMarket: collateral,
            repayAmount: executionRepay,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        emit CandidateSizing(
            collateralMarket, borrowerDebt, borrowerCollateral, maxRepay,
            collateralBackedRepay, executionRepay, grossSeize,
            liquidatorSeize, collateralUnderlying, quotedOutput, path
        );

        vm.txGasPrice(GAS_PRICE_01_GWEI);
        uint256 gasBefore = gasleft();
        try executor.flashLiquidate(params) {
            uint256 gasUsed = gasBefore - gasleft() + 21_000;
            uint256 realizedProfit = IERC20CurrentFork(TUSDOLD).balanceOf(address(executor));
            uint256 gasCost01 = _ceilDiv(gasUsed * GAS_PRICE_01_GWEI * bnbToDebtQuote, WAD);
            uint256 gasCost1 = _ceilDiv(gasUsed * GAS_PRICE_1_GWEI * bnbToDebtQuote, WAD);
            uint256 reserve01 = _ceilDiv(gasCost01 * GAS_RESERVE_BPS, 10_000);
            uint256 reserve1 = _ceilDiv(gasCost1 * GAS_RESERVE_BPS, 10_000);
            uint256 net01 = realizedProfit > reserve01 ? realizedProfit - reserve01 : 0;
            uint256 net1 = realizedProfit > reserve1 ? realizedProfit - reserve1 : 0;
            uint256 breakEvenGasPrice = gasUsed == 0 || bnbToDebtQuote == 0
                ? 0
                : realizedProfit * WAD / (gasUsed * bnbToDebtQuote);
            emit CandidateSimulationResult(
                collateralMarket, block.number, executionRepay, realizedProfit,
                gasUsed, gasCost01, net01, gasCost1, net1, breakEvenGasPrice
            );
        } catch (bytes memory reason) {
            emit CandidateRejected(collateralMarket, reason);
        }
    }

    function _isActionPaused(address market, uint8 action) private view returns (bool) {
        (bool ok, bytes memory data) = UNITROLLER.staticcall(
            abi.encodeWithSignature("actionPaused(address,uint8)", market, action)
        );
        if (!ok || data.length < 32) return true;
        return abi.decode(data, (bool));
    }

    function _bestPath(address tokenIn, address tokenOut, uint256 amountIn)
        private view returns (address[] memory best, uint256 bestOut)
    {
        address[6] memory mids = [WBNB, USDT, USDC, BUSD, DAI, address(0)];
        address[] memory direct = new address[](2);
        direct[0] = tokenIn;
        direct[1] = tokenOut;
        bestOut = _quote(direct, amountIn);
        if (bestOut > 0) best = direct;

        for (uint256 i; i < 5; ++i) {
            if (mids[i] == tokenIn || mids[i] == tokenOut) continue;
            address[] memory path = new address[](3);
            path[0] = tokenIn;
            path[1] = mids[i];
            path[2] = tokenOut;
            uint256 out = _quote(path, amountIn);
            if (out > bestOut) {
                bestOut = out;
                best = path;
            }
        }
    }

    function _quote(address[] memory path, uint256 amountIn) private view returns (uint256) {
        try IV2QuoteCurrentFork(PANCAKE_V2_ROUTER).getAmountsOut(amountIn, path)
            returns (uint256[] memory amounts)
        {
            if (amounts.length == path.length) return amounts[amounts.length - 1];
        } catch {}
        return 0;
    }

    function _ceilDiv(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        require(denominator != 0, "division by zero");
        return numerator == 0 ? 0 : (numerator - 1) / denominator + 1;
    }
}

interface IComptrollerEffectiveIncentive {
    function getEffectiveLiquidationIncentive(address borrower, address vTokenCollateral)
        external view returns (uint256);
}
