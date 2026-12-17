// Read-only BNB Core market configuration reader.
// Every eth_call is pinned to the same explicit block. Market discovery is external;
// this module independently verifies live Diamond routes and decodes on-chain state.
import { venusLiquidatorSelector as selector, venusKeccak256Hex, VENUS_LIQUIDATOR_ADDRESSES } from "./venus-liquidator-verifier.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const ZERO = "0x0000000000000000000000000000000000000000";
const WAD = 10n ** 18n;
const SIG = Object.freeze({
  facetAddress: "0xcdffacc6",
  markets: selector("markets(address)"),
  liquidateCalculateSeizeTokensBorrower: selector("liquidateCalculateSeizeTokens(address,address,address,uint256)"),
  liquidateBorrowAllowed: selector("liquidateBorrowAllowed(address,address,address,address,uint256)"),
  executeFlashLoan: selector("executeFlashLoan(address,address,address[],uint256[],bytes)"),
  isFlashLoanEnabled: selector("isFlashLoanEnabled()"),
  flashLoanFeeMantissa: selector("flashLoanFeeMantissa()"),
  flashLoanProtocolShareMantissa: selector("flashLoanProtocolShareMantissa()"),
  getCash: selector("getCash()"),
  getAccountLiquidity: selector("getAccountLiquidity(address)"),
  getAssetsIn: selector("getAssetsIn(address)"),
  getAllMarkets: selector("getAllMarkets()"),
  underlying: selector("underlying()"),
  closeFactorMantissa: selector("closeFactorMantissa()"),
  oracle: selector("oracle()"),
  getEffectiveLiquidationIncentive: selector("getEffectiveLiquidationIncentive(address,address)"),
  actionPaused: selector("actionPaused(address,uint8)"),
  getUnderlyingPrice: selector("getUnderlyingPrice(address)")
});
const encodeUint = value => BigInt(value).toString(16).padStart(64,"0");
const addr = value => {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error("Invalid address");
  return value.toLowerCase();
};
const encodeAddress = value => addr(value).slice(2).padStart(64,"0");
function decodeWords(data, minWords=1) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data)) throw new Error("Malformed ABI data");
  const body=data.slice(2);
  if (body.length%64!==0 || body.length/64<minWords) throw new Error("Truncated ABI data");
  const words=body.match(/.{64}/g);
  return words.map(x=>BigInt("0x"+x));
}
function decodeAddress(data) {
  const n=decodeWords(data)[0];
  if (n >= 1n<<160n) throw new Error("Malformed address return word");
  return "0x"+n.toString(16).padStart(40,"0");
}
function decodeBool(word,label) {
  if(word!==0n && word!==1n) throw new Error("Malformed boolean: "+label);
  return word===1n;
}
async function rpcCall(rpc,method,params) {
  const result=await rpc(method,params);
  if(result===null || result===undefined) throw new Error(method+" returned null");
  return result;
}
async function codeAt(rpc,address,blockTag) {
  const code=await rpcCall(rpc,"eth_getCode",[address,blockTag]);
  if(typeof code!=="string" || !/^0x[0-9a-fA-F]*$/.test(code) || code==="0x") throw new Error("No contract code at "+address);
}
async function call(rpc,to,data,blockTag) {
  return rpcCall(rpc,"eth_call",[{to,data},blockTag]);
}
async function route(rpc,unitroller,appSelector,blockTag) {
  const result=await call(rpc,unitroller,SIG.facetAddress+appSelector.slice(2).padEnd(64,"0"),blockTag);
  const facet=decodeAddress(result);
  if(facet===ZERO) return null;
  await codeAt(rpc,facet,blockTag);
  return facet;
}
async function readMarket(rpc,unitroller,market,blockTag) {
  const words=decodeWords(await call(rpc,unitroller,SIG.markets+encodeAddress(market),blockTag),7);
  return {
    isListed:decodeBool(words[0],"markets.isListed"),
    collateralFactorMantissa:words[1].toString(),
    isVenus:decodeBool(words[2],"markets.isVenus"),
    liquidationThresholdMantissa:words[3].toString(),
    liquidationIncentiveMantissa:words[4].toString(),
    poolId:words[5].toString(),
    isBorrowAllowed:decodeBool(words[6],"markets.isBorrowAllowed")
  };
}

