// Canonical Compound/Venus VToken event decoding for BNB Core.
// These event arguments are non-indexed in the VToken ABI; addresses live in data.
export const EVENT_TOPICS = Object.freeze({
  Mint: "0xb4c03061fb5b7fed76389d5af8f2e0ddb09f8c70d1333abbb62582835e10accb",
  Redeem: "0xbd5034ffbd47e4e72a94baa2cdb74c6fad73cb3bcdc13036b72ec8306f5a7646",
  Borrow: "0x13ed6866d4e1ee6da46f845c46d7e54120883d75c5ea9a2dacc1c4ca8984ab80",
  RepayBorrow: "0x1a2a22cb034d26d1854bdc6666a5b91fe25efbbb5dcad3b0355478d6f5c362a1"
});

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^[0-9a-fA-F]{64}$/;
const TOPIC = /^0x[0-9a-fA-F]{64}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
// Mint(address,uint256,uint256) and Redeem(address,uint256,uint256) each encode 3 words.
// Borrow encodes 4 words; RepayBorrow encodes 5.
const EVENT_WORDS = Object.freeze({ Mint: 3, Redeem: 3, Borrow: 4, RepayBorrow: 5 });

export function decodeVTokenEventAccount(log, eventName) {
  if (!EVENT_WORDS[eventName] || typeof log?.data !== "string" || !log.data.startsWith("0x")) return null;
  const body = log.data.slice(2);
  if (body.length !== EVENT_WORDS[eventName] * 64 || !/^[0-9a-fA-F]+$/.test(body)) return null;
  const words = body.match(/.{64}/g) || [];
  // RepayBorrow(address payer,address borrower,...) identifies the borrower in word 1.
  const accountWord = words[eventName === "RepayBorrow" ? 1 : 0];
  if (!WORD.test(accountWord)) return null;
  const account = "0x" + accountWord.slice(-40).toLowerCase();
  // ABI address words must be left-padded with zeroes, not arbitrary high bits.
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(accountWord)) return null;
  return account;
}

export function validateVTokenEventLog(log, eventName) {
  if (!EVENT_WORDS[eventName]) return false;
  if (!ADDRESS.test(String(log?.address || ""))) return false;
  if (!Array.isArray(log?.topics) || log.topics.length !== 1 || !TOPIC.test(String(log.topics[0] || ""))) return false;
  if (String(log.topics[0]).toLowerCase() !== EVENT_TOPICS[eventName]) return false;
  if (!TX_HASH.test(String(log?.transactionHash || ""))) return false;
  try {
    const block = BigInt(log.blockNumber);
    const index = BigInt(log.logIndex);
    if (block < 0n || index < 0n || block > BigInt(Number.MAX_SAFE_INTEGER) || index > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  } catch { return false; }
  return decodeVTokenEventAccount(log, eventName) !== null;
}
