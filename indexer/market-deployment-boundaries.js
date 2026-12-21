// Verified BNB Core market deployment boundaries from the read-only
// Venus market discovery artifact, pinned at block 140460039 on chain 56.
// Each boundary was verified by eth_getCode at deploymentBlock and at
// deploymentBlock - 1. Refresh this manifest when Comptroller markets change.
export const MARKET_DEPLOYMENT_VERIFIED_AT_BLOCK = 140460039;
export const MARKET_DEPLOYMENT_BLOCKS = Object.freeze({
  "0xeca88125a5adbe82614ffc12d0db554e2e2867c8": 2472670,
  "0xfd5840cd36d94d7229439859c0112a4185bc0255": 2472804,
  "0x95c78222b3d6e262426483d42cfa53685a67ab9d": 2472859,
  "0x2ff3d0f6990a40261c66e1ff2017acbc282eb6d0": 2472901,
  "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d": 2472959,
  "0xa07c5b74c9b40447a954e1466938b865b6bbea36": 2473058,
  "0x882c173bc7ff3b7786ca16dfed3dfffb9ee7847b": 2795150,
  "0xf508fcd89b8bd15579dc79a6827cb4686a3592c8": 2795451,
  "0x57a5297f2cb2c0aac9d554660acd6d385ab50c6b": 2795531,
  "0xb248a295732e0225acd3337607cc01068e3b9c10": 2795586,
  "0x5f0388ebc2b94fa8e123f404b79ccf5f40b29176": 3081065,
  "0x1610bc33319e9398de5f57b33a5b184c806ad217": 3081164,
  "0x650b940a1033b8a1b1873f78730fcfc73ec11f1f": 3081198,
  "0x334b3ecb4dca3593bccc3c7ebd1a1c1d1780fbf1": 3744996,
  "0xf91d58b5ae142dacc749f58a49fcbac340cb0343": 3745901,
  "0x972207a639cc1b374b893cc33fa251b55ceb7c07": 3883997,
  "0xebd0070237a0713e8d94fef1b728d3d993d290ef": 3966503,
  "0x9a0af7fdb2065ce470d72664de73cae409da28ec": 4976416,
  "0xec3422ef92b2fb59e84c8b02ba73f1fe84ed8d71": 6773712,
  "0x5c9476fcd6a4f9a3654139721c949c2233bbbbc8": 8996895,
  "0x86ac3974e2bd0d60825230fa6f355ff11409df5c": 9505961,
  "0x26da28954763b92139ed49283625cecaf52c6f94": 10562515,
  "0x08ceb3f4a7ed3500ca0982bcd0fc7816688084c3": 10865315,
  "0x61edcfe8dd6ba3c891cb9bec2dc7657b3b422e93": 12766328,
  "0x78366446547d062f45b4c0f320cdaa6d710d87bb": 15924952,
  "0xb91a659e88b51474767cd97ef3196a3e7cedd2c8": 15925110,
  "0xc5d3466aa484b040ee977073fcf337f2c00071c1": 25864042,
  "0xbf762cd5991ca1dcddac9ae5c638f5b5dc3bee6e": 29078439,
  "0x6cfdec747f37daf3b87a35a1d9c8ad3063a1a8a0": 29118825,
  "0x27ff564707786720c71a2e5c1490a63266683612": 33048445,
  "0xc4ef4229fec74ccfe17b2bdef7715fac740ba0ba": 34548156,
  "0x4d41a36d04d97785bcea57b057c412b278e6edcc": 43167710,
  "0xf841cb62c19fcd4ff5cd0aab5939f3140baac3ea": 43338544,
  "0x86e06eafa6a1ea631eab51de500e3d474933739f": 46136899,
  "0xbf515ba4d1b52ffdceabf20d31d705ce789f2cec": 46332773,
  "0x689e0dab47ab16bcae87ec18491692bf621dc6ab": 47809267,
  "0x9e4e5fed5ac5b9f732d0d850a615206330bf1866": 48318088,
  "0x699658323d58ee25c69f1a29d476946ab011bd18": 48318118,
  "0x74ca6930108f775cc667894eea33843e691680d7": 48318131,
  "0x0c1da220d301155b87318b90692da8dc43b67340": 48789223,
  "0xd804de60afd05ee6b89aab5d152258fd461b07d5": 50569814,
  "0xcc1db43a06d97f736c7b045aedd03c6707c09bdf": 51376303,
  "0x6bca74586218db34cdb402295796b79663d816e9": 60894639,
  "0x6d0cdb3355c93a0cd20071abbb3622731a95c73e": 62515207,
  "0x89c910eb8c90df818b4649b508ba22130dc73adc": 63797264,
  "0x3d5e269787d562b74acc55f18bd26c5d09fa245e": 74251432,
  "0x6d3bd68e90b42615cb5abf4b8de92b154adc435e": 74611488,
  "0x92e6ea74a1a3047dabf4186405a21c7d63a0612a": 82141699,
  "0x97421799419eb782628e73e7220d8e0a207469a3": 103173489,
  "0xeb8ca841cbe1bc4832a10b15c7dab1081edad371": 103173495,
  "0xc36dfacc7a125859c106f29b9f2d874ccf29a55a": 104560067,
  "0x3e281461efb3d53ec20db207674373ed8ef3bba9": 109905837,
  "0xc0768948e668b7bacff8b4bd1babe0ed2b512d3c": 117775642,
  "0xb1ab0399766997c5d66a30b2f2055277b7fa5d6c": 117775648,
  "0x80a5694441810d2b871beed644b6d16d113ce06e": 117775653
});

export function getActiveMarkets(markets, throughBlock) {
  if (!Array.isArray(markets) || !Number.isSafeInteger(throughBlock) || throughBlock < 0) {
    throw new Error("A market list and a valid historical block are required");
  }
  const missing = markets.filter(m =>
    !m || typeof m.address !== "string" ||
    !Number.isSafeInteger(MARKET_DEPLOYMENT_BLOCKS[m.address.toLowerCase()])
  );
  if (missing.length) {
    throw new Error("Verified deployment boundary manifest is missing " + missing.length + " current Comptroller markets");
  }
  return markets.filter(m => MARKET_DEPLOYMENT_BLOCKS[m.address.toLowerCase()] <= throughBlock);
}

export function isMarketContractAddress(address) {
  return typeof address === "string" &&
    Object.prototype.hasOwnProperty.call(MARKET_DEPLOYMENT_BLOCKS, address.toLowerCase());
}