/**
 * Checks live selector routes, market configs and (when available) borrower liquidity,
 * close factor, effective incentive and oracle price. API metadata is not accepted here.
 */
export async function inspectVenusCoreMarkets({
  rpc, marketAddresses, blockTag, borrower, unitroller=UNITROLLER
}) {
  if(typeof rpc!=="function") throw new Error("RPC function is required");
  if(!/^0x[0-9a-fA-F]+$/.test(blockTag||"")) throw new Error("A fixed hexadecimal blockTag is required");
  addr(unitroller);
  if(!Array.isArray(marketAddresses) || marketAddresses.length===0 || marketAddresses.length>200) {
    throw new Error("Provide 1-200 market addresses for on-chain verification");
  }
  const markets=[...new Set(marketAddresses.map(addr))];
  if(borrower!==undefined) addr(borrower);
  const chain=await rpcCall(rpc,"eth_chainId",[]);
  if(typeof chain!=="string" || !/^0x[0-9a-fA-F]+$/.test(chain) || BigInt(chain)!==56n) {
    throw new Error("RPC is not BNB Chain 56");
  }
  await codeAt(rpc,unitroller,blockTag);
  const routeStatus={};
  const routeSpecs=[
    ["markets",SIG.markets,true],
    ["liquidateCalculateSeizeTokensBorrower",SIG.liquidateCalculateSeizeTokensBorrower,true],
    ["liquidateBorrowAllowed",SIG.liquidateBorrowAllowed,false],
    ["executeFlashLoan",SIG.executeFlashLoan,false],
    ["getAccountLiquidity",SIG.getAccountLiquidity,false],
    ["getAssetsIn",SIG.getAssetsIn,false],
    ["getEffectiveLiquidationIncentive",SIG.getEffectiveLiquidationIncentive,false],
    ["actionPaused",SIG.actionPaused,false],
  ];
  for(const [name,sel,required] of routeSpecs) {
    const facet=await route(rpc,unitroller,sel,blockTag);
    routeStatus[name]={selector:sel,facet,available:facet!==null,required};
    if(required && !facet) throw new Error("Required live selector is not routed: "+name+" "+sel);
  }

  // Venus source storage sequence: UnitrollerAdminStorage slots 0-3,
  // then ComptrollerV1Storage.oracle at slot 4 and closeFactorMantissa at slot 5.
  // Confirm the active implementation pointer and contract code before trusting these reads.
  const storageWord=async (address,slot)=>{
    const raw=await rpcCall(rpc,"eth_getStorageAt",[address,slot,blockTag]);
    return decodeWords(raw)[0];
  };
  const mappingStorageSlot=(keyWord,slot)=>venusKeccak256Hex("0x"+keyWord+encodeUint(slot));
  const implementationWord=await storageWord(unitroller,"0x"+"0".repeat(63)+"2");
  const comptrollerImplementation="0x"+implementationWord.toString(16).padStart(40,"0");
  if(comptrollerImplementation===ZERO) throw new Error("Unitroller comptrollerImplementation storage slot is zero");
  await codeAt(rpc,comptrollerImplementation,blockTag);

  const liquidatorContractWord=await storageWord(unitroller,"0x"+"0".repeat(62)+"25");
  const liquidatorContract="0x"+liquidatorContractWord.toString(16).padStart(40,"0");
  if(liquidatorContract!==VENUS_LIQUIDATOR_ADDRESSES.liquidator.toLowerCase()) {
    throw new Error("Comptroller liquidatorContract does not match the verified BNB Core Liquidator proxy: "+liquidatorContract);
  }

  const oracleWord=await storageWord(unitroller,"0x"+"0".repeat(63)+"4");
  const oracleAddress="0x"+oracleWord.toString(16).padStart(40,"0");
  if(oracleAddress===ZERO) throw new Error("Comptroller oracle storage slot is zero");
  await codeAt(rpc,oracleAddress,blockTag);

  const closeFactorValue=await storageWord(unitroller,"0x"+"0".repeat(63)+"5");
  if(closeFactorValue===0n || closeFactorValue>WAD) throw new Error("Stored closeFactorMantissa is outside (0,1e18]");
  const closeFactorMantissa=closeFactorValue.toString();

  const protocolPauseWord=await storageWord(unitroller,"0x"+"0".repeat(62)+"18");
  const protocolPaused=decodeBool((protocolPauseWord>>16n)&0xffn,"protocolPaused storage slot 24 offset 2");
  const flashLoanPauseWord=await storageWord(unitroller,"0x"+"0".repeat(62)+"39");
  const flashLoanPaused=decodeBool(flashLoanPauseWord&0xffn,"flashLoanPaused storage slot 57 offset 0");
  const authorizedFlashLoanSlot=mappingStorageSlot(encodeAddress(liquidatorContract),56n);
  const authorizedFlashLoan=decodeBool(await storageWord(unitroller,authorizedFlashLoanSlot),"authorizedFlashLoan mapping");

  const oraclePrices={};
  const flashLoanMarkets={};
  for(const market of markets) {
    try {
      const price=decodeWords(await call(rpc,oracleAddress,SIG.getUnderlyingPrice+encodeAddress(market),blockTag))[0];
      oraclePrices[market]=price===0n
        ? {status:"zero_price",raw:"0"}
        : {status:"ok",raw:price.toString()};
    } catch(error) {
      oraclePrices[market]={status:"read_error",error:String(error).slice(0,240)};
    }
  }

  // The PolicyFacet hook is also probed directly. Some deployments may expose a
  // compatibility path without a Diamond loupe route; a successful zero-repay
  // read should return a protocol error code, not execute a state change.
  let liquidationPolicyProbe={status:"not_checked"};
  try {
    const probeBorrower="0x0000000000000000000000000000000000000001";
    const probeMarket=markets[0];
    const probeData=SIG.liquidateBorrowAllowed+
      encodeAddress(probeMarket)+encodeAddress(probeMarket)+
      encodeAddress(liquidatorContract)+encodeAddress(probeBorrower)+encodeUint(0n);
    const probeResult=decodeWords(await call(rpc,unitroller,probeData,blockTag))[0];
    liquidationPolicyProbe={
      status:"callable",
      selector:SIG.liquidateBorrowAllowed,
      selectorRouted:routeStatus.liquidateBorrowAllowed.available,
      returnedErrorCode:probeResult.toString(),
      probeRepayRaw:"0",
      note:"Zero-repay eth_call probe only; not a borrower eligibility result."
    };
  } catch(error) {
    liquidationPolicyProbe={
      status:"call_failed",
      selector:SIG.liquidateBorrowAllowed,
      selectorRouted:routeStatus.liquidateBorrowAllowed.available,
      error:String(error).slice(0,300)
    };
  }

  const marketConfigs={};
  const liquidationPause={};
  const seizePause={};
  const redeemPause={};
  const forcedLiquidation={};
  for(const market of markets) {
    marketConfigs[market]=await readMarket(rpc,unitroller,market,blockTag);
    const readFlashField=async (signature,decode,label)=>{
      try { return decode(await call(rpc,market,signature,blockTag)); }
      catch(error) { return {status:"read_error",error:String(error).slice(0,180),label}; }
    };
    flashLoanMarkets[market]={
      enabled:await readFlashField(SIG.isFlashLoanEnabled,data=>decodeBool(decodeWords(data)[0],"isFlashLoanEnabled"),"isFlashLoanEnabled"),
      feeMantissa:await readFlashField(SIG.flashLoanFeeMantissa,data=>decodeWords(data)[0].toString(),"flashLoanFeeMantissa"),
      protocolShareMantissa:await readFlashField(SIG.flashLoanProtocolShareMantissa,data=>decodeWords(data)[0].toString(),"flashLoanProtocolShareMantissa"),
      cashRaw:await readFlashField(SIG.getCash,data=>decodeWords(data)[0].toString(),"getCash")
    };
    try {
      const marketFlagSlot=mappingStorageSlot(encodeAddress(market),45n);
      const forced=await storageWord(unitroller,marketFlagSlot);
      forcedLiquidation[market]={marketWide:decodeBool(forced,"isForcedLiquidationEnabled storage mapping")};
    } catch(error) {
      forcedLiquidation[market]={status:"market_flag_read_error",error:String(error).slice(0,240)};
    }
    if(routeStatus.actionPaused.available) {
      try {
        const paused=decodeWords(await call(rpc,unitroller,
          SIG.actionPaused+encodeAddress(market)+encodeUint(5n),blockTag))[0];
        liquidationPause[market]=decodeBool(paused,"actionPaused(LIQUIDATE)");
        const seizePaused=decodeWords(await call(rpc,unitroller,
          SIG.actionPaused+encodeAddress(market)+encodeUint(4n),blockTag))[0];
        seizePause[market]=decodeBool(seizePaused,"actionPaused(SEIZE)");
        const redeemPaused=decodeWords(await call(rpc,unitroller,
          SIG.actionPaused+encodeAddress(market)+encodeUint(1n),blockTag))[0];
        redeemPause[market]=decodeBool(redeemPaused,"actionPaused(REDEEM)");
      } catch(error) {
        liquidationPause[market]={status:"read_error",error:String(error).slice(0,240)};
        seizePause[market]={status:"read_error",error:String(error).slice(0,240)};
        redeemPause[market]={status:"read_error",error:String(error).slice(0,240)};
      }
    } else {
      liquidationPause[market]={status:"selector_unavailable"};
      seizePause[market]={status:"selector_unavailable"};
      redeemPause[market]={status:"selector_unavailable"};
    }
  }

  let accountLiquidity=null;
  let enteredMarkets=null;
  let effectiveIncentives=null;
  if(borrower!==undefined) {
    if(routeStatus.getAccountLiquidity.available) {
      const w=decodeWords(await call(rpc,unitroller,SIG.getAccountLiquidity+encodeAddress(borrower),blockTag),3);
      accountLiquidity={
        errorCode:w[0].toString(),
        liquidityRaw:w[1].toString(),
        shortfallRaw:w[2].toString(),
        shortfallDetected:w[0]===0n && w[2]>0n
      };
      if(w[0]!==0n) throw new Error("getAccountLiquidity returned error "+w[0]);
    }
    if(routeStatus.getAssetsIn.available) {
      const data=await call(rpc,unitroller,SIG.getAssetsIn+encodeAddress(borrower),blockTag);
      const w=decodeWords(data);
      const offset=Number(w[0]/32n);
      const length=Number(w[offset]);
      if(!Number.isSafeInteger(length)||length>256) throw new Error("Invalid getAssetsIn array length");
      const body=decodeWords(data,offset+1+length);
      enteredMarkets=body.slice(offset+1,offset+1+length).map(n=>{
        if(n>=1n<<160n) throw new Error("Invalid entered-market address");
        return "0x"+n.toString(16).padStart(40,"0");
      });
    }
    for(const market of markets) {
      try {
        const userBase=mappingStorageSlot(encodeAddress(borrower),50n);
        const userMarketSlot=venusKeccak256Hex("0x"+encodeAddress(market)+userBase.slice(2));
        const forced=await storageWord(unitroller,userMarketSlot);
        const current=forcedLiquidation[market];
        forcedLiquidation[market]={...(current&&typeof current==="object"?current:{}),forUser:decodeBool(forced,"isForcedLiquidationEnabledForUser storage mapping")};
      } catch(error) {
        const current=forcedLiquidation[market];
        forcedLiquidation[market]={...(current&&typeof current==="object"?current:{}),forUserReadError:String(error).slice(0,240)};
      }
    }
    if(routeStatus.getEffectiveLiquidationIncentive.available) {
      effectiveIncentives={};
      for(const market of markets) {
        const n=decodeWords(await call(rpc,unitroller,
          SIG.getEffectiveLiquidationIncentive+encodeAddress(borrower)+encodeAddress(market),blockTag))[0];
        if(n<WAD) throw new Error("Effective liquidation incentive below 1e18 for "+market);
        effectiveIncentives[market]=n.toString();
      }
    }
  }

  const limitations=[
    "Venus API or any supplied market list is discovery metadata only; each address is checked against live on-chain markets(address).",
    "Market listing and risk factors do not prove liquidation eligibility; market pause state, forced-liquidation flags, borrower-specific restrictions, VAI rules and transaction-time state still apply.",
    "getAccountLiquidity is a screening result. It is not a complete per-market debt/collateral valuation or a transaction simulation.",
    "Oracle raw prices are returned unchanged. Correct token-decimal normalization and price freshness/source validation remain required before USD valuation.",
    "Close factor, oracle address, protocol pause and forced-liquidation flags are read from documented inherited Comptroller storage slots because their public getter selectors are not routed by the live Diamond at this block; the active implementation pointer and code are checked first. Mapping keys use Ethereum Keccak-256 over ABI-encoded storage keys.",
    "Liquidation pause is read only if actionPaused(address,uint8) is routed; forced-liquidation flags and protocolPaused are read only when their exact selectors are routed. Missing values remain unknown and must block transaction authorization where relevant.",
    "A missing optional selector is reported as unavailable, never silently inferred from an older ABI.",
    "Venus flash-loan authorization is checked only for the configured Liquidator proxy; a separate executor contract must be independently authorized before using executeFlashLoan.",
    "Flash-loan enablement, fee mantissa, protocol share and cash are read per market; these do not prove that a particular executor is authorized or that enough cash remains at transaction time.",
    "No transactions are signed or submitted."
  ];
  return {
    status:"verified_market_reads",
    chainId:"56",
    unitroller:addr(unitroller),
    blockTag,
    routes:routeStatus,
    comptrollerImplementation,
    liquidatorContract,
    liquidationPolicyProbe,
    storageLayoutEvidence:{oracleSlot:"4",closeFactorMantissaSlot:"5",liquidatorContractSlot:"37",comptrollerLensSlot:"38",protocolPausedSlot:"24 byte offset 2",isForcedLiquidationEnabledMappingSlot:"45",isForcedLiquidationEnabledForUserMappingSlot:"50",source:"UnitrollerAdminStorage + ComptrollerV1Storage through ComptrollerV19Storage in Venus ComptrollerStorage.sol; address+bool packing accounted for"},
    closeFactorMantissa,
    oracleAddress,
    oraclePrices,
    liquidationPause,
    seizePause,
    redeemPause,
    marketConfigs,
    accountLiquidity,
    protocolPaused,
    flashLoan:{
      paused:flashLoanPaused,
      authorizedLiquidatorProxy:authorizedFlashLoan,
      executeFlashLoanRouteAvailable:routeStatus.executeFlashLoan.available,
      status:flashLoanPaused?"paused":authorizedFlashLoan?"liquidator_proxy_authorized":"liquidator_proxy_not_authorized",
      note:"The executeFlashLoan caller must be authorizedFlashLoan; a custom executor needs its own live authorization. The Liquidator proxy authorization check is not a substitute."
    },
    flashLoanMarkets,
    forcedLiquidation,
    enteredMarkets,
    effectiveLiquidationIncentives:effectiveIncentives,
    limitations
  };
}

