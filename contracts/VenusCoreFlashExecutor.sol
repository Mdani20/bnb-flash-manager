// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

/// @notice Minimal ERC-20 surface used by the executor.
interface IERC20CoreExecutor {
    function balanceOf(address account) external view returns (uint256);
    function allowance(address account, address spender) external view returns (uint256);
    function approve(address spender, uint256 amount) external returns (bool);
    function transfer(address to, uint256 amount) external returns (bool);
}

/// @notice BNB Core vToken methods required by this executor.
interface IVTokenCoreExecutor is IERC20CoreExecutor {
    function underlying() external view returns (address);
    function comptroller() external view returns (address);
    function isFlashLoanEnabled() external view returns (bool);
    function borrowBalanceCurrent(address borrower) external returns (uint256);
    function redeem(uint256 redeemTokens) external returns (uint256);
}

/// @notice BNB Core Unitroller/diamond methods used by the executor.
interface IComptrollerCoreExecutor {
    function executeFlashLoan(
        address payable onBehalf,
        address payable receiver,
        IVTokenCoreExecutor[] memory vTokens,
        uint256[] memory underlyingAmounts,
        bytes memory param
    ) external;

    function markets(address market) external view returns (bool, uint256, bool);

    /// @notice BNB Core v10.4+ borrower-aware seizure quote, routed through the Unitroller.
    function liquidateCalculateSeizeTokens(
        address borrower,
        address vTokenBorrowed,
        address vTokenCollateral,
        uint256 actualRepayAmount
    ) external view returns (uint256 errorCode, uint256 seizeTokens);
}

/// @notice Venus Core pool-wide Liquidator gate.
interface ILiquidatorCoreExecutor {
    function comptroller() external view returns (address);
    function liquidationRestricted(address borrower) external view returns (bool);
    function allowedLiquidatorsByAccount(address borrower, address liquidator) external view returns (bool);

    function liquidateBorrow(
        address vToken,
        address borrower,
        uint256 repayAmount,
        IVTokenCoreExecutor vTokenCollateral
    ) external payable;
}

/// @notice Uniswap-V2-compatible router. Only owner-allowlisted routers may be called.
interface IV2RouterCoreExecutor {
    function swapExactTokensForTokens(
        uint256 amountIn,
        uint256 amountOutMin,
        address[] calldata path,
        address to,
        uint256 deadline
    ) external returns (uint256[] memory amounts);
}

/// @notice Venus Core flash-loan receiver ABI.
interface IFlashLoanReceiverCoreExecutor {
    function executeOperation(
        IVTokenCoreExecutor[] calldata vTokens,
        uint256[] calldata amounts,
        uint256[] calldata premiums,
        address initiator,
        address onBehalf,
        bytes calldata param
    ) external returns (bool success, uint256[] memory repayAmounts);
}

