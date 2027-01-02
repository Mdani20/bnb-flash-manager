// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor, IVTokenCoreExecutor } from "../contracts/VenusCoreFlashExecutor.sol";

interface VmGasScript {
    function startBroadcast() external;
    function stopBroadcast() external;
    function envOr(string calldata name, bool defaultValue) external view returns (bool);
    function envOr(string calldata name, uint256 defaultValue) external view returns (uint256);
}

interface IERC20GasScript {
    function balanceOf(address account) external view returns (uint256);
}

interface IV2QuoteGasScript {
    function getAmountsOut(uint256 amountIn, address[] calldata path)
        external view returns (uint256[] memory amounts);
}

/// @notice Local-Anvil-only setup for an exact top-level eth_estimateGas probe.
/// @dev Never use this script with a public RPC. The workflow hard-pins the endpoint to localhost.
contract VenusForkGasEstimateSetup {
    address private constant UNITROLLER = 0xfD36E2c2a6789Db23113685031d7F16329158384;
    address private constant LIQUIDATOR = 0x0870793286aaDA55D39CE7f82fb2766e8004cF43;
    address private constant BORROWER = 0xF37A8fad82771Ee2C27b698163646cB99E228cA9;
    address private constant VUSDT = 0xfD5840Cd36d94D7229439859C0112a4185BC0255;
    address private constant VBUSD = 0x95c78222B3D6e262426483D42CfA53685A67Ab9D;
    address private constant VXVS = 0x151B1e2635A717bcDc836ECd6FbB62B674FE3E1D;
    address private constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address private constant BUSD = 0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56;
    address private constant XVS = 0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63;
    address private constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address private constant ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address private constant OPERATOR = 0x000000000000000000000000000000000000b0b0;
    address private constant PROFIT_RECIPIENT = address(uint160(0xBEEF));
    uint256 private constant WAD = 1e18;
    uint256 private constant FLASH_AUTH_MAPPING_SLOT = 56;

    address public executorAddress;
    address public operator = OPERATOR;
    address public recipient = PROFIT_RECIPIENT;
    address public debtToken = USDT;
    bytes public transactionCalldata;
    bytes32 public authorizationSlot;
    uint256 public preparedAtBlock;
    uint256 public repayAmount;
    uint256 public amountOutMin;
    uint256 public quotedCollateralOutput;
    uint256 public grossProfitRaw;
    bool public grossProfitable;
    uint256 public bnbToUsdtQuote;
    uint256 public profitBaseline;

    constructor(bool useXvs, bool directXvsRoute, uint256 repayAmountOverride, uint256 expectedMinOutput, uint256 expectedSeizedUnderlying) {
        require(block.chainid == 56, "setup must run on BNB fork");
        preparedAtBlock = block.number;
        address collateralMarket = useXvs ? VXVS : VBUSD;
        address collateralToken = useXvs ? XVS : BUSD;

        _accrue(VUSDT, "vUSDT accrual failed");
        _accrue(collateralMarket, "collateral market accrual failed");

        uint256 debt = IVTokenCoreExecutor(VUSDT).borrowBalanceCurrent(BORROWER);
        require(debt > 0, "candidate debt is zero");
        (bool closeOk, bytes memory closeData) =
            UNITROLLER.staticcall(abi.encodeWithSignature("closeFactorMantissa()"));
        require(closeOk && closeData.length >= 32, "close factor unavailable");
        uint256 closeFactor = abi.decode(closeData, (uint256));
        repayAmount = repayAmountOverride > 0 ? repayAmountOverride : debt * closeFactor / WAD;
        require(repayAmount > 0 && repayAmount < debt, "invalid close-factor repayment");
        require(repayAmount <= debt * closeFactor / WAD, "repay exceeds close factor");

        (bool policyOk, bytes memory policyData) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateBorrowAllowed(address,address,address,address,uint256)",
                VUSDT, collateralMarket, LIQUIDATOR, BORROWER, repayAmount
            )
        );
        require(policyOk && policyData.length >= 32, "liquidation policy unavailable");
        require(abi.decode(policyData, (uint256)) == 0, "Venus rejected repay");

        (bool restrictedOk, bytes memory restrictedData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("liquidationRestricted(address)", BORROWER));
        require(restrictedOk && restrictedData.length >= 32, "borrower restriction unavailable");
        require(!abi.decode(restrictedData, (bool)), "borrower requires allowlisting");

        _requireNotPaused(VUSDT, 5);
        _requireNotPaused(collateralMarket, 4);
        _requireNotPaused(collateralMarket, 1);
        require(IVTokenCoreExecutor(VUSDT).isFlashLoanEnabled(), "vUSDT flash loan disabled");
        require(IERC20GasScript(USDT).balanceOf(VUSDT) >= repayAmount, "flash cash insufficient");

        (uint256 seizeError, uint256 seizeTokens) = _quoteSeize(repayAmount, collateralMarket);
        require(seizeError == 0 && seizeTokens > 0, "seize quote failed");
        require(seizeTokens <= IERC20GasScript(collateralMarket).balanceOf(BORROWER), "seize exceeds collateral");

        (bool incentiveOk, bytes memory incentiveData) = UNITROLLER.staticcall(
            abi.encodeWithSignature("getEffectiveLiquidationIncentive(address,address)", BORROWER, collateralMarket)
        );
        require(incentiveOk && incentiveData.length >= 32, "liquidation incentive unavailable");
        uint256 incentive = abi.decode(incentiveData, (uint256));
        require(incentive >= WAD, "liquidation incentive below 1x");
        (bool treasuryOk, bytes memory treasuryData) =
            LIQUIDATOR.staticcall(abi.encodeWithSignature("treasuryPercentMantissa()"));
        require(treasuryOk && treasuryData.length >= 32, "treasury share unavailable");
        uint256 treasuryPercent = abi.decode(treasuryData, (uint256));
        require(treasuryPercent <= WAD, "treasury share exceeds 100%");
        (bool exchangeOk, bytes memory exchangeData) =
            collateralMarket.staticcall(abi.encodeWithSignature("exchangeRateStored()"));
        require(exchangeOk && exchangeData.length >= 32, "exchange rate unavailable");
        uint256 exchangeRate = abi.decode(exchangeData, (uint256));
        uint256 bonusTokens = seizeTokens * (incentive - WAD) / incentive;
        uint256 protocolSeizeTokens = bonusTokens * treasuryPercent / WAD;
        uint256 liquidatorSeizeTokens = seizeTokens - protocolSeizeTokens;
        uint256 collateralUnderlying = liquidatorSeizeTokens * exchangeRate / WAD;
        require(collateralUnderlying > 0, "collateral underlying is zero");
        if (expectedSeizedUnderlying > 0) {
            require(collateralUnderlying == expectedSeizedUnderlying, "fork seized amount differs from live scan");
        }

        bool routeViaWbnb = useXvs && !directXvsRoute;
        address[] memory liquidationPath = routeViaWbnb ? new address[](3) : new address[](2);
        liquidationPath[0] = collateralToken;
        if (routeViaWbnb) {
            liquidationPath[1] = WBNB;
            liquidationPath[2] = USDT;
        } else {
            liquidationPath[1] = USDT;
        }
        uint256[] memory liquidationQuote =
            IV2QuoteGasScript(ROUTER).getAmountsOut(collateralUnderlying, liquidationPath);
        require(liquidationQuote.length == liquidationPath.length, "invalid liquidation quote");
        quotedCollateralOutput = liquidationQuote[liquidationQuote.length - 1];
        grossProfitable = quotedCollateralOutput > repayAmount;
        grossProfitRaw = grossProfitable ? quotedCollateralOutput - repayAmount : repayAmount - quotedCollateralOutput;
        if (expectedMinOutput > 0) {
            require(quotedCollateralOutput >= expectedMinOutput, "fork quote below source minimum");
            amountOutMin = expectedMinOutput;
        } else {
            amountOutMin = quotedCollateralOutput * 9_900 / 10_000;
        }

        address[] memory gasPath = new address[](2);
        gasPath[0] = WBNB;
        gasPath[1] = USDT;
        uint256[] memory gasQuote = IV2QuoteGasScript(ROUTER).getAmountsOut(WAD, gasPath);
        require(gasQuote.length == 2 && gasQuote[1] > 0, "BNB/USDT conversion unavailable");
        bnbToUsdtQuote = gasQuote[1];

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        executorAddress = address(executor);
        executor.setProfitRecipient(PROFIT_RECIPIENT);
        executor.setRouter(ROUTER, true);
        executor.setTokenAllowed(USDT, true);
        executor.setTokenAllowed(collateralToken, true);
        // Only the multi-hop XVS route needs WBNB in the explicit token allowlist.
        if (routeViaWbnb) executor.setTokenAllowed(WBNB, true);
        executor.setOperator(OPERATOR, true);

        authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        address[] memory path = liquidationPath;
        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: BORROWER,
            debtMarket: IVTokenCoreExecutor(VUSDT),
            flashLoanMarket: IVTokenCoreExecutor(VUSDT),
            collateralMarket: IVTokenCoreExecutor(collateralMarket),
            repayAmount: repayAmount,
            router: ROUTER,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 120
        });
        transactionCalldata =
            abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        profitBaseline = IERC20GasScript(USDT).balanceOf(PROFIT_RECIPIENT);
    }

    function profitDelta() external view returns (uint256) {
        uint256 current = IERC20GasScript(USDT).balanceOf(PROFIT_RECIPIENT);
        return current > profitBaseline ? current - profitBaseline : 0;
    }

    function _accrue(address market, string memory reason) private {
        (bool ok, bytes memory data) = market.call(abi.encodeWithSignature("accrueInterest()"));
        require(ok && data.length >= 32 && abi.decode(data, (uint256)) == 0, reason);
    }

    function _requireNotPaused(address market, uint8 action) private view {
        (bool ok, bytes memory data) =
            UNITROLLER.staticcall(abi.encodeWithSignature("actionPaused(address,uint8)", market, action));
        require(ok && data.length >= 32 && !abi.decode(data, (bool)), "Venus action paused");
    }

    function _quoteSeize(uint256 amount, address collateralMarket)
        private view returns (uint256 errorCode, uint256 seizeTokens)
    {
        (bool ok, bytes memory data) = UNITROLLER.staticcall(
            abi.encodeWithSignature(
                "liquidateCalculateSeizeTokens(address,address,address,uint256)",
                BORROWER, VUSDT, collateralMarket, amount
            )
        );
        require(ok && data.length >= 64, "seize calculator unavailable");
        return abi.decode(data, (uint256, uint256));
    }
}

contract PrepareVenusForkGasEstimateScript {
    VmGasScript private constant vm =
        VmGasScript(address(uint160(uint256(keccak256("hevm cheat code")))));

    function run() external {
        vm.startBroadcast();
        bool useXvs = vm.envOr("VENUS_GAS_XVS", false);
        bool directXvsRoute = vm.envOr("VENUS_GAS_DIRECT_XVS", false);
        uint256 repayAmountOverride = vm.envOr("VENUS_GAS_REPAY_AMOUNT", uint256(0));
        uint256 expectedMinOutput = vm.envOr("VENUS_GAS_EXPECTED_MIN_OUTPUT", uint256(0));
        uint256 expectedSeizedUnderlying = vm.envOr("VENUS_GAS_SEIZED_UNDERLYING", uint256(0));
        new VenusForkGasEstimateSetup(useXvs, directXvsRoute, repayAmountOverride, expectedMinOutput, expectedSeizedUnderlying);
        vm.stopBroadcast();
    }
}