/**
 * Discover every BNB Core market from the live Unitroller and inspect its
 * flash-loan configuration at one pinned block. This is intentionally separate
 * from getAssetsIn(account), which only returns markets entered by that account.
 */
export async function inspectVenusFlashLoanSources({rpc,blockTag,unitroller=UNITROLLER}) {
  if(typeof rpc!=="function") throw new Error("RPC function is required");
  if(!/^0x[0-9a-fA-F]+$/.test(blockTag||"")) throw new Error("A fixed blockTag is required");
  addr(unitroller);
  const chain=await rpcCall(rpc,"eth_chainId",[]);
  if(typeof chain!=="string" || !/^0x[0-9a-fA-F]+$/.test(chain) || BigInt(chain)!==56n) {
    throw new Error("RPC is not BNB Chain 56");
  }
  await codeAt(rpc,unitroller,blockTag);
  const getAllFacet=await route(rpc,unitroller,SIG.getAllMarkets,blockTag);
  if(!getAllFacet) throw new Error("getAllMarkets selector is not routed through the Unitroller");
  const encoded=await call(rpc,unitroller,SIG.getAllMarkets,blockTag);
  const words=decodeWords(encoded,2);
  if(words[0]%32n!==0n) throw new Error("Malformed getAllMarkets ABI offset");
  const offset=Number(words[0]/32n);
  if(!Number.isSafeInteger(offset) || offset<1 || offset>=words.length) throw new Error("Invalid getAllMarkets ABI offset");
  const length=Number(words[offset]);
  if(!Number.isSafeInteger(length) || length<1 || length>200 || offset+1+length>words.length) {
    throw new Error("Invalid Core market count or truncated getAllMarkets response");
  }
  const markets=[];
  const seen=new Set();
  for(const word of words.slice(offset+1,offset+1+length)) {
    if(word===0n || word>=1n<<160n) throw new Error("Invalid zero or out-of-range market address in getAllMarkets");
    const market="0x"+word.toString(16).padStart(40,"0");
    if(seen.has(market)) throw new Error("Duplicate market in getAllMarkets: "+market);
    seen.add(market);
    await codeAt(rpc,market,blockTag);
    markets.push(market);
  }
  const pauseWord=await rpcCall(rpc,"eth_getStorageAt",[unitroller,"0x"+"0".repeat(62)+"39",blockTag]);
  const flashLoanPaused=decodeBool(decodeWords(pauseWord)[0]&0xffn,"flashLoanPaused");
  const sources=[];
  const nativeVToken=VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase();
  const isOptionalMethodRevert=error=>
    /execution reverted|revert(?:ed)?|missing revert data|malformed ABI data|truncated ABI data/i.test(String(error));
  // Bound concurrency to reduce the time spent querying every Core market while
  // avoiding a single burst that would overwhelm public RPC providers.
  for(let offset=0;offset<markets.length;offset+=2) {
    const batch=await Promise.all(markets.slice(offset,offset+2).map(async market=>{
      const item={market,underlying:null,isListed:null,enabled:null,feeMantissa:null,protocolShareMantissa:null,cashRaw:null,status:"unverified"};
      try {
        // vBNB is the native-BNB market and intentionally has no ERC-20 underlying() method.
        item.underlying=market.toLowerCase()===nativeVToken
          ? "native:BNB"
          : decodeAddress(await call(rpc,market,SIG.underlying,blockTag));
        const config=await readMarket(rpc,unitroller,market,blockTag);
        item.isListed=config.isListed;
        const readField=async(signature,decode,label)=>{
          try {
            const value=decode(await call(rpc,market,signature,blockTag));
            item[label+"Status"]="verified";
            return value;
          } catch(error) {
            item[label+"Error"]=String(error).slice(0,200);
            item[label+"Status"]=isOptionalMethodRevert(error)?"unsupported_or_reverted":"rpc_or_decode_error";
            return null;
          }
        };
        const [enabled,feeMantissa,protocolShareMantissa,cashRaw]=await Promise.all([
          readField(SIG.isFlashLoanEnabled,data=>decodeBool(decodeWords(data)[0],"isFlashLoanEnabled"),"enabled"),
          readField(SIG.flashLoanFeeMantissa,data=>decodeWords(data)[0].toString(),"feeMantissa"),
          readField(SIG.flashLoanProtocolShareMantissa,data=>decodeWords(data)[0].toString(),"protocolShareMantissa"),
          readField(SIG.getCash,data=>decodeWords(data)[0].toString(),"cashRaw")
        ]);
        item.enabled=enabled;
        item.feeMantissa=feeMantissa;
        item.protocolShareMantissa=protocolShareMantissa;
        item.cashRaw=cashRaw;
        const capabilityFields=["enabled","feeMantissa","protocolShareMantissa"];
        const capabilityResolved=capabilityFields.every(field=>
          item[field]!==null || item[field+"Status"]==="unsupported_or_reverted");
        const cashResolved=item.cashRaw!==null;
        item.readComplete=Boolean(item.underlying && item.isListed!==null && cashResolved && capabilityResolved);
        item.capabilityStatus=capabilityFields.every(field=>item[field]!==null)
          ?"verified"
          :capabilityResolved?"unsupported_or_reverted":"incomplete";
        item.status=!item.readComplete?"not_usable_or_incomplete":
          !item.isListed?"not_listed":
          item.capabilityStatus!=="verified"?"flash_loan_methods_unsupported_or_reverted":
          item.enabled!==true?"flash_loan_disabled":"verified_flash_source_state";
      } catch(error) {
        item.error=String(error).slice(0,240);
      }
      return item;
    }));
    sources.push(...batch);
  }
  return {
    status:"verified_core_market_discovery",
    chainId:"56",
    unitroller:addr(unitroller),
    blockTag,
    marketCount:markets.length,
    getAllMarketsFacet:getAllFacet,
    flashLoanPaused,
    discoveryComplete:sources.every(source=>source.readComplete===true),
    unsupportedFlashLoanMarkets:sources.filter(source=>source.capabilityStatus==="unsupported_or_reverted").map(source=>source.market),
    incompleteMarketAddresses:sources.filter(source=>source.readComplete!==true).map(source=>source.market),
    sources,
    limitations:[
      "getAllMarkets is the protocol-wide Core market list; getAssetsIn(account) is only the account's entered-market list.",
      "A source is only a diagnostic candidate. A custom executor must be independently authorized and must bind its callback to the selected source market.",
      "Cash, fee, enablement and pause state are pinned-block observations and may change before transaction inclusion."
    ]
  };
}

