import test from "node:test";
import assert from "node:assert/strict";
import { linkImmutableRuntime } from "./venus-immutable-runtime.js";

const ast = {
  nodeType: "SourceUnit",
  nodes: [
    { nodeType: "VariableDeclaration", id: 11, name: "comptroller", mutability: "immutable", typeDescriptions: { typeString: "contract IComptroller" } },
    { nodeType: "VariableDeclaration", id: 12, name: "wBNB", mutability: "immutable", typeDescriptions: { typeString: "address" } }
  ]
};
const comptroller = "0x1111111111111111111111111111111111111111";
const wbnb = "0x2222222222222222222222222222222222222222";
const bytecode = "0x" + "00".repeat(96);

test("links every compiler reference using the matching immutable declaration and live value", () => {
  const linked = linkImmutableRuntime({
    bytecode,
    immutableReferences: {
      "11": [{ start: 0, length: 32 }, { start: 64, length: 32 }],
      "12": [{ start: 32, length: 32 }]
    },
    sourceAsts: [ast],
    values: { comptroller, wBNB: wbnb }
  });
  assert.equal(linked.slice(2, 66), comptroller.slice(2).padStart(64, "0"));
  assert.equal(linked.slice(66, 130), wbnb.slice(2).padStart(64, "0"));
  assert.equal(linked.slice(130, 194), comptroller.slice(2).padStart(64, "0"));
});

test("fails closed when a deployed immutable value is missing", () => {
  assert.throws(() => linkImmutableRuntime({
    bytecode,
    immutableReferences: { "11": [{ start: 0, length: 32 }] },
    sourceAsts: [ast],
    values: {}
  }), /Missing deployed immutable values: comptroller/);
});

test("fails closed for unknown AST ids and malformed reference spans", () => {
  assert.throws(() => linkImmutableRuntime({
    bytecode,
    immutableReferences: { "99": [{ start: 0, length: 32 }] },
    sourceAsts: [ast],
    values: { comptroller }
  }), /No immutable declaration/);
  assert.throws(() => linkImmutableRuntime({
    bytecode,
    immutableReferences: { "11": [{ start: 0, length: 20 }] },
    sourceAsts: [ast],
    values: { comptroller }
  }), /Unsupported immutable reference span/);
});
