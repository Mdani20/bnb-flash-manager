// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import { VenusCoreFlashExecutor, IVTokenCoreExecutor, IComptrollerCoreExecutor, IFlashLoanReceiverCoreExecutor } from "../contracts/VenusCoreFlashExecutor.sol";

interface IERC20TransferFrom {
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

contract MockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        return true;
    }

    function transfer(address to, uint256 amount) external returns (bool) {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        require(allowed >= amount, "allowance");
        require(balanceOf[from] >= amount, "balance");
        if (allowed != type(uint256).max) allowance[from][msg.sender] = allowed - amount;
        balanceOf[from] -= amount;
        balanceOf[to] += amount;
        return true;
    }
}

contract MockVToken is MockToken {
    address public underlying;
    address public comptroller;
    bool public isFlashLoanEnabled = true;
    mapping(address => uint256) private debts;

    constructor(address underlying_, address comptroller_) {
        underlying = underlying_;
        comptroller = comptroller_;
    }

    function setBorrowBalance(address account, uint256 amount) external {
        debts[account] = amount;
    }

    function borrowBalanceCurrent(address account) external view returns (uint256) {
        return debts[account];
    }

    function redeem(uint256 redeemTokens) external returns (uint256) {
        require(balanceOf[msg.sender] >= redeemTokens, "vtoken balance");
        balanceOf[msg.sender] -= redeemTokens;
        require(MockToken(underlying).transfer(msg.sender, redeemTokens), "redeem transfer");
        return 0;
    }

    function mintVToken(address account, uint256 amount) external {
        balanceOf[account] += amount;
    }

    function setVTokenBalance(address account, uint256 amount) external {
        balanceOf[account] = amount;
    }

    function pullRepayment(address from, uint256 amount) external {
        require(MockToken(underlying).transferFrom(from, address(this), amount), "vToken repayment pull");
    }
}

contract MockComptroller {
    address public liquidatorContract;
    uint256 public closeFactorMantissa = 5e17;
    uint256 public flashFee = 10;
    uint256 public settlementShortfall;
    bool public wrongInitiator;
    mapping(address => bool) public listed;
    mapping(address => bool) public authorizedFlashLoan;

    function setLiquidator(address value) external {
        liquidatorContract = value;
    }

    function setListed(address market, bool value) external {
        listed[market] = value;
    }

    function setAuthorized(address account, bool value) external {
        authorizedFlashLoan[account] = value;
    }

    function setSettlementShortfall(uint256 value) external {
        settlementShortfall = value;
    }

    function setWrongInitiator(bool value) external {
        wrongInitiator = value;
    }

    function markets(address market) external view returns (bool, uint256, bool) {
        return (listed[market], 0, false);
    }

    function liquidateCalculateSeizeTokens(
        address,
        address,
        address,
        uint256 actualRepayAmount
    ) external pure returns (uint256 errorCode, uint256 seizeTokens) {
        return (0, actualRepayAmount / 4);
    }

    function executeFlashLoan(
        address payable onBehalf,
        address payable receiver,
        IVTokenCoreExecutor[] memory vTokens,
        uint256[] memory amounts,
        bytes memory param
    ) external {
        require(authorizedFlashLoan[msg.sender], "not authorized");
        require(vTokens.length == 1 && amounts.length == 1, "one asset only");
        require(vTokens[0].isFlashLoanEnabled(), "not enabled");

        MockToken token = MockToken(vTokens[0].underlying());
        token.mint(receiver, amounts[0]);

        uint256[] memory premiums = new uint256[](1);
        premiums[0] = flashFee;
        address initiator = wrongInitiator ? address(0xBEEF) : msg.sender;
        (bool success, uint256[] memory repayAmounts) =
            IFlashLoanReceiverCoreExecutor(receiver).executeOperation(
                vTokens, amounts, premiums, initiator, onBehalf, param
            );
        require(success && repayAmounts.length == 1, "callback failed");

        uint256 actualRepayment = repayAmounts[0] - settlementShortfall;
        MockVToken(address(vTokens[0])).pullRepayment(receiver, actualRepayment);
        if (settlementShortfall != 0) {
            MockVToken(address(vTokens[0])).setBorrowBalance(onBehalf, settlementShortfall);
        }
    }
}

