// SPDX-License-Identifier: MIT
pragma solidity 0.8.25;

import {
    PancakeV2FlashSwapExecutor,
    IPancakeV2FactoryFlash,
    IPancakeV2PairFlash
} from "../contracts/PancakeV2FlashSwapExecutor.sol";
import {
    IVTokenCoreExecutor,
    IComptrollerCoreExecutor,
    ILiquidatorCoreExecutor
} from "../contracts/VenusCoreFlashExecutor.sol";

interface IERC20Test {
    function balanceOf(address) external view returns (uint256);
    function transfer(address,uint256) external returns (bool);
    function transferFrom(address,address,uint256) external returns (bool);
}

contract FlashMockToken {
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to,uint256 amount) external { balanceOf[to]+=amount; }
    function approve(address spender,uint256 amount) external returns(bool){allowance[msg.sender][spender]=amount;return true;}
    function transfer(address to,uint256 amount) external returns(bool){
        require(balanceOf[msg.sender]>=amount,"BALANCE");
        balanceOf[msg.sender]-=amount; balanceOf[to]+=amount; return true;
    }
    function transferFrom(address from,address to,uint256 amount) external returns(bool){
        uint256 a=allowance[from][msg.sender]; require(a>=amount,"ALLOWANCE");
        require(balanceOf[from]>=amount,"BALANCE");
        if(a!=type(uint256).max) allowance[from][msg.sender]=a-amount;
        balanceOf[from]-=amount; balanceOf[to]+=amount; return true;
    }
}

contract FlashMockComptroller is IComptrollerCoreExecutor {
    mapping(address=>bool) private listed;
    uint256 public seizeTokens=100;
    uint256 public seizeError;
    function setListed(address m,bool v) external {listed[m]=v;}
    function setSeize(uint256 amount,uint256 err) external {seizeTokens=amount;seizeError=err;}
    function markets(address m) external view override returns(bool,uint256,bool){return(listed[m],0,false);}
    function liquidateCalculateSeizeTokens(address,address,address,uint256) external view override returns(uint256,uint256){
        return(seizeError,seizeTokens);
    }
    function executeFlashLoan(address payable,address payable,IVTokenCoreExecutor[] memory,uint256[] memory,bytes memory) external pure override {revert("UNUSED");}
}

contract FlashMockVToken is IVTokenCoreExecutor {
    address public immutable override underlying;
    address public immutable override comptroller;
    mapping(address=>uint256) public override balanceOf;
    mapping(address=>mapping(address=>uint256)) public override allowance;
    mapping(address=>uint256) public debts;
    constructor(address u,address c){underlying=u;comptroller=c;}
    function approve(address s,uint256 a) external override returns(bool){allowance[msg.sender][s]=a;return true;}
    function transfer(address to,uint256 a) external override returns(bool){require(balanceOf[msg.sender]>=a,"VT_BAL");balanceOf[msg.sender]-=a;balanceOf[to]+=a;return true;}
    function transferFrom(address f,address t,uint256 a) external returns(bool){uint256 x=allowance[f][msg.sender];require(x>=a,"VT_ALLOW");require(balanceOf[f]>=a,"VT_BAL");if(x!=type(uint256).max)allowance[f][msg.sender]=x-a;balanceOf[f]-=a;balanceOf[t]+=a;return true;}
    function borrowBalanceCurrent(address a) external view override returns(uint256){return debts[a];}
    function setDebt(address a,uint256 v) external {debts[a]=v;}
    function setBalance(address a,uint256 v) external {balanceOf[a]=v;}
    function addBalance(address a,uint256 v) external {balanceOf[a]+=v;}
    function reduceDebt(address a,uint256 v) external {require(debts[a]>=v,"DEBT");debts[a]-=v;}
    function redeem(uint256 amount) external override returns(uint256){
        require(balanceOf[msg.sender]>=amount,"REDEEM_BAL");
        balanceOf[msg.sender]-=amount;
        require(FlashMockToken(underlying).transfer(msg.sender,amount),"REDEEM_TRANSFER");
        return 0;
    }
    function isFlashLoanEnabled() external pure override returns(bool){return false;}
}

