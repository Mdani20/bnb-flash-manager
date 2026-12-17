import test from "node:test";
import assert from "node:assert/strict";
import {
  findContractDeploymentBlock,
  discoverMarketDeploymentBlocks
} from "./market-start-blocks.js";

const address = "0x1111111111111111111111111111111111111111";

test("binary search finds and verifies the first code-bearing block", async () => {
  const calls = [];
  const rpc = async (method, [target, blockTag]) => {
    assert.equal(method, "eth_getCode");
    assert.equal(target, address);
    const block = Number(BigInt(blockTag));
    calls.push(block);
    return block >= 37 ? "0x60016000" : "0x";
  };
  const result = await findContractDeploymentBlock({ rpc, address, latestBlock: 100 });
  assert.equal(result.deploymentBlock, 37);
  assert.equal(result.verificationBlock, 100);
  assert.equal(result.codeAtDeployment, true);
  assert.equal(result.previousBlockHasCode, false);
  assert.ok(calls.length <= 10);
});

test("rejects an address without code at the pinned verification block", async () => {
  const rpc = async () => "0x";
  await assert.rejects(
    findContractDeploymentBlock({ rpc, address, latestBlock: 100 }),
    /No runtime code/
  );
});

test("rejects malformed RPC code responses", async () => {
  const rpc = async () => "not-hex";
  await assert.rejects(
    findContractDeploymentBlock({ rpc, address, latestBlock: 10 }),
    /Malformed eth_getCode/
  );
});

test("deduplicates markets and preserves metadata in bounded discovery", async () => {
  const rpc = async (_method, [_address, blockTag]) =>
    Number(BigInt(blockTag)) >= 12 ? "0x6001" : "0x";
  const markets = [
    { address, symbol: "vTEST" },
    { address: address.toUpperCase().replace("0X", "0x"), symbol: "duplicate" }
  ];
  const result = await discoverMarketDeploymentBlocks({
    rpc, markets, latestBlock: 20, concurrency: 2
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].address, address);
  assert.equal(result[0].deploymentBlock, 12);
});

test("rejects unsafe concurrency and invalid addresses", async () => {
  await assert.rejects(
    discoverMarketDeploymentBlocks({
      rpc: async () => "0x6001",
      markets: [{ address: "0x1234" }],
      latestBlock: 10
    }),
    /invalid address/
  );
  await assert.rejects(
    discoverMarketDeploymentBlocks({
      rpc: async () => "0x6001",
      markets: [{ address }],
      latestBlock: 10,
      concurrency: 9
    }),
    /Concurrency/
  );
});

test("runs market boundary discovery with a bounded two-request worker pool", async () => {
  let active = 0;
  let peak = 0;
  const rpc = async (_method, [_address, blockTag]) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 5));
    active--;
    return Number(BigInt(blockTag)) >= 8 ? "0x6001" : "0x";
  };
  const markets = [1, 2, 3, 4].map(n => ({
    address: "0x" + String(n).padStart(40, "0"),
    symbol: "v" + n
  }));
  const result = await discoverMarketDeploymentBlocks({
    rpc, markets, latestBlock: 16, concurrency: 2
  });
  assert.equal(result.length, 4);
  assert.equal(peak, 2);
});