contract MockLiquidator {
    address public comptroller;
    uint256 public repayReductionBps = 10_000;

    constructor(address comptroller_) {
        comptroller = comptroller_;
    }
    mapping(address => bool) public liquidationRestricted;
    mapping(address => mapping(address => bool)) public allowedLiquidatorsByAccount;

    function setRepayReductionBps(uint256 value) external {
        repayReductionBps = value;
    }

    function setRestricted(address borrower, bool value) external {
        liquidationRestricted[borrower] = value;
    }

    function setAllowed(address borrower, address liquidator, bool value) external {
        allowedLiquidatorsByAccount[borrower][liquidator] = value;
    }

    function liquidateBorrow(
        address vToken,
        address borrower,
        uint256 repayAmount,
        IVTokenCoreExecutor vTokenCollateral
    ) external payable {
        require(
            !liquidationRestricted[borrower] || allowedLiquidatorsByAccount[borrower][msg.sender],
            "borrower restricted"
        );
        MockVToken debtMarket = MockVToken(vToken);
        MockToken debtToken = MockToken(debtMarket.underlying());
        uint256 borrowerDebt = debtMarket.borrowBalanceCurrent(borrower);
        uint256 maxRepay = (borrowerDebt * MockComptroller(comptroller).closeFactorMantissa()) / 1e18;
        require(repayAmount <= maxRepay, "close factor");
        require(debtToken.transferFrom(msg.sender, address(this), repayAmount), "liquidator repay");
        uint256 actualDebtReduction = (repayAmount * repayReductionBps) / 10_000;
        debtMarket.setBorrowBalance(borrower, borrowerDebt - actualDebtReduction);
        MockVToken(address(vTokenCollateral)).mintVToken(msg.sender, 100);
    }
}

contract MockV2Router {
    uint256 public outputAmount;

    function setOutputAmount(uint256 value) external {
        outputAmount = value;
    }

    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address recipient,
        uint256
    ) external returns (uint256[] memory amounts) {
        require(outputAmount >= amountOutMin, "router min out");
        require(MockToken(path[0]).transferFrom(msg.sender, address(this), amountIn), "router input");
        require(MockToken(path[path.length - 1]).transfer(recipient, outputAmount), "router output");
        amounts = new uint256[](path.length);
        amounts[0] = amountIn;
        amounts[path.length - 1] = outputAmount;
    }
}

