const MASK_64 = (1n << 64n) - 1n;
const ROT = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14
];
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];

function rotateLeft64(value, shift) {
  if (shift === 0) return value & MASK_64;
  const n = BigInt(shift);
  return ((value << n) | (value >> (64n - n))) & MASK_64;
}
function keccakPermutation(state) {
  for (const rc of RC) {
    const c = new Array(5), d = new Array(5);
    for (let x = 0; x < 5; x++) {
      c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ rotateLeft64(c[(x + 1) % 5], 1);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) state[x + 5 * y] ^= d[x];
    const b = new Array(25).fill(0n);
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        const index = x + 5 * y;
        const nx = y;
        const ny = (2 * x + 3 * y) % 5;
        b[nx + 5 * ny] = rotateLeft64(state[index], ROT[index]);
      }
    }
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] = b[x + 5 * y] ^
          ((~b[(x + 1) % 5 + 5 * y]) & b[(x + 2) % 5 + 5 * y]);
      }
    }
    state[0] ^= rc;
  }
}
function keccak256Bytes(inputBytes) {
  const bytes = [...inputBytes];
  const rate = 136;
  bytes.push(0x01);
  while (bytes.length % rate !== rate - 1) bytes.push(0);
  bytes.push(0x80);
  const state = new Array(25).fill(0n);
  for (let offset = 0; offset < bytes.length; offset += rate) {
    for (let i = 0; i < rate; i++) {
      state[Math.floor(i / 8)] ^= BigInt(bytes[offset + i]) << BigInt((i % 8) * 8);
    }
    keccakPermutation(state);
  }
  let output = "";
  for (let i = 0; i < 32; i++) {
    const byte = Number((state[Math.floor(i / 8)] >> BigInt((i % 8) * 8)) & 0xffn);
    output += byte.toString(16).padStart(2, "0");
  }
  return "0x" + output;
}
function keccak256(input) {
  return keccak256Bytes(Array.from(new TextEncoder().encode(input)));
}
export function venusKeccak256Hex(hex) {
  if (typeof hex !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    throw new Error("Expected even-length 0x-prefixed hex bytes");
  }
  const body=hex.slice(2);
  const bytes=[];
  for(let i=0;i<body.length;i+=2) bytes.push(Number.parseInt(body.slice(i,i+2),16));
  return keccak256Bytes(bytes);
}
