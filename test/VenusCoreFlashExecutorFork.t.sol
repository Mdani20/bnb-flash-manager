// SPDX-License-Identifier: MIT
// Fork-only regression run; no transaction is submitted to BNB mainnet.
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor, IVTokenCoreExecutor } from "../contracts/VenusCoreFlashExecutor.sol";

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
    address private constant BORROWER = 0xD15a9A3A1B833552d57B5E11e963bdf1eCAbE084;

    address private constant VUSDT = 0xfD5840Cd36d94D7229439859C0112a4185BC0255;
    address private constant VCOLLATERAL = 0x972207A639CC1B374B893cc33Fa251b55CEB7c07;
    address private constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address private constant COLLATERAL = 0x250632378E573c6Be1AC2f97Fcdf00515d0Aa91B;
    address private constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address private constant PANCAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;

    uint256 private constant PINNED_BLOCK = 139717023;
    uint256 private constant REPAY_AMOUNT = 205286587948994209;
    uint256 private constant MIN_OUTPUT = 249559808546598499;
    uint256 private constant MIN_PROFIT = 44273220597604290;
    uint256 private constant FLASH_AUTH_MAPPING_SLOT = 56;
    uint256 private constant FLASH_PAUSED_SLOT = 57;
    uint256 private constant GAS_PRICE_SCENARIO_WEI = 100000000; // 0.1 gwei
    uint256 private constant WAD = 1e18;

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

        VenusCoreFlashExecutor executor = new VenusCoreFlashExecutor(UNITROLLER, LIQUIDATOR);

        // Simulate only the governance authorization bit on this disposable local fork.
        // This does not write to BNB mainnet and is not evidence that a real deployment is allowlisted.
        bytes32 authorizationSlot = keccak256(abi.encode(address(executor), FLASH_AUTH_MAPPING_SLOT));
        vm.store(UNITROLLER, authorizationSlot, bytes32(uint256(1)));

        executor.setRouter(PANCAKE_V2_ROUTER, true);
        executor.setTokenAllowed(USDT, true);
        executor.setTokenAllowed(COLLATERAL, true);
        executor.setTokenAllowed(WBNB, true);

        require(IVTokenCoreExecutor(VUSDT).isFlashLoanEnabled(), "vUSDT flash loan disabled");
        require(IERC20Fork(USDT).balanceOf(VUSDT) >= REPAY_AMOUNT, "vUSDT cash below repay");

        address[] memory bnbToUsdt = new address[](2);
        bnbToUsdt[0] = WBNB;
        bnbToUsdt[1] = USDT;
        uint256[] memory bnbQuote = IV2QuoteFork(PANCAKE_V2_ROUTER).getAmountsOut(WAD, bnbToUsdt);
        require(bnbQuote.length == 2 && bnbQuote[1] > 0, "same-block BNB/USDT quote unavailable");

        address[] memory path = new address[](3);
        path[0] = COLLATERAL;
        path[1] = WBNB;
        path[2] = USDT;

        VenusCoreFlashExecutor.LiquidationParams memory params = VenusCoreFlashExecutor.LiquidationParams({
            borrower: BORROWER,
            debtMarket: IVTokenCoreExecutor(VUSDT),
            flashLoanMarket: IVTokenCoreExecutor(VUSDT),
            collateralMarket: IVTokenCoreExecutor(VCOLLATERAL),
            repayAmount: REPAY_AMOUNT,
            router: PANCAKE_V2_ROUTER,
            path: path,
            amountOutMin: MIN_OUTPUT,
            minProfit: MIN_PROFIT,
            deadline: block.timestamp + 60
        });

        vm.txGasPrice(GAS_PRICE_SCENARIO_WEI);
        uint256 gasBefore = gasleft();
        executor.flashLiquidate(params);
        uint256 gasUsedUpperBound = gasBefore - gasleft() + 21_000;

        uint256 realizedProfit = IERC20Fork(USDT).balanceOf(address(executor));
        require(realizedProfit >= MIN_PROFIT, "executor did not preserve required debt-token profit");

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
    }

    function _ceilDiv(uint256 numerator, uint256 denominator) private pure returns (uint256) {
        require(denominator != 0, "division by zero");
        return numerator == 0 ? 0 : (numerator - 1) / denominator + 1;
    }
}