contract VenusCoreFlashExecutorTest {
    MockToken private debtToken;
    MockToken private collateralToken;
    MockVToken private debtMarket;
    MockVToken private flashSourceMarket;
    MockVToken private collateralMarket;
    MockComptroller private comptroller;
    MockLiquidator private liquidator;
    MockV2Router private router;
    VenusCoreFlashExecutor private executor;
    address private borrower = address(0xB0B);

    function setUp() public {
        debtToken = new MockToken();
        collateralToken = new MockToken();
        comptroller = new MockComptroller();
        debtMarket = new MockVToken(address(debtToken), address(comptroller));
        flashSourceMarket = new MockVToken(address(debtToken), address(comptroller));
        collateralMarket = new MockVToken(address(collateralToken), address(comptroller));
        liquidator = new MockLiquidator(address(comptroller));
        router = new MockV2Router();

        comptroller.setLiquidator(address(liquidator));
        comptroller.setListed(address(debtMarket), true);
        comptroller.setListed(address(flashSourceMarket), true);
        comptroller.setListed(address(collateralMarket), true);
        debtMarket.setBorrowBalance(borrower, 1_000);
        collateralMarket.setVTokenBalance(borrower, 1_000);
        collateralToken.mint(address(collateralMarket), 1_000);
        debtToken.mint(address(router), 10_000);
        router.setOutputAmount(420);

        executor = new VenusCoreFlashExecutor(address(comptroller), address(liquidator));
        executor.setProfitRecipient(address(0xBEEF));
        executor.setRouter(address(router), true);
        executor.setTokenAllowed(address(debtToken), true);
        executor.setTokenAllowed(address(collateralToken), true);
        comptroller.setAuthorized(address(executor), true);
    }

    function _params(uint256 amountOutMin) private view returns (VenusCoreFlashExecutor.LiquidationParams memory p) {
        address[] memory path = new address[](2);
        path[0] = address(collateralToken);
        path[1] = address(debtToken);
        p = VenusCoreFlashExecutor.LiquidationParams({
            borrower: borrower,
            debtMarket: IVTokenCoreExecutor(address(debtMarket)),
            flashLoanMarket: IVTokenCoreExecutor(address(debtMarket)),
            collateralMarket: IVTokenCoreExecutor(address(collateralMarket)),
            repayAmount: 400,
            router: address(router),
            path: path,
            amountOutMin: amountOutMin,
            minProfit: 5,
            deadline: block.timestamp + 60
        });
    }

    function testProfitableFlashLiquidationRepaysAndLeavesProfit() public {
        executor.flashLiquidate(_params(415));
        require(debtToken.balanceOf(address(0xBEEF)) == 10, "recipient should receive incremental debt-token profit");
        require(debtToken.balanceOf(address(executor)) == 0, "executor should not retain swept profit");
        require(debtMarket.borrowBalanceCurrent(address(executor)) == 0, "executor debt must be zero");
    }

    function testUsesAlternateSameUnderlyingFlashSource() public {
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        p.flashLoanMarket = IVTokenCoreExecutor(address(flashSourceMarket));
        executor.flashLiquidate(p);
        require(debtToken.balanceOf(address(0xBEEF)) == 10, "alternate source should transfer profit to recipient");
        require(debtToken.balanceOf(address(executor)) == 0, "alternate source executor balance should be zero");
        require(debtMarket.borrowBalanceCurrent(address(borrower)) == 600, "debt market must be liquidated");
        require(debtMarket.balanceOf(address(executor)) == 0, "debt market must not be used for flash repayment");
    }

    function testRejectsSwapThatCannotCoverPrincipalPremiumAndProfit() public {
        router.setOutputAmount(414);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(400);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "underwater swap must revert");
    }

    function testRejectsSeizeAboveBorrowerCollateralBeforeFlashLoan() public {
        collateralMarket.setVTokenBalance(borrower, 10);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "insufficient borrower collateral must revert before flash loan");
        require(debtToken.balanceOf(address(executor)) == 0, "preflight must not draw flash principal");
        require(debtMarket.borrowBalanceCurrent(borrower) == 1_000, "preflight must not liquidate borrower");
    }

    function testRestrictedBorrowerRequiresActualExecutorAllowlist() public {
        liquidator.setRestricted(borrower, true);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        (bool blocked, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!blocked, "restricted borrower must be blocked without executor allowlist");

        liquidator.setAllowed(borrower, address(executor), true);
        executor.flashLiquidate(p);
        require(debtToken.balanceOf(address(0xBEEF)) == 10, "allowlisted executor should transfer profit");
        require(debtToken.balanceOf(address(executor)) == 0, "allowlisted executor should not retain profit");
    }

    function testRejectsTokenNotOnOwnerAllowlist() public {
        executor.setTokenAllowed(address(collateralToken), false);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "unapproved token must revert");
    }

    function testRejectsRepayAboveLiveCloseFactor() public {
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(1);
        p.repayAmount = 501;
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "repay above close factor must revert");
    }

    function testRejectsLiquidatorThatReducesLessDebtThanRequested() public {
        liquidator.setRepayReductionBps(9_900);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "short liquidation repayment must revert");
    }

    function testRejectsWrongFlashLoanInitiator() public {
        comptroller.setWrongInitiator(true);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "wrong initiator must revert");
    }

    function testRejectsPartialFlashLoanSettlementDebt() public {
        comptroller.setSettlementShortfall(1);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "partial repayment debt must revert");
    }

    function testRejectsPartialSettlementDebtOnAlternateFlashSource() public {
        comptroller.setSettlementShortfall(1);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        p.flashLoanMarket = IVTokenCoreExecutor(address(flashSourceMarket));
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "alternate flash source debt must revert");
        require(flashSourceMarket.borrowBalanceCurrent(address(executor)) == 0, "atomic rollback must clear flash-source debt");
    }

    function testPreexistingDebtTokenInventoryCannotBackfillUnderwaterSwap() public {
        debtToken.mint(address(executor), 100);
        router.setOutputAmount(414);
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(400);
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "pre-existing inventory must not backfill loss");
    }

    function testProfitTransferPreservesPreexistingDebtTokenInventory() public {
        debtToken.mint(address(executor), 100);
        executor.flashLiquidate(_params(415));
        require(debtToken.balanceOf(address(0xBEEF)) == 10, "recipient must receive only this trade's incremental profit");
        require(debtToken.balanceOf(address(executor)) == 100, "pre-existing executor inventory must remain untouched");
    }

    function testRecipientReceivesNothingWhenMinimumProfitIsNotMet() public {
        VenusCoreFlashExecutor.LiquidationParams memory p = _params(415);
        p.minProfit = 11;
        (bool ok, ) = address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector, p));
        require(!ok, "trade below minimum profit must revert");
        require(debtToken.balanceOf(address(0xBEEF)) == 0, "recipient must receive nothing after reverted trade");
        require(debtToken.balanceOf(address(executor)) == 0, "reverted trade must not leave executor funds");
    }
}