export const VENUS_CORE_MARKET_SELECTORS=SIG;


/**
 * Verify the custom executor's authorizedFlashLoan mapping entry at one fixed block.
 * This is separate from the Liquidator proxy's authorization; the executor that
 * calls executeFlashLoan must itself be allowlisted.
 */
export async function verifyCoreFlashLoanExecutor({rpc,executor,blockTag,unitroller=UNITROLLER}) {
  if(typeof rpc!=="function") throw new Error("RPC function is required");
  addr(executor);
  addr(unitroller);
  if(!/^0x[0-9a-fA-F]+$/.test(blockTag||"")) throw new Error("A fixed blockTag is required");
  const chain=await rpcCall(rpc,"eth_chainId",[]);
  if(typeof chain!=="string" || !/^0x[0-9a-fA-F]+$/.test(chain) || BigInt(chain)!==56n) {
    throw new Error("RPC is not BNB Chain 56");
  }
  await codeAt(rpc,unitroller,blockTag);
  await codeAt(rpc,executor,blockTag);
  const routeFacet=await route(rpc,unitroller,SIG.executeFlashLoan,blockTag);
  if(!routeFacet) throw new Error("executeFlashLoan selector is not routed");
  const mappingSlot=venusKeccak256Hex("0x"+encodeAddress(executor)+encodeUint(56n));
  const [authorizationWord,pauseWord]=await Promise.all([
    rpcCall(rpc,"eth_getStorageAt",[unitroller,mappingSlot,blockTag]),
    rpcCall(rpc,"eth_getStorageAt",[unitroller,"0x"+"0".repeat(62)+"39",blockTag])
  ]);
  const authorized=decodeBool(decodeWords(authorizationWord)[0],"authorizedFlashLoan executor mapping");
  const flashLoanPaused=decodeBool(decodeWords(pauseWord)[0]&0xffn,"flashLoanPaused");
  return {
    status:"verified",
    chainId:"56",
    blockTag,
    executor:addr(executor),
    authorized,
    flashLoanPaused,
    executeFlashLoanRouteAvailable:true,
    actionable:authorized && !flashLoanPaused
  };
}
