// Canonical Compound/Venus VToken event decoding for BNB Core.
// These event arguments are non-indexed in the VToken ABI; addresses live in data.
export const EVENT_TOPICS = Object.freeze({
  Mint: "0xb4c03061fb5b7fed76389d5af8f2e0ddb09f8c70d1333abbb62582835e10accb",
  Redeem: "0xbd5034ffbd47e4e72a94baa2cdb74c6fad73cb3bcdc13036b72ec8306f5a7646",
  // Legacy vBNB emits the original Compound three-word Mint/Redeem events.
  MintLegacy: "0x4c209b5fc8ad50758f13e2e1088ba56a560dff690a1c6fef26394f4c03821c4f",
  RedeemLegacy: "0xe5b754fb1abb7f01b499791d0b820ae3b6af3424ac1c59768edb53f4ec31a929",
  Borrow: "0x13ed6866d4e1ee6da46f845c46d7e54120883d75c5ea9a2dacc1c4ca8984ab80",
  RepayBorrow: "0x1a2a22cb034d26d1854bdc6666a5b91fe25efbbb5dcad3b0355478d6f5c362a1",
  Transfer: "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"
});

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^[0-9a-fA-F]{64}$/;
const TOPIC = /^0x[0-9a-fA-F]{64}$/;
const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
// Current Venus Core Mint/Redeem include totalSupply (4 ABI words).
// Legacy vBNB retains the original Compound signatures (3 ABI words).
// Borrow=4, RepayBorrow=5; Transfer stores amount in data and accounts in topics.
const EVENT_WORDS = Object.freeze({
  Mint: 4, Redeem: 4, MintLegacy: 3, RedeemLegacy: 3,
  Borrow: 4, RepayBorrow: 5, Transfer: 1
});

export function decodeVTokenEventAccount(log, eventName) {
  if (!EVENT_WORDS[eventName] || typeof log?.data !== "string" || !log.data.startsWith("0x")) return null;
  if (eventName === "Transfer") {
    if (!Array.isArray(log.topics) || log.topics.length !== 3) return null;
    const recipientTopic = String(log.topics[2] || "").slice(2);
    if (!/^0{24}[0-9a-fA-F]{40}$/.test(recipientTopic)) return null;
    const recipient = "0x" + recipientTopic.slice(-40).toLowerCase();
    return recipient === "0x0000000000000000000000000000000000000000" ? null : recipient;
  }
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

export function decodeVTokenEventAccounts(log, eventName) {
  if (eventName !== "Transfer") {
    const account = decodeVTokenEventAccount(log, eventName);
    return account ? [account] : [];
  }
  if (!Array.isArray(log?.topics) || log.topics.length !== 3) return [];
  const decodeTopicAddress = topic => {
    const value = String(topic || "").slice(2);
    if (!/^0{24}[0-9a-fA-F]{40}$/.test(value)) return null;
    const address = "0x" + value.slice(-40).toLowerCase();
    return address === "0x0000000000000000000000000000000000000000" ? null : address;
  };
  return [...new Set([
    decodeTopicAddress(log.topics[1]),
    decodeTopicAddress(log.topics[2])
  ].filter(Boolean))];
}

export function validateVTokenEventLog(log, eventName) {
  if (!EVENT_WORDS[eventName]) return false;
  if (!ADDRESS.test(String(log?.address || ""))) return false;
  if (!Array.isArray(log?.topics) || !TOPIC.test(String(log.topics[0] || ""))) return false;
  if (String(log.topics[0]).toLowerCase() !== EVENT_TOPICS[eventName]) return false;
  if (eventName === "Transfer") {
    if (log.topics.length !== 3 || !TOPIC.test(String(log.topics[1] || "")) ||
        !TOPIC.test(String(log.topics[2] || ""))) return false;
    const from = String(log.topics[1]).slice(2);
    const to = String(log.topics[2]).slice(2);
    if (!/^0{24}[0-9a-fA-F]{40}$/.test(from) || !/^0{24}[0-9a-fA-F]{40}$/.test(to)) return false;
    if (typeof log.data !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) return false;
  } else if (log.topics.length !== 1) return false;
  if (!TX_HASH.test(String(log?.transactionHash || ""))) return false;
  try {
    const block = BigInt(log.blockNumber);
    const index = BigInt(log.logIndex);
    if (block < 0n || index < 0n || block > BigInt(Number.MAX_SAFE_INTEGER) || index > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  } catch { return false; }
  return eventName === "Transfer" ? true : decodeVTokenEventAccount(log, eventName) !== null;
}
