// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor, IVTokenCoreExecutor } from "../contracts/VenusCoreFlashExecutor.sol";

interface VmGenericFork {
    function envString(string calldata key) external returns (string memory);
    function envAddress(string calldata key) external returns (address);
    function envAddress(string calldata key, string calldata delimiter) external returns (address[] memory);
    function envUint(string calldata key) external returns (uint256);
    function createSelectFork(string calldata url, uint256 blockNumber) external returns (uint256);
    function store(address target, bytes32 slot, bytes32 value) external;
    function load(address target, bytes32 slot) external view returns (bytes32);
    function txGasPrice(uint256 newGasPrice) external;
}

interface IERC20GenericFork {
    function balanceOf(address account) external view returns (uint256);
}

interface IComptrollerGenericFork {
    function markets(address market) external view returns (bool, uint256, bool);
    function liquidateBorrowAllowed(address borrowed, address collateral, address liquidator, address borrower, uint256 repayAmount)
        external view returns (uint256);
    function liquidateCalculateSeizeTokens(address borrower, address borrowed, address collateral, uint256 repayAmount)
        external view returns (uint256, uint256);
}

interface ILiquidatorGenericFork {
    function liquidationRestricted(address borrower) external view returns (bool);
    function allowedLiquidatorsByAccount(address borrower, address liquidator) external view returns (bool);
}

interface IV2RouterGenericFork {
    function getAmountsOut(uint256 amountIn, address[] calldata path) external view returns (uint256[] memory);
}