/// @title VenusCoreFlashExecutor
/// @notice Restricted BNB Core ERC-20 liquidation executor using Venus Core flash loans.
/// @dev Initial scope deliberately excludes native BNB/vBNB, VAI, fee-on-transfer tokens,
///      RFQ-only bStocks, and non-V2 routers. It is not deployable for use until the
///      executor address is authorized by Venus Core and its borrower/router policies pass.
contract VenusCoreFlashExecutor is IFlashLoanReceiverCoreExecutor {
    uint256 private constant MAX_PATH_LENGTH = 5;
    uint256 private constant MAX_DEADLINE_DELAY = 5 minutes;

    struct LiquidationParams {
        address borrower;
        IVTokenCoreExecutor debtMarket;
        IVTokenCoreExecutor flashLoanMarket;
        IVTokenCoreExecutor collateralMarket;
        uint256 repayAmount;
        address router;
        address[] path;
        uint256 amountOutMin;
        uint256 minProfit;
        uint256 deadline;
    }

    address public owner;
    address public profitRecipient;
    IComptrollerCoreExecutor public immutable comptroller;
    ILiquidatorCoreExecutor public immutable liquidator;

    mapping(address => bool) public isOperator;
    mapping(address => bool) public isRouter;
    mapping(address => bool) public isTokenAllowed;

    bool private entered;
    bool private flashActive;
    bool private callbackConsumed;
    bytes32 private activeParamsHash;
    uint256 private startingDebtBalance;
    uint256 private startingBorrowerDebt;
    uint256 private callbackPremium;
    uint256 private callbackSeizedVTokens;
    uint256 private callbackCollateralOut;
    uint256 private callbackSwapProceeds;

    error Unauthorized();
    error WrongChain();
    error InvalidAddress();
    error InvalidMarket();
    error UnsupportedAsset();
    error InvalidRepayAmount();
    error SeizeCalculationFailed(uint256 errorCode);
    error InsufficientBorrowerCollateral(uint256 seizeTokens, uint256 collateralBalance);
    error BorrowerHasNoDebt();
    error ExecutorHasExistingDebt();
    error FlashLoanNotEnabled();
    error RouterNotAllowed();
    error InvalidSwapPath();
    error InvalidDeadline();
    error InvalidMinimumOutput();
    error Reentrancy();
    error OnlyComptroller();
    error InvalidFlashCallback();
    error FlashCallbackNotExecuted();
    error UnexpectedFlashAmount();
    error LiquidationRepayMismatch();
    error NoCollateralSeized();
    error CollateralRedeemFailed(uint256 errorCode);
    error NoCollateralUnderlyingReceived();
    error InsufficientSwapProceeds(uint256 received, uint256 required);
    error PartialFlashLoanDebt(uint256 debtBalance);
    error InsufficientFinalProfit(uint256 received, uint256 required);
    error TokenCallFailed(address token, bytes4 selector);

    event OperatorUpdated(address indexed operator, bool allowed);
    event RouterUpdated(address indexed router, bool allowed);
    event TokenUpdated(address indexed token, bool allowed);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event ProfitRecipientUpdated(address indexed previousRecipient, address indexed newRecipient);
    event ProfitTransferred(address indexed token, address indexed recipient, uint256 amount);
    event FlashLiquidationCompleted(
        address indexed borrower,
        address indexed debtMarket,
        address indexed collateralMarket,
        uint256 repayAmount,
        uint256 premium,
        uint256 seizedVTokens,
        uint256 collateralUnderlyingReceived,
        uint256 swapProceeds,
        uint256 profitBeforeGas
    );

    modifier onlyOwner() {
        if (msg.sender != owner) revert Unauthorized();
        _;
    }

    modifier onlyOperator() {
        if (msg.sender != owner && !isOperator[msg.sender]) revert Unauthorized();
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
        if (
            unitroller == address(0) ||
            liquidatorAddress == address(0) ||
            unitroller.code.length == 0 ||
            liquidatorAddress.code.length == 0
        ) revert InvalidAddress();

        comptroller = IComptrollerCoreExecutor(unitroller);
        liquidator = ILiquidatorCoreExecutor(liquidatorAddress);
        if (ILiquidatorCoreExecutor(liquidatorAddress).comptroller() != unitroller) revert InvalidAddress();

        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert InvalidAddress();
        emit OwnershipTransferred(owner, newOwner);
        owner = newOwner;
    }

    /// @notice Set the address that receives only the incremental profit from each completed trade.
    /// @dev The recipient is separate from the flash-loan caller and can be a dedicated treasury wallet.
    function setProfitRecipient(address newRecipient) external onlyOwner {
        if (newRecipient == address(0) || newRecipient == address(this)) revert InvalidAddress();
        emit ProfitRecipientUpdated(profitRecipient, newRecipient);
        profitRecipient = newRecipient;
    }

    function setOperator(address operator, bool allowed) external onlyOwner {
        if (operator == address(0)) revert InvalidAddress();
        isOperator[operator] = allowed;
        emit OperatorUpdated(operator, allowed);
    }

    function setRouter(address router, bool allowed) external onlyOwner {
        if (router == address(0) || (allowed && router.code.length == 0)) revert InvalidAddress();
        isRouter[router] = allowed;
        emit RouterUpdated(router, allowed);
    }

    /// @notice Explicitly allow a reviewed standard ERC-20 token for debt, collateral or route use.
    function setTokenAllowed(address token, bool allowed) external onlyOwner {
        if (token == address(0) || (allowed && token.code.length == 0)) revert InvalidAddress();
        isTokenAllowed[token] = allowed;
        emit TokenUpdated(token, allowed);
    }

    /// @notice Start one ERC-20 Core liquidation. The caller must be owner or an operator.
    /// @dev minProfit is denominated in the debt token and must include the off-chain gas
    ///      allowance selected by the operator. The on-chain profit invariant excludes gas.
    function flashLiquidate(
        LiquidationParams calldata params
    ) external onlyOperator nonReentrant {
        if (flashActive) revert Reentrancy();
        if (liquidator.comptroller() != address(comptroller)) revert InvalidAddress();
        if (
            params.borrower == address(0) ||
            params.borrower == address(this) ||
            address(params.debtMarket) == address(0) ||
            address(params.flashLoanMarket) == address(0) ||
            address(params.collateralMarket) == address(0) ||
            address(params.debtMarket) == address(params.collateralMarket) ||
            params.repayAmount == 0 ||
            params.minProfit == 0 || profitRecipient == address(0)
        ) revert InvalidAddress();

        if (
            address(params.debtMarket).code.length == 0 ||
            address(params.flashLoanMarket).code.length == 0 ||
            address(params.collateralMarket).code.length == 0 ||
            address(params.debtMarket.comptroller()) != address(comptroller) ||
            address(params.flashLoanMarket.comptroller()) != address(comptroller) ||
            address(params.collateralMarket.comptroller()) != address(comptroller)
        ) revert InvalidMarket();

        (bool debtListed, , ) = comptroller.markets(address(params.debtMarket));
        (bool flashSourceListed, , ) = comptroller.markets(address(params.flashLoanMarket));
        (bool collateralListed, , ) = comptroller.markets(address(params.collateralMarket));
        if (!debtListed || !flashSourceListed || !collateralListed) revert InvalidMarket();

        // vBNB has no ERC-20 underlying and VAI is not a vToken. Both fail closed here.
        address debtToken = params.debtMarket.underlying();
        address flashLoanToken = params.flashLoanMarket.underlying();
        address collateralToken = params.collateralMarket.underlying();
        if (
            debtToken == address(0) ||
            flashLoanToken == address(0) ||
            collateralToken == address(0) ||
            flashLoanToken != debtToken ||
            debtToken == collateralToken ||
            debtToken.code.length == 0 ||
            collateralToken.code.length == 0
        ) revert UnsupportedAsset();
        if (!isTokenAllowed[debtToken] || !isTokenAllowed[collateralToken]) revert UnsupportedAsset();

        if (
            liquidator.liquidationRestricted(params.borrower) &&
            !liquidator.allowedLiquidatorsByAccount(params.borrower, address(this))
        ) revert Unauthorized();

        if (!params.flashLoanMarket.isFlashLoanEnabled()) revert FlashLoanNotEnabled();
        if (!isRouter[params.router] || params.router.code.length == 0) revert RouterNotAllowed();
        if (
            params.path.length < 2 ||
            params.path.length > MAX_PATH_LENGTH ||
            params.path[0] != collateralToken ||
            params.path[params.path.length - 1] != debtToken
        ) revert InvalidSwapPath();
        for (uint256 i; i < params.path.length; ++i) {
            if (
                params.path[i] == address(0) ||
                params.path[i].code.length == 0 ||
                !isTokenAllowed[params.path[i]]
            ) revert InvalidSwapPath();
        }
        if (
            params.deadline <= block.timestamp ||
            params.deadline > block.timestamp + MAX_DEADLINE_DELAY
        ) revert InvalidDeadline();
        if (params.amountOutMin == 0) revert InvalidMinimumOutput();

        // Accrue the borrow market before applying the live close-factor cap.
        uint256 borrowerDebt = params.debtMarket.borrowBalanceCurrent(params.borrower);
        if (borrowerDebt == 0) revert BorrowerHasNoDebt();
        // The live Diamond does not route the closeFactorMantissa getter on BNB Core.
        // The actual vToken -> Comptroller liquidateBorrowAllowed gate enforces close factor
        // in this same transaction; exact post-liquidation debt reduction is checked below.
        if (params.repayAmount > borrowerDebt) revert InvalidRepayAmount();

        // Preflight the exact BNB Core borrower-aware seize amount before requesting a
        // flash loan. This prevents avoidable flash-loan/liquidator execution when the
        // requested repay would seize more vTokens than the borrower actually owns.
        (uint256 seizeErrorCode, uint256 seizeTokens) = comptroller.liquidateCalculateSeizeTokens(
            params.borrower,
            address(params.debtMarket),
            address(params.collateralMarket),
            params.repayAmount
        );
        if (seizeErrorCode != 0) revert SeizeCalculationFailed(seizeErrorCode);
        if (seizeTokens == 0) revert NoCollateralSeized();
        uint256 borrowerCollateralBalance = params.collateralMarket.balanceOf(params.borrower);
        if (seizeTokens > borrowerCollateralBalance) {
            revert InsufficientBorrowerCollateral(seizeTokens, borrowerCollateralBalance);
        }

        // This contract must never carry an existing Venus debt position. This also makes
        // the optional partial-repayment debt conversion in FlashLoanFacet fail closed.
        uint256 existingExecutorDebt = params.debtMarket.borrowBalanceCurrent(address(this));
        // When the debt and flash source are the same vToken (the common same-market
        // flash-loan path), reuse the first accrued debt read instead of calling it twice.
        uint256 existingFlashSourceDebt = address(params.flashLoanMarket) == address(params.debtMarket)
            ? existingExecutorDebt
            : params.flashLoanMarket.borrowBalanceCurrent(address(this));
        if (existingExecutorDebt != 0 || existingFlashSourceDebt != 0) revert ExecutorHasExistingDebt();

        startingDebtBalance = IERC20CoreExecutor(debtToken).balanceOf(address(this));
        startingBorrowerDebt = borrowerDebt;
        callbackConsumed = false;
        callbackPremium = 0;
        callbackSeizedVTokens = 0;
        callbackCollateralOut = 0;
        callbackSwapProceeds = 0;
        activeParamsHash = keccak256(abi.encode(params));
        flashActive = true;

        IVTokenCoreExecutor[] memory vTokens = new IVTokenCoreExecutor[](1);
        vTokens[0] = params.flashLoanMarket;
        uint256[] memory amounts = new uint256[](1);
        amounts[0] = params.repayAmount;

        comptroller.executeFlashLoan(
            payable(address(this)),
            payable(address(this)),
            vTokens,
            amounts,
            abi.encode(params)
        );

        if (!callbackConsumed) revert FlashCallbackNotExecuted();
        flashActive = false;
        activeParamsHash = bytes32(0);

        _safeApprove(debtToken, address(params.flashLoanMarket), 0);

        uint256 executorDebtAfter = params.debtMarket.borrowBalanceCurrent(address(this));
        if (executorDebtAfter != 0) revert PartialFlashLoanDebt(executorDebtAfter);
        // Venus can convert an underpaid flash-loan remainder into debt on the
        // flash-loan source market. When both references are the same vToken, the
        // first post-settlement read already proves both debt invariants.
        uint256 flashSourceDebtAfter = address(params.flashLoanMarket) == address(params.debtMarket)
            ? executorDebtAfter
            : params.flashLoanMarket.borrowBalanceCurrent(address(this));
        if (flashSourceDebtAfter != 0) revert PartialFlashLoanDebt(flashSourceDebtAfter);

        uint256 finalDebtBalance = IERC20CoreExecutor(debtToken).balanceOf(address(this));
        uint256 profit = finalDebtBalance > startingDebtBalance
            ? finalDebtBalance - startingDebtBalance
            : 0;
        if (profit < params.minProfit) {
            revert InsufficientFinalProfit(profit, params.minProfit);
        }
        emit FlashLiquidationCompleted(
            params.borrower,
            address(params.debtMarket),
            address(params.collateralMarket),
            params.repayAmount,
            callbackPremium,
            callbackSeizedVTokens,
            callbackCollateralOut,
            callbackSwapProceeds,
            profit
        );

        // Transfer only this transaction's incremental profit. Pre-existing token
        // balances are excluded by the startingDebtBalance snapshot above.
        address recipient = profitRecipient;
        _safeTransfer(debtToken, recipient, profit);
        emit ProfitTransferred(debtToken, recipient, profit);

        startingDebtBalance = 0;
        startingBorrowerDebt = 0;
    }

    /// @notice Venus Core flash-loan callback. Only the Unitroller may invoke this function.
    function executeOperation(
        IVTokenCoreExecutor[] calldata vTokens,
        uint256[] calldata amounts,
        uint256[] calldata premiums,
        address initiator,
        address onBehalf,
        bytes calldata param
    ) external override returns (bool success, uint256[] memory repayAmounts) {
        if (msg.sender != address(comptroller)) revert OnlyComptroller();
        if (
            !flashActive ||
            callbackConsumed ||
            initiator != address(this) ||
            onBehalf != address(this) ||
            vTokens.length != 1 ||
            amounts.length != 1 ||
            premiums.length != 1
        ) revert InvalidFlashCallback();

        LiquidationParams memory params = abi.decode(param, (LiquidationParams));
        if (
            keccak256(param) != activeParamsHash ||
            address(vTokens[0]) != address(params.flashLoanMarket) ||
            amounts[0] != params.repayAmount ||
            amounts[0] == 0
        ) revert InvalidFlashCallback();

        address debtToken = params.debtMarket.underlying();
        address flashLoanToken = params.flashLoanMarket.underlying();
        address collateralToken = params.collateralMarket.underlying();
        if (flashLoanToken != debtToken) revert UnsupportedAsset();
        uint256 expectedFlashBalance = startingDebtBalance + amounts[0];
        uint256 flashBalance = IERC20CoreExecutor(debtToken).balanceOf(address(this));
        if (flashBalance != expectedFlashBalance) revert UnexpectedFlashAmount();

        // Snapshot vToken inventory before liquidation; only the new seizure may be redeemed.
        uint256 vTokenBefore = params.collateralMarket.balanceOf(address(this));

        // The Venus Liquidator checks borrower restrictions against this Executor address.
        _safeApprove(debtToken, address(liquidator), params.repayAmount);
        liquidator.liquidateBorrow(
            address(params.debtMarket),
            params.borrower,
            params.repayAmount,
            params.collateralMarket
        );
        _safeApprove(debtToken, address(liquidator), 0);

        // A close-factor/debt mismatch must not leave borrowed principal inside the Liquidator.
        if (IERC20CoreExecutor(debtToken).balanceOf(address(this)) != startingDebtBalance) {
            revert LiquidationRepayMismatch();
        }
        uint256 borrowerDebtAfter = params.debtMarket.borrowBalanceCurrent(params.borrower);
        if (borrowerDebtAfter != startingBorrowerDebt - params.repayAmount) {
            revert LiquidationRepayMismatch();
        }

        // Measure the actual vToken balance delta; never redeem pre-existing inventory.
        uint256 vTokenAfter = params.collateralMarket.balanceOf(address(this));
        uint256 seizedVTokens = vTokenAfter - vTokenBefore;
        if (seizedVTokens == 0) revert NoCollateralSeized();

        uint256 collateralBefore = IERC20CoreExecutor(collateralToken).balanceOf(address(this));
        uint256 redeemError = params.collateralMarket.redeem(seizedVTokens);
        if (redeemError != 0) revert CollateralRedeemFailed(redeemError);
        uint256 collateralAfter = IERC20CoreExecutor(collateralToken).balanceOf(address(this));
        if (collateralAfter <= collateralBefore) revert NoCollateralUnderlyingReceived();
        uint256 collateralOut = collateralAfter - collateralBefore;

        uint256 debtBeforeSwap = IERC20CoreExecutor(debtToken).balanceOf(address(this));
        _safeApprove(collateralToken, params.router, collateralOut);
        IV2RouterCoreExecutor(params.router).swapExactTokensForTokens(
            collateralOut,
            params.amountOutMin,
            params.path,
            address(this),
            params.deadline
        );
        _safeApprove(collateralToken, params.router, 0);
        uint256 debtAfterSwap = IERC20CoreExecutor(debtToken).balanceOf(address(this));
        if (debtAfterSwap < debtBeforeSwap) revert InsufficientSwapProceeds(0, params.amountOutMin);
        uint256 swapProceeds = debtAfterSwap - debtBeforeSwap;

        uint256 repayAmount = amounts[0] + premiums[0];
        uint256 requiredSwapProceeds = repayAmount + params.minProfit;
        if (swapProceeds < requiredSwapProceeds) {
            revert InsufficientSwapProceeds(swapProceeds, requiredSwapProceeds);
        }

        _safeApprove(debtToken, address(params.flashLoanMarket), repayAmount);
        repayAmounts = new uint256[](1);
        repayAmounts[0] = repayAmount;

        callbackPremium = premiums[0];
        callbackSeizedVTokens = seizedVTokens;
        callbackCollateralOut = collateralOut;
        callbackSwapProceeds = swapProceeds;
        callbackConsumed = true;
        return (true, repayAmounts);
    }

    /// @notice Withdraw recovered tokens or profits. Only owner can sweep.
    function sweep(address token, address to, uint256 amount) external onlyOwner {
        if (flashActive || token == address(0) || to == address(0)) revert InvalidAddress();
        _safeTransfer(token, to, amount);
    }

    function _safeApprove(address token, address spender, uint256 amount) private {
        _callOptionalBool(token, abi.encodeWithSelector(IERC20CoreExecutor.approve.selector, spender, 0));
        if (amount != 0) {
            _callOptionalBool(token, abi.encodeWithSelector(IERC20CoreExecutor.approve.selector, spender, amount));
        }
    }

    function _safeTransfer(address token, address to, uint256 amount) private {
        _callOptionalBool(token, abi.encodeWithSelector(IERC20CoreExecutor.transfer.selector, to, amount));
    }

    function _callOptionalBool(address token, bytes memory data) private {
        (bool ok, bytes memory result) = token.call(data);
        if (!ok || (result.length != 0 && !abi.decode(result, (bool)))) {
            bytes4 sig;
            assembly {
                sig := mload(add(data, 32))
            }
            revert TokenCallFailed(token, sig);
        }
    }
}