contract FlashMockLiquidator is ILiquidatorCoreExecutor {
    address public immutable override comptroller;
    mapping(address=>bool) public override liquidationRestricted;
    mapping(address=>mapping(address=>bool)) public override allowedLiquidatorsByAccount;
    FlashMockVToken public debtMarket;
    FlashMockVToken public collateralMarket;
    uint256 public seizureAmount=100;
    uint256 public debtReductionBps=10_000;
    constructor(address c){comptroller=c;}
    function configure(address d,address c) external {debtMarket=FlashMockVToken(d);collateralMarket=FlashMockVToken(c);}
    function setRestricted(address b,bool v) external {liquidationRestricted[b]=v;}
    function setAllowed(address b,address l,bool v) external {allowedLiquidatorsByAccount[b][l]=v;}
    function setLiquidationBehavior(uint256 seized,uint256 reductionBps) external {seizureAmount=seized;debtReductionBps=reductionBps;}
    function liquidateBorrow(address market,address borrower,uint256 amount,IVTokenCoreExecutor collateral) external payable override {
        require(market==address(debtMarket),"MARKET");
        require(!liquidationRestricted[borrower]||allowedLiquidatorsByAccount[borrower][msg.sender],"RESTRICTED");
        require(FlashMockToken(debtMarket.underlying()).transferFrom(msg.sender,address(this),amount),"REPAY");
        debtMarket.reduceDebt(borrower,amount*debtReductionBps/10_000);
        collateralMarket.addBalance(msg.sender,seizureAmount);
        require(address(collateral)==address(collateralMarket),"COLLATERAL");
    }
}

interface IPancakeCallbackTest {
    function pancakeCall(address,uint256,uint256,bytes calldata) external;
}
contract FlashMockPair is IPancakeV2PairFlash {
    address public immutable override factory;
    address public immutable override token0;
    address public immutable override token1;
    constructor(address f,address a,address b){factory=f;token0=a;token1=b;}
    function swap(uint a0,uint a1,address to,bytes calldata data) external override {
        require(data.length>0,"NO_DATA");
        address outToken=a0>0?token0:token1;
        uint amount=a0>0?a0:a1;
        uint beforeBalance=IERC20Test(outToken).balanceOf(address(this));
        require(IERC20Test(outToken).transfer(to,amount),"OUT");
        IPancakeCallbackTest(to).pancakeCall(msg.sender,a0,a1,data);
        uint afterBalance=IERC20Test(outToken).balanceOf(address(this));
        uint received=afterBalance-(beforeBalance-amount);
        uint required=(amount*10_000+9_975-1)/9_975;
        require(received>=required,"PAIR_K");
    }
}
contract FlashMockFactory is IPancakeV2FactoryFlash {
    mapping(bytes32=>address) private pairs;
    function createPair(address a,address b) external returns(address p){
        require(a!=b,"IDENTICAL");
        (address x,address y)=a<b?(a,b):(b,a);
        bytes32 k=keccak256(abi.encode(x,y));
        require(pairs[k]==address(0),"EXISTS");
        p=address(new FlashMockPair(address(this),x,y)); pairs[k]=p;
    }
    function getPair(address a,address b) external view override returns(address){
        (address x,address y)=a<b?(a,b):(b,a);return pairs[keccak256(abi.encode(x,y))];
    }
}
contract FlashMockRouter {
    uint256 public output;
    function setOutput(uint256 v) external {output=v;}
    function swapExactTokensForTokens(uint amountIn,uint minOut,address[] calldata path,address to,uint) external returns(uint[] memory amounts){
        require(output>=minOut,"MIN_OUT");
        require(FlashMockToken(path[0]).transferFrom(msg.sender,address(this),amountIn),"IN");
        require(FlashMockToken(path[path.length-1]).transfer(to,output),"OUT");
        amounts=new uint[](path.length);amounts[0]=amountIn;amounts[path.length-1]=output;
    }
}

