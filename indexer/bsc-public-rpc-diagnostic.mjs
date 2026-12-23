import { EVENT_TOPICS } from "./vtoken-events.js";

const markets = [
  "0x26da28954763b92139ed49283625cecaf52c6f94",
  "0x9a0af7fdb2065ce470d72664de73cae409da28ec",
  "0x5f0388ebc2b94fa8e123f404b79ccf5f40b29176",
  "0x972207a639cc1b374b893cc33fa251b55ceb7c07",
  "0xa07c5b74c9b40447a954e1466938b865b6bbea36",
  "0x882c173bc7ff3b7786ca16dfed3dfffb9ee7847b",
  "0x95c78222b3d6e262426483d42cfa53685a67ab9d",
  "0x86ac3974e2bd0d60825230fa6f355ff11409df5c",
  "0xebd0070237a0713e8d94fef1b728d3d993d290ef",
  "0x334b3ecb4dca3593bccc3c7ebd1a1c1d1780fbf1",
  "0xec3422ef92b2fb59e84c8b02ba73f1fe84ed8d71",
  "0x1610bc33319e9398de5f57b33a5b184c806ad217",
  "0xf508fcd89b8bd15579dc79a6827cb4686a3592c8",
  "0xc4ef4229fec74ccfe17b2bdef7715fac740ba0ba",
  "0xf91d58b5ae142dacc749f58a49fcbac340cb0343",
  "0x650b940a1033b8a1b1873f78730fcfc73ec11f1f",
  "0x57a5297f2cb2c0aac9d554660acd6d385ab50c6b",
  "0xb91a659e88b51474767cd97ef3196a3e7cedd2c8",
  "0x5c9476fcd6a4f9a3654139721c949c2233bbbbc8",
  "0xeb8ca841cbe1bc4832a10b15c7dab1081edad371",
  "0x6d0cdb3355c93a0cd20071abbb3622731a95c73e",
  "0x6d3bd68e90b42615cb5abf4b8de92b154adc435e",
  "0x9e4e5fed5ac5b9f732d0d850a615206330bf1866",
  "0x3e281461efb3d53ec20db207674373ed8ef3bba9",
  "0xbf515ba4d1b52ffdceabf20d31d705ce789f2cec",
  "0xc36dfacc7a125859c106f29b9f2d874ccf29a55a",
  "0x2ff3d0f6990a40261c66e1ff2017acbc282eb6d0",
  "0xf841cb62c19fcd4ff5cd0aab5939f3140baac3ea",
  "0x86e06eafa6a1ea631eab51de500e3d474933739f",
  "0xc5d3466aa484b040ee977073fcf337f2c00071c1",
  "0x61edcfe8dd6ba3c891cb9bec2dc7657b3b422e93",
  "0x97421799419eb782628e73e7220d8e0a207469a3",
  "0xbf762cd5991ca1dcddac9ae5c638f5b5dc3bee6e",
  "0x08ceb3f4a7ed3500ca0982bcd0fc7816688084c3",
  "0x4d41a36d04d97785bcea57b057c412b278e6edcc",
  "0x3d5e269787d562b74acc55f18bd26c5d09fa245e",
  "0x27ff564707786720c71a2e5c1490a63266683612",
  "0x0c1da220d301155b87318b90692da8dc43b67340",
  "0xeca88125a5adbe82614ffc12d0db554e2e2867c8",
  "0xfd5840cd36d94d7229439859c0112a4185bc0255",
  "0x74ca6930108f775cc667894eea33843e691680d7",
  "0x78366446547d062f45b4c0f320cdaa6d710d87bb",
  "0x6cfdec747f37daf3b87a35a1d9c8ad3063a1a8a0",
  "0x6bca74586218db34cdb402295796b79663d816e9",
  "0x92e6ea74a1a3047dabf4186405a21c7d63a0612a",
  "0xb248a295732e0225acd3337607cc01068e3b9c10",
  "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d",
  "0xcc1db43a06d97f736c7b045aedd03c6707c09bdf",
  "0x689e0dab47ab16bcae87ec18491692bf621dc6ab",
  "0x699658323d58ee25c69f1a29d476946ab011bd18",
  "0x89c910eb8c90df818b4649b508ba22130dc73adc",
  "0x80a5694441810d2b871beed644b6d16d113ce06e",
  "0xb1ab0399766997c5d66a30b2f2055277b7fa5d6c",
  "0xc0768948e668b7bacff8b4bd1babe0ed2b512d3c",
  "0xd804de60afd05ee6b89aab5d152258fd461b07d5"
];
const historicalToBlocks = [50000000, 140926402];
const historicalToBlock = historicalToBlocks[0];
const spans = [100, 500, 1000, 2000];
const topics = [Object.values(EVENT_TOPICS).filter(x => x !== "0")];
const providers = [
  ["Pocket", "https://bsc.api.pocket.network"]
];
const hex = n => "0x" + n.toString(16);
async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); } catch { throw new Error(method + " HTTP " + response.status + " non-JSON response"); }
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + body.slice(0, 300));
  if (payload.error) throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 180));
  return payload.result;
}
const results = [];
for (const [name, url] of providers) {
  const item = { provider: name, chainId: null, probes: [] };
  try {
    item.chainId = Number(BigInt(await rpc(url, "eth_chainId", [])));
    if (item.chainId !== 56) throw new Error("wrong chainId " + item.chainId);
    const latestBlock = await rpc(url, "eth_blockNumber", []);
    item.latestBlock = Number(BigInt(latestBlock));
    const code = await rpc(url, "eth_getCode", [markets[0], latestBlock]);
    if (typeof code !== "string" || !/^0x[0-9a-f]+$/i.test(code) || /^0x0*$/i.test(code)) {
      throw new Error("eth_getCode did not confirm runtime code at the reference Venus market");
    }
    item.referenceMarketCodeBytes = (code.length - 2) / 2;
    const runProbe = async (label, addressList, span, toBlock = historicalToBlock) => {
      const started = Date.now();
      try {
        const logs = await rpc(url, "eth_getLogs", [{
          address: addressList, fromBlock: hex(toBlock - span + 1),
          toBlock: hex(toBlock), topics
        }]);
        if (!Array.isArray(logs)) throw new Error("non-array eth_getLogs result");
        item.probes.push({ label, span, addressCount: addressList.length, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
      } catch (error) {
        item.probes.push({ label, span, addressCount: addressList.length, status: "error", detail: String(error?.message || error).slice(0, 300), elapsedMs: Date.now() - started });
      }
    };
    for (const toBlock of historicalToBlocks) {
      for (let offset = 0; offset < markets.length; offset += 10) {
        await runProbe("ten-market-batch-" + (Math.floor(offset / 10) + 1) + "-history-" + toBlock, markets.slice(offset, offset + 10), 500, toBlock);
      }
    }
  } catch (error) {
    item.status = "endpoint_failed";
    item.detail = String(error?.message || error).slice(0, 220);
  }
  results.push(item);
}
console.log(JSON.stringify({
  mode: "bounded-read-only-pocket-bnb-archive-log-range-diagnostic-v2",
  chainId: 56, marketsTested: markets.length, historicalToBlocks, span: 500, marketBatchSize: 10, providersTested: providers.length,
  results, execution: "disabled", persistence: "none",
  note: "At most fifteen sequential read-only JSON-RPC requests. Verifies a market contract with eth_getCode, then probes eth_getLogs without relying on a potentially incompatible Unitroller selector. No D1 writes, deployment, secrets, or transactions."
}, null, 2));