contract VenusCoreFlashExecutorGenericForkTest {
    VmGenericFork private constant vm = VmGenericFork(address(uint160(uint256(keccak256("hevm cheat code")))));

    address private constant UNITROLLER = 0xfD36E2c2a6789Db23113685031d7F16329158384;
    address private constant LIQUIDATOR = 0x0870793286aaDA55D39CE7f82fb2766e8004cF43;
    address private constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address private constant PROFIT_RECIPIENT = address(0xBEEF);
    uint256 private constant FLASH_AUTH_MAPPING_SLOT = 56;
    uint256 private constant WAD = 1e18;
    uint256 private constant GAS_RESERVE_BPS = 12_000;

    event GenericForkPreflight(
        uint256 indexed blockNumber,
        address indexed borrower,
        address indexed debtMarket,
        address collateralMarket,
        uint256 repayAmount,
        uint256 seizeTokens,
        uint256 borrowerCollateral,
        uint256 protocolPolicyError,
        bool borrowerRestricted,
        bool executorAllowlisted
    );

    event GenericForkMeasurement(
        uint256 indexed blockNumber,
        uint256 gasUsedUpperBound,
        uint256 gasPriceWei,
        uint256 realizedProfitRaw,
        uint256 gasCostRaw,
        uint256 gasReserveRaw,
        uint256 netProfitRaw,
        uint256 breakEvenGasPriceWei
    );

    /// @notice Executes one manifest-selected candidate against a disposable, block-pinned BNB fork.
    /// @dev Every candidate field is supplied by the workflow from the same-run read-only manifest.
    ///      The local fork authorization write is never broadcast to BNB Chain.
    function testGenericCandidateOnPinnedFork() public {
        uint256 pinnedBlock = vm.envUint("VENUS_CANDIDATE_BLOCK");
        address borrower = vm.envAddress("VENUS_CANDIDATE_BORROWER");
        IVTokenCoreExecutor debtMarket = IVTokenCoreExecutor(vm.envAddress("VENUS_CANDIDATE_DEBT_MARKET"));
        IVTokenCoreExecutor collateralMarket = IVTokenCoreExecutor(vm.envAddress("VENUS_CANDIDATE_COLLATERAL_MARKET"));
        address router = vm.envAddress("VENUS_CANDIDATE_ROUTER");
        uint256 repayAmount = vm.envUint("VENUS_CANDIDATE_REPAY_AMOUNT");
        uint256 amountOutMin = vm.envUint("VENUS_CANDIDATE_MIN_OUTPUT");
        uint256 gasPriceWei = vm.envUint("VENUS_FORK_GAS_PRICE_WEI");
        address[] memory path = vm.envAddress("VENUS_CANDIDATE_PATH", ",");

        require(pinnedBlock > 0 && borrower != address(0), "invalid candidate identity");
        require(address(debtMarket) != address(0) && address(collateralMarket) != address(0), "invalid markets");
        require(router.code.length > 0 && repayAmount > 0 && amountOutMin > 0, "invalid route or amount");
        require(path.length >= 2 && path.length <= 5, "invalid path length");

        vm.createSelectFork(vm.envString("BSC_ARCHIVE_RPC_URL"), pinnedBlock);
        require(block.chainid == 56 && block.number == pinnedBlock, "fork block mismatch");

        IComptrollerGenericFork comptroller = IComptrollerGenericFork(UNITROLLER);
        ILiquidatorGenericFork liquidator = ILiquidatorGenericFork(LIQUIDATOR);
        address debtToken = debtMarket.underlying();
        address collateralToken = collateralMarket.underlying();
        require(debtToken != address(0) && collateralToken != address(0) && debtToken != collateralToken, "unsupported underlying");
        require(address(debtMarket.comptroller()) == UNITROLLER, "debt market comptroller mismatch");
        require(address(collateralMarket.comptroller()) == UNITROLLER, "collateral market comptroller mismatch");
        (bool debtListed,,) = comptroller.markets(address(debtMarket));
        (bool collateralListed,,) = comptroller.markets(address(collateralMarket));
        require(debtListed && collateralListed, "market not listed");
        require(path[0] == collateralToken && path[path.length - 1] == debtToken, "route endpoint mismatch");
        for (uint256 i; i < path.length; ++i) {
            require(path[i] != address(0) && path[i].code.length > 0, "route token has no code");
            for (uint256 j; j < i; ++j) require(path[i] != path[j], "duplicate route token");
        }

        uint256 policyError = comptroller.liquidateBorrowAllowed(
            address(debtMarket), address(collateralMarket), LIQUIDATOR, borrower, repayAmount
        );
        require(policyError == 0, "Venus liquidateBorrowAllowed rejected candidate");
        (uint256 seizeError, uint256 seizeTokens) = comptroller.liquidateCalculateSeizeTokens(
            borrower, address(debtMarket), address(collateralMarket), repayAmount
        );
        require(seizeError == 0 && seizeTokens > 0, "Venus seize calculation failed");
        uint256 borrowerCollateral = collateralMarket.balanceOf(borrower);
        require(seizeTokens <= borrowerCollateral, "seize exceeds borrower collateral");

        bool restricted = liquidator.liquidationRestricted(borrower);
        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);
        bool executorAllowlisted = liquidator.allowedLiquidatorsByAccount(borrower, address(executor));
        emit GenericForkPreflight(
            block.number, borrower, address(debtMarket), address(collateralMarket),
            repayAmount, seizeTokens, borrowerCollateral, policyError, restricted, executorAllowlisted
        );
        require(!restricted || executorAllowlisted, "project executor is not allowlisted for restricted borrower");

        IVTokenCoreExecutor flashMarket = debtMarket;
        require(flashMarket.isFlashLoanEnabled(), "Venus flash loan disabled");
        require(IERC20GenericFork(debtToken).balanceOf(address(flashMarket)) >= repayAmount, "flash cash below repay");

        uint256 pauseWord = uint256(vm.load(UNITROLLER, bytes32(uint256(57))));
        require((pauseWord & 0xff) == 0, "Venus flash loans paused");

        executor.setProfitRecipient(PROFIT_RECIPIENT);
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));
        executor.setRouter(router, true);
        executor.setTokenAllowed(debtToken, true);
        executor.setTokenAllowed(collateralToken, true);
        for (uint256 i; i < path.length; ++i) executor.setTokenAllowed(path[i], true);

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: debtMarket,
            flashLoanMarket: flashMarket,
            collateralMarket: collateralMarket,
            repayAmount: repayAmount,
            router: router,
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 1,
            deadline: block.timestamp + 60
        });

        address[] memory gasQuotePath = new address[](2);
        gasQuotePath[0] = WBNB;
        gasQuotePath[1] = debtToken;
        uint256 debtTokenPerBnb = debtToken == WBNB
            ? WAD
            : IV2RouterGenericFork(router).getAmountsOut(WAD, gasQuotePath)[1];
        require(debtTokenPerBnb > 0, "gas conversion quote unavailable");

        uint256 recipientBefore = IERC20GenericFork(debtToken).balanceOf(PROFIT_RECIPIENT);
        bytes memory callData = abi.encodeWithSelector(VenusCoreFlashExecutor.flashLiquidate.selector, params);
        vm.txGasPrice(gasPriceWei);
        uint256 gasBefore = gasleft();
        (bool ok, bytes memory returnData) = address(executor).call(callData);
        if (!ok) {
            assembly { revert(add(returnData, 32), mload(returnData)) }
        }
        uint256 gasUsedUpperBound = gasBefore - gasleft() + _intrinsicGas(callData) + 21_000;
        uint256 realizedProfit = IERC20GenericFork(debtToken).balanceOf(PROFIT_RECIPIENT) - recipientBefore;
        require(realizedProfit > 0, "no realized debt-token profit");

        uint256 gasCostRaw = _ceilDiv(gasUsedUpperBound * gasPriceWei * debtTokenPerBnb, WAD);
        uint256 gasReserveRaw = _ceilDiv(gasCostRaw * GAS_RESERVE_BPS, 10_000);
        uint256 netProfitRaw = realizedProfit > gasReserveRaw ? realizedProfit - gasReserveRaw : 0;
        uint256 breakEvenGasPriceWei = realizedProfit * WAD / (gasUsedUpperBound * debtTokenPerBnb);
        emit GenericForkMeasurement(
            block.number, gasUsedUpperBound, gasPriceWei, realizedProfit,
            gasCostRaw, gasReserveRaw, netProfitRaw, breakEvenGasPriceWei
        );
        require(netProfitRaw > 0, "candidate failed conservative net-profit gate");
    }

    function _intrinsicGas(bytes memory data) private pure returns (uint256 gasAmount) {
        gasAmount = 0;
        for (uint256 i; i < data.length; ++i) gasAmount += data[i] == 0 ? 4 : 16;
    }

    function _ceilDiv(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        return numerator == 0 ? 0 : (numerator - 1) / denominator + 1;
    }
}