contract PancakeV2FlashSwapExecutorIntegrationTest {
    address private constant BORROWER=address(0xB0B);
    FlashMockToken private debt;
    FlashMockToken private collateral;
    FlashMockToken private wbnb;
    FlashMockVToken private vDebt;
    FlashMockVToken private vCollateral;
    FlashMockComptroller private comptroller;
    FlashMockLiquidator private liquidator;
    FlashMockFactory private factory;
    FlashMockRouter private router;
    FlashMockPair private pair;
    PancakeV2FlashSwapExecutor private executor;

    function setUp() public {
        debt=new FlashMockToken(); collateral=new FlashMockToken(); wbnb=new FlashMockToken();
        comptroller=new FlashMockComptroller();
        vDebt=new FlashMockVToken(address(debt),address(comptroller));
        vCollateral=new FlashMockVToken(address(collateral),address(comptroller));
        comptroller.setListed(address(vDebt),true); comptroller.setListed(address(vCollateral),true);
        liquidator=new FlashMockLiquidator(address(comptroller));
        liquidator.configure(address(vDebt),address(vCollateral));
        factory=new FlashMockFactory(); router=new FlashMockRouter();
        pair=FlashMockPair(factory.createPair(address(debt),address(wbnb)));
        executor=new PancakeV2FlashSwapExecutor(address(comptroller),address(liquidator));
        executor.setFactory(address(factory),true);
        executor.setRouter(address(router),true);
        executor.setToken(address(debt),true); executor.setToken(address(collateral),true); executor.setToken(address(wbnb),true);
        vDebt.setDebt(BORROWER,1_000);
        vCollateral.setBalance(BORROWER,1_000);
        collateral.mint(address(vCollateral),10_000);
        debt.mint(address(pair),1_000_000);
        debt.mint(address(router),1_000_000);
        router.setOutput(1_200);
    }

    function _params(uint minOut,uint minProfit) private view returns(PancakeV2FlashSwapExecutor.Params memory p){
        address[] memory path=new address[](3);
        path[0]=address(collateral); path[1]=address(wbnb); path[2]=address(debt);
        p=PancakeV2FlashSwapExecutor.Params({
            borrower: BORROWER,
            debtMarket: IVTokenCoreExecutor(address(vDebt)),
            collateralMarket: IVTokenCoreExecutor(address(vCollateral)),
            pairToken: address(wbnb),
            router: address(router),
            path:path,
            repayAmount:1_000,
            amountOutMin:minOut,
            minProfit:minProfit,
            deadline:block.timestamp+60
        });
    }

    function testSuccessfulFlashSwapLiquidationAndProfit() public {
        executor.flashLiquidate(address(factory),_params(1_100,100));
        require(debt.balanceOf(address(executor))==197,"PROFIT");
        require(vDebt.debts(BORROWER)==0,"BORROWER_DEBT");
        require(debt.balanceOf(address(pair))==1_000_003,"PAIR_REPAID");
        require(vCollateral.balanceOf(address(executor))==0,"VIRTUAL_COLLATERAL");
    }

    function testRejectsInsufficientProfitToRepayPairAndMinimumProfit() public {
        router.setOutput(1_102);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(factory),_params(1_100,100)
        ));
        require(!ok,"MUST_REVERT");
        require(vDebt.debts(BORROWER)==1_000,"ATOMIC_ROLLBACK");
    }

    function testRejectsUntrustedCallbackCaller() public {
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.pancakeCall.selector,address(executor),1_000,0,bytes("")
        ));
        require(!ok,"CALLBACK_MUST_REVERT");
    }

    function testRejectsUnlistedFactory() public {
        FlashMockFactory other=new FlashMockFactory();
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(other),_params(1_100,100)
        ));
        require(!ok,"FACTORY_MUST_REVERT");
    }

    function testRejectsRestrictedBorrowerWithoutExecutorPermission() public {
        liquidator.setRestricted(BORROWER,true);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(factory),_params(1_100,100)
        ));
        require(!ok,"RESTRICTION_MUST_REVERT");
    }

    function testRestrictedBorrowerCanProceedOnlyWhenExecutorIsExplicitlyAllowed() public {
        liquidator.setRestricted(BORROWER,true);
        liquidator.setAllowed(BORROWER,address(executor),true);
        executor.flashLiquidate(address(factory),_params(1_100,100));
        require(debt.balanceOf(address(executor))==197,"ALLOWED_EXECUTOR_PROFIT");
    }

    function testRejectsLiquidatorThatReducesLessDebtThanRequested() public {
        liquidator.setLiquidationBehavior(100,9_000);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(factory),_params(1_100,100)
        ));
        require(!ok,"PARTIAL_DEBT_REDUCTION_MUST_REVERT");
        require(vDebt.debts(BORROWER)==1_000,"PARTIAL_DEBT_ATOMIC_ROLLBACK");
    }

    function testAcceptsNetSeizureBelowGrossPreflightQuoteAfterTreasuryShare() public {
        // Comptroller quote is gross 100 vTokens; model 5 vTokens routed to treasury.
        liquidator.setLiquidationBehavior(95,10_000);
        executor.flashLiquidate(address(factory),_params(1_100,100));
        require(vDebt.debts(BORROWER)==0,"BORROWER_DEBT");
        require(vCollateral.balanceOf(address(executor))==0,"NET_COLLATERAL_REDEEMED");
        require(debt.balanceOf(address(executor))==197,"PROFIT_GATE");
    }

    function testRejectsSeizureAboveGrossVenusPreflightQuote() public {
        liquidator.setLiquidationBehavior(101,10_000);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(factory),_params(1_100,100)
        ));
        require(!ok,"OVER_SEIZURE_MUST_REVERT");
        require(vCollateral.balanceOf(address(executor))==0,"OVER_SEIZURE_ROLLBACK");
    }

    function testRejectsInsufficientCollateralBeforePairSwap() public {
        vCollateral.setBalance(BORROWER,10);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(factory),_params(1_100,100)
        ));
        require(!ok,"COLLATERAL_MUST_REVERT");
    }

    function testRejectsRouterOutputBelowFreshMinimum() public {
        PancakeV2FlashSwapExecutor.Params memory p=_params(1_201,100);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector,address(factory),p));
        require(!ok,"MINIMUM_OUTPUT_MUST_REVERT");
    }

    function testClearsTemporaryTokenApprovalsAfterSuccess() public {
        executor.flashLiquidate(address(factory),_params(1_100,100));
        require(debt.allowance(address(executor),address(liquidator))==0,"LIQUIDATOR_ALLOWANCE");
        require(collateral.allowance(address(executor),address(router))==0,"ROUTER_ALLOWANCE");
    }

    function testRejectsUnapprovedRouter() public {
        FlashMockRouter other=new FlashMockRouter();
        PancakeV2FlashSwapExecutor.Params memory p=_params(1_100,100); p.router=address(other);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector,address(factory),p));
        require(!ok,"ROUTER_MUST_REVERT");
    }

    function testRejectsWrongPairTokenAndPath() public {
        PancakeV2FlashSwapExecutor.Params memory p=_params(1_100,100);
        p.path[1]=address(0x1234);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(executor.flashLiquidate.selector,address(factory),p));
        require(!ok,"PATH_MUST_REVERT");
    }

    function testRejectsSeizeQuoteError() public {
        comptroller.setSeize(100,7);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(factory),_params(1_100,100)
        ));
        require(!ok,"SEIZE_QUOTE_MUST_REVERT");
    }

    function testRejectsFactoryWithoutRegisteredPair() public {
        FlashMockFactory other=new FlashMockFactory();
        executor.setFactory(address(other),true);
        (bool ok,)=address(executor).call(abi.encodeWithSelector(
            executor.flashLiquidate.selector,address(other),_params(1_100,100)
        ));
        require(!ok,"missing pair must revert");
    }
}
