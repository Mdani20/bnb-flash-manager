// SPDX-License-Identifier: MIT
// Gas benchmark coverage lives in test/PancakeExecutorGasBenchmark.t.sol; benchmark is mock-only.
pragma solidity 0.8.25;

import {
    IVTokenCoreExecutor,
    IComptrollerCoreExecutor,
    ILiquidatorCoreExecutor
} from "./VenusCoreFlashExecutor.sol";

interface IPancakeV2FactoryFlash {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}
interface IPancakeV2PairFlash {
    function factory() external view returns (address);
    function token0() external view returns (address);
    function token1() external view returns (address);
    function swap(uint amount0Out, uint amount1Out, address to, bytes calldata data) external;
}
interface IPancakeV2RouterFlash {
    function swapExactTokensForTokens(
        uint amountIn, uint amountOutMin, address[] calldata path, address to, uint deadline
    ) external returns (uint[] memory amounts);
}
interface IERC20Flash {
    function balanceOf(address account) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice Venus Core liquidation funded by a PancakeSwap V2-style pair flash swap.
/// @dev This removes the Venus executeFlashLoan/authorizedFlashLoan dependency only.
///      Venus Liquidator borrower restrictions and allowed-liquidator policy still apply.
///      Standard ERC-20 assets only; native BNB/vBNB are unsupported. Fee-on-transfer, taxed,
///      and rebasing tokens must never be allowlisted.
contract PancakeV2FlashSwapExecutor {
    uint256 public constant FEE_NUMERATOR = 10_000;
    uint256 public constant FEE_DENOMINATOR = 9_975; // PancakeSwap V2 fixed 0.25% fee
    uint256 private constant MAX_PATH_LENGTH = 5;
    uint256 private constant MAX_DEADLINE_DELAY = 5 minutes;

    struct Params {
        address borrower;
        IVTokenCoreExecutor debtMarket;
        IVTokenCoreExecutor collateralMarket;
        address pairToken;
        address router;
        address[] path;
        uint256 repayAmount;
        uint256 amountOutMin;
        uint256 minProfit;
        uint256 deadline;
    }

    address public owner;
    address public profitRecipient;
    IComptrollerCoreExecutor public immutable comptroller;
    ILiquidatorCoreExecutor public immutable liquidator;
    mapping(address => bool) public operators;
    mapping(address => bool) public factories;
    mapping(address => bool) public routers;
    mapping(address => bool) public tokens;

    bool private entered;
    bool private callbackActive;
    bool private callbackUsed;
    bytes32 private activeHash;
    address private activePair;
    uint256 private startingDebtBalance;
    uint256 private startingBorrowerDebt;
    uint256 private expectedSeizeTokens;
    uint256 private callbackSeizedVTokens;
    uint256 private callbackCollateralOut;

    error Unauthorized();
    error InvalidAddress();
    error WrongChain();
    error InvalidMarket();
    error UnsupportedToken();
    error InvalidPair();
    error InvalidPath();
    error InvalidDeadline();
    error InvalidAmount();
    error BorrowerHasNoDebt();
    error SeizeQuoteFailed(uint256 code);
    error InsufficientBorrowerCollateral(uint256 seize, uint256 balance);
    error BorrowerRestricted();
    error CallbackUnauthorized();
    error CallbackNotUsed();
    error BadFlashAmounts();
    error InsufficientSwapOutput(uint256 received, uint256 required);
    error LiquidationMismatch();
    error NoCollateralSeized();
    error RedeemFailed(uint256 code);
    error TokenCallFailed(address token, bytes4 selector);
    error Reentrancy();

    event OperatorSet(address indexed account, bool allowed);
    event ProfitRecipientUpdated(address indexed previousRecipient, address indexed newRecipient);
    event ProfitTransferred(address indexed token, address indexed recipient, uint256 amount);
    event FactorySet(address indexed factory, bool allowed);
    event RouterSet(address indexed router, bool allowed);
    event TokenSet(address indexed token, bool allowed);
    event FlashSwapLiquidation(
        address indexed borrower,
        address indexed pair,
        address indexed debtToken,
        uint256 repayAmount,
        uint256 pairRepayment,
        uint256 seizedVTokens,
        uint256 collateralOut,
        uint256 debtTokenProfit
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }
    modifier onlyOperator() {
        if (msg.sender != owner && !operators[msg.sender]) revert Unauthorized();
        _;
    }
    modifier nonReentrant() {
        if (entered) revert Reentrancy();
        entered = true;
        _;
        entered = false;
    }

    constructor(address unitroller, address liquidatorAddress) {
        if (block.chainid != 56) revert WrongChain();
        if (unitroller == address(0) || liquidatorAddress == address(0) ||
            unitroller.code.length == 0 || liquidatorAddress.code.length == 0) revert InvalidAddress();
        comptroller = IComptrollerCoreExecutor(unitroller);
        liquidator = ILiquidatorCoreExecutor(liquidatorAddress);
        if (ILiquidatorCoreExecutor(liquidatorAddress).comptroller() != unitroller) revert InvalidAddress();
        owner = msg.sender;
    }

    function setProfitRecipient(address account) external onlyOwner {
        if (account == address(0) || account == address(this)) revert InvalidAddress();
        emit ProfitRecipientUpdated(profitRecipient, account);
        profitRecipient = account;
    }
    function setOperator(address account, bool allowed) external onlyOwner {
        if (account == address(0)) revert InvalidAddress();
        operators[account] = allowed; emit OperatorSet(account, allowed);
    }
    function setFactory(address account, bool allowed) external onlyOwner {
        if (account == address(0) || (allowed && account.code.length == 0)) revert InvalidAddress();
        factories[account] = allowed; emit FactorySet(account, allowed);
    }
    function setRouter(address account, bool allowed) external onlyOwner {
        if (account == address(0) || (allowed && account.code.length == 0)) revert InvalidAddress();
        routers[account] = allowed; emit RouterSet(account, allowed);
    }
    function setToken(address account, bool allowed) external onlyOwner {
        if (account == address(0) || (allowed && account.code.length == 0)) revert InvalidAddress();
        tokens[account] = allowed; emit TokenSet(account, allowed);
    }

    function requiredPairRepayment(uint256 amountOut) public pure returns (uint256) {
        if (amountOut == 0) revert InvalidAmount();
        // Decompose before multiplying: amountOut * 10_000 can overflow even
        // when the correctly rounded repayment itself still fits uint256.
        uint256 quotient = amountOut / FEE_DENOMINATOR;
        uint256 remainder = amountOut % FEE_DENOMINATOR;
        uint256 whole = quotient * FEE_NUMERATOR;
        uint256 fractional = (remainder * FEE_NUMERATOR + FEE_DENOMINATOR - 1)
            / FEE_DENOMINATOR;
        return whole + fractional;
    }

    function flashLiquidate(address factory, Params calldata p) external onlyOperator nonReentrant {
        if (callbackActive || !factories[factory] || factory.code.length == 0) revert InvalidPair();
        if (p.borrower == address(0) || p.borrower == address(this) ||
            address(p.debtMarket) == address(0) || address(p.collateralMarket) == address(0) ||
            address(p.debtMarket) == address(p.collateralMarket) || p.pairToken == address(0) ||
            p.repayAmount == 0 || p.minProfit == 0 || p.amountOutMin == 0 ||
            profitRecipient == address(0)) revert InvalidAmount();
        if (address(p.debtMarket).code.length == 0 || address(p.collateralMarket).code.length == 0 ||
            p.debtMarket.comptroller() != address(comptroller) ||
            p.collateralMarket.comptroller() != address(comptroller)) revert InvalidMarket();
        (bool debtListed,,) = comptroller.markets(address(p.debtMarket));
        (bool collateralListed,,) = comptroller.markets(address(p.collateralMarket));
        if (!debtListed || !collateralListed) revert InvalidMarket();

        address debtToken = p.debtMarket.underlying();
        address collateralToken = p.collateralMarket.underlying();
        if (debtToken == address(0) || collateralToken == address(0) || debtToken == collateralToken ||
            debtToken.code.length == 0 || collateralToken.code.length == 0 ||
            !tokens[debtToken] || !tokens[collateralToken] || !tokens[p.pairToken]) revert UnsupportedToken();

        if (liquidator.liquidationRestricted(p.borrower) &&
            !liquidator.allowedLiquidatorsByAccount(p.borrower, address(this))) revert BorrowerRestricted();
        if (!routers[p.router] || p.router.code.length == 0) revert InvalidAddress();
        if (p.path.length < 2 || p.path.length > MAX_PATH_LENGTH ||
            p.path[0] != collateralToken || p.path[p.path.length - 1] != debtToken) revert InvalidPath();
        for (uint256 i; i < p.path.length; ++i) {
            if (p.path[i] == address(0) || !tokens[p.path[i]]) revert InvalidPath();
        }
        if (p.deadline <= block.timestamp || p.deadline > block.timestamp + MAX_DEADLINE_DELAY) revert InvalidDeadline();

        uint256 borrowerDebt = p.debtMarket.borrowBalanceCurrent(p.borrower);
        if (borrowerDebt == 0 || p.repayAmount > borrowerDebt) revert BorrowerHasNoDebt();
        (uint256 quoteError, uint256 seizeTokens) = comptroller.liquidateCalculateSeizeTokens(
            p.borrower, address(p.debtMarket), address(p.collateralMarket), p.repayAmount
        );
        if (quoteError != 0) revert SeizeQuoteFailed(quoteError);
        uint256 borrowerVTokens = p.collateralMarket.balanceOf(p.borrower);
        if (seizeTokens == 0 || seizeTokens > borrowerVTokens) {
            revert InsufficientBorrowerCollateral(seizeTokens, borrowerVTokens);
        }
        if (p.debtMarket.borrowBalanceCurrent(address(this)) != 0) revert InvalidAmount();
        startingBorrowerDebt = borrowerDebt;
        expectedSeizeTokens = seizeTokens;

        address pair = IPancakeV2FactoryFlash(factory).getPair(debtToken, p.pairToken);
        if (pair == address(0) || pair.code.length == 0 ||
            IPancakeV2PairFlash(pair).factory() != factory) revert InvalidPair();
        address token0 = IPancakeV2PairFlash(pair).token0();
        address token1 = IPancakeV2PairFlash(pair).token1();
        bool debtIs0 = token0 == debtToken && token1 == p.pairToken;
        bool debtIs1 = token1 == debtToken && token0 == p.pairToken;
        if (!debtIs0 && !debtIs1) revert InvalidPair();

        startingDebtBalance = IERC20Flash(debtToken).balanceOf(address(this));
        activePair = pair;
        activeHash = keccak256(abi.encode(factory, p));
        callbackUsed = false;
        callbackSeizedVTokens = 0;
        callbackCollateralOut = 0;
        callbackActive = true;
        bytes memory data = abi.encode(factory, p, startingDebtBalance);
        IPancakeV2PairFlash(pair).swap(debtIs0 ? p.repayAmount : 0, debtIs1 ? p.repayAmount : 0, address(this), data);
        if (!callbackUsed) revert CallbackNotUsed();
        callbackActive = false;
        activePair = address(0);
        activeHash = bytes32(0);

        uint256 finalBalance = IERC20Flash(debtToken).balanceOf(address(this));
        uint256 profit = finalBalance > startingDebtBalance ? finalBalance - startingDebtBalance : 0;
        if (profit < p.minProfit) revert InsufficientSwapOutput(profit, p.minProfit);
        emit FlashSwapLiquidation(p.borrower, pair, debtToken, p.repayAmount,
            requiredPairRepayment(p.repayAmount), callbackSeizedVTokens, callbackCollateralOut, profit);
        address recipient = profitRecipient;
        _safeTransfer(debtToken, recipient, profit);
        emit ProfitTransferred(debtToken, recipient, profit);
        startingDebtBalance = 0;
        startingBorrowerDebt = 0;
        expectedSeizeTokens = 0;
    }

    /// @notice PancakeSwap V2 callback. Pair identity is derived from the owner-allowlisted factory.
    function pancakeCall(address sender, uint256 amount0, uint256 amount1, bytes calldata data) external {
        if (!callbackActive || callbackUsed || msg.sender != activePair || sender != address(this)) {
            revert CallbackUnauthorized();
        }
        (address factory, Params memory p, uint256 initialBalance) = abi.decode(data, (address, Params, uint256));
        if (!factories[factory] || IPancakeV2FactoryFlash(factory).getPair(
            p.debtMarket.underlying(), p.pairToken
        ) != msg.sender || keccak256(abi.encode(factory, p)) != activeHash) revert CallbackUnauthorized();

        address debtToken = p.debtMarket.underlying();
        address collateralToken = p.collateralMarket.underlying();
        address token0 = IPancakeV2PairFlash(msg.sender).token0();
        address token1 = IPancakeV2PairFlash(msg.sender).token1();
        bool debtIs0 = token0 == debtToken && token1 == p.pairToken;
        bool debtIs1 = token1 == debtToken && token0 == p.pairToken;
        if (!debtIs0 && !debtIs1) revert CallbackUnauthorized();
        uint256 borrowed = debtIs0 ? amount0 : amount1;
        uint256 otherAmount = debtIs0 ? amount1 : amount0;
        if (initialBalance != startingDebtBalance || borrowed != p.repayAmount || otherAmount != 0 ||
            IERC20Flash(debtToken).balanceOf(address(this)) != initialBalance + borrowed) revert BadFlashAmounts();

        uint256 vBefore = p.collateralMarket.balanceOf(address(this));
        _safeApprove(debtToken, address(liquidator), p.repayAmount);
        liquidator.liquidateBorrow(address(p.debtMarket), p.borrower, p.repayAmount, p.collateralMarket);
        _safeApprove(debtToken, address(liquidator), 0);
        if (IERC20Flash(debtToken).balanceOf(address(this)) != initialBalance ||
            p.debtMarket.borrowBalanceCurrent(p.borrower) != startingBorrowerDebt - p.repayAmount) {
            revert LiquidationMismatch();
        }

        uint256 vAfter = p.collateralMarket.balanceOf(address(this));
        uint256 seized = vAfter - vBefore;
        if (seized == 0) revert NoCollateralSeized();
        if (seized != expectedSeizeTokens) revert LiquidationMismatch();
        uint256 cBefore = IERC20Flash(collateralToken).balanceOf(address(this));
        uint256 redeemError = p.collateralMarket.redeem(seized);
        if (redeemError != 0) revert RedeemFailed(redeemError);
        uint256 cAfter = IERC20Flash(collateralToken).balanceOf(address(this));
        if (cAfter <= cBefore) revert NoCollateralSeized();
        uint256 collateralOut = cAfter - cBefore;
        callbackSeizedVTokens = seized;
        callbackCollateralOut = collateralOut;

        _safeApprove(collateralToken, p.router, collateralOut);
        IPancakeV2RouterFlash(p.router).swapExactTokensForTokens(
            collateralOut, p.amountOutMin, p.path, address(this), p.deadline
        );
        _safeApprove(collateralToken, p.router, 0);

        uint256 pairRepayment = requiredPairRepayment(borrowed);
        uint256 balanceBeforeRepay = IERC20Flash(debtToken).balanceOf(address(this));
        uint256 required = pairRepayment + p.minProfit;
        if (balanceBeforeRepay < initialBalance + required) {
            revert InsufficientSwapOutput(balanceBeforeRepay - initialBalance, required);
        }
        _safeTransfer(debtToken, msg.sender, pairRepayment);
        callbackUsed = true;
    }

    function sweep(address token, address to, uint256 amount) external onlyOwner {
        if (callbackActive || token == address(0) || to == address(0)) revert InvalidAddress();
        _safeTransfer(token, to, amount);
    }

    function _safeApprove(address token, address spender, uint256 amount) private {
        _callOptionalBool(token, abi.encodeWithSelector(IERC20Flash.approve.selector, spender, 0));
        if (amount != 0) _callOptionalBool(token, abi.encodeWithSelector(IERC20Flash.approve.selector, spender, amount));
    }
    function _safeTransfer(address token, address to, uint256 amount) private {
        _callOptionalBool(token, abi.encodeWithSelector(IERC20Flash.transfer.selector, to, amount));
    }
    function _callOptionalBool(address token, bytes memory data) private {
        (bool ok, bytes memory result) = token.call(data);
        if (!ok || (result.length != 0 && !abi.decode(result, (bool)))) {
            bytes4 selector; assembly { selector := mload(add(data, 32)) }
            revert TokenCallFailed(token, selector);
        }
    }
}
