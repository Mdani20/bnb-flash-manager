const RPC_URL = "https://bsc-dataseed.bnbchain.org";
const COMPTROLLER = "0xfD36E2c2a6789Db23113685031d7F16329158384";
const NATIVE_VBNB = "0xa07c5b74c9b40447a954e1466938b865b6bbea36";

function decodeAbiString(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error("Invalid ABI string result");
  }
  const hex = value.slice(2);
  try {
    const offset = Number(BigInt("0x" + hex.slice(0, 64))) * 2;
    if (Number.isSafeInteger(offset) && offset >= 0 && offset + 64 <= hex.length) {
      const length = Number(BigInt("0x" + hex.slice(offset, offset + 64)));
      const start = offset + 64;
      const end = start + length * 2;
      if (Number.isSafeInteger(length) && length >= 0 && end <= hex.length) {
        let out = "";
        for (let i = start; i < end; i += 2) {
          out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
        }
        out = out.replace(/\0/g, "").trim();
        if (out) return out;
      }
    }
  } catch {}
  // Some older contracts return bytes32 instead of ABI dynamic string.
  const bytes = hex.slice(0, 64).match(/.{2}/g) || [];
  return bytes.map(x => parseInt(x, 16))
    .filter(x => x !== 0)
    .map(x => String.fromCharCode(x)).join("").trim();
}

function decodeUint(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value) || value === "0x") {
    throw new Error("Invalid uint256 RPC result");
  }
  return BigInt(value);
}

function decodeAddress(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("Invalid underlying() result");
  }
  const address = "0x" + value.slice(-40).toLowerCase();
  return /^0x0{40}$/.test(address) ? null : address;
}

async function ethCall(to, data) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "eth_call",
      params: [{ to, data }, "latest"]
    })
  });
  const body = await response.text();
  if (!response.ok) throw new Error(`BNB RPC HTTP ${response.status}`);
  let parsed;
  try { parsed = JSON.parse(body); }
  catch { throw new Error("BNB RPC returned invalid JSON"); }
  if (parsed.error || typeof parsed.result !== "string") {
    throw new Error(parsed.error?.message || "Invalid eth_call result");
  }
  return parsed.result;
}

async function readUint(to, selector) {
  return decodeUint(await ethCall(to, selector));
}

async function readString(to, selector) {
  return decodeAbiString(await ethCall(to, selector));
}

async function readDecimals(to) {
  const value = Number(await readUint(to, "0x313ce567"));
  if (!Number.isInteger(value) || value < 0 || value > 36) {
    throw new Error("Invalid token decimals");
  }
  return value;
}

// Convert raw integer token units to a JS number only after decimal scaling.
// D1 numeric columns are approximate dashboard values, not accounting ledgers.
function humanAmount(raw, decimals) {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const fraction = raw % base;
  const keep = Math.min(decimals, 10);
  const fractionText = keep
    ? fraction.toString().padStart(decimals, "0").slice(0, keep)
    : "";
  const value = Number(whole.toString() + (keep ? "." + fractionText : ""));
  if (!Number.isFinite(value)) throw new Error("Amount exceeds numeric range");
  return value;
}

async function readMarket(marketAddress) {
  const address = marketAddress.toLowerCase();

  // Read market-level accounting and metadata. Each market uses at most
  // seven RPC requests, below the Workers subrequest ceiling for a 5-market page.
  const [vTokenSymbol, underlyingResult, cashRaw, borrowsRaw, reservesRaw,
    supplyRaw, vTokenDecimals] = await Promise.all([
      readString(address, "0x95d89b41"),
      ethCall(address, "0x6f307dc3").then(decodeAddress).catch(() => null),
      readUint(address, "0x3b1d21a2"),
      readUint(address, "0x47bd3718"),
      readUint(address, "0x173b9904"),
      readUint(address, "0x18160ddd"),
      readDecimals(address)
    ]);

  const isNativeBnb = address === NATIVE_VBNB && !underlyingResult;
  if (!underlyingResult && !isNativeBnb) {
    throw new Error("Underlying token address unavailable; not the verified vBNB market");
  }

  let underlyingSymbol;
  let underlyingDecimals;
  if (isNativeBnb) {
    underlyingSymbol = "BNB";
    underlyingDecimals = 18;
  } else {
    [underlyingSymbol, underlyingDecimals] = await Promise.all([
      readString(underlyingResult, "0x95d89b41"),
      readDecimals(underlyingResult)
    ]);
  }

  // Net underlying supplied = cash + borrows - reserves.
  // This avoids relying on a potentially mis-scaled exchangeRateMantissa.
  const grossAssetsRaw = cashRaw + borrowsRaw;
  if (reservesRaw > grossAssetsRaw) {
    throw new Error("Invalid market accounting: reserves exceed cash plus borrows");
  }
  const totalSupplyUnderlyingRaw = grossAssetsRaw - reservesRaw;
  if (supplyRaw === 0n && totalSupplyUnderlyingRaw > 0n) {
    throw new Error("Invalid market accounting: assets exist but vToken totalSupply is zero");
  }

  const totalBorrows = humanAmount(borrowsRaw, underlyingDecimals);
  const totalSupplyUnderlying = humanAmount(totalSupplyUnderlyingRaw, underlyingDecimals);
  const liquidity = humanAmount(cashRaw, underlyingDecimals);
  const MAX_DISPLAY_AMOUNT = 1e15;
  for (const [field, value] of Object.entries({ totalBorrows, totalSupplyUnderlying, liquidity })) {
    if (!Number.isFinite(value) || value < 0 || value > MAX_DISPLAY_AMOUNT) {
      throw new Error(`Invalid ${field}: outside accepted numeric range`);
    }
  }
  // Basic accounting sanity: net supplied assets must cover cash and borrows net of reserves.
  if (totalSupplyUnderlying + 1e-8 < liquidity) {
    throw new Error("Invalid market accounting: supplied assets are below cash liquidity");
  }

  return {
    address,
    symbol: underlyingSymbol || vTokenSymbol || "UNKNOWN",
    vTokenSymbol,
    underlyingAddress: underlyingResult,
    underlyingDecimals,
    vTokenDecimals,
    totalBorrows,
    totalSupplyUnderlying,
    liquidity
  };
}


// Membership payments: USDT on BNB Smart Chain (BEP-20), chain ID 56.
const BSC_CHAIN_ID = 56n;
const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955".toLowerCase();
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const PAYMENT_TTL_SECONDS = 24 * 60 * 60;
const MEMBERSHIP_PERIOD_SECONDS = 30 * 24 * 60 * 60;

function validAddress(value) {
  return typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value);
}

function normalizeAddress(value) {
  return String(value || "").trim().toLowerCase();
}

function topicAddress(topic) {
  if (typeof topic !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return "";
  return "0x" + topic.slice(-40).toLowerCase();
}

function usdtToRaw(value) {
  const amount = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,18})?$/.test(amount)) throw new Error("Invalid USDT plan amount");
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole) * (10n ** 18n) + BigInt((fraction + "0".repeat(18)).slice(0, 18));
}

function rawToUsdt(raw) {
  const whole = raw / (10n ** 18n);
  const fraction = (raw % (10n ** 18n)).toString().padStart(18, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

async function membershipPlans(env) {
  const result = await env.DB.prepare(
    "SELECT id, name, price_usdt, duration_days, active FROM membership_plans ORDER BY CASE id WHEN 'basic' THEN 1 WHEN 'pro' THEN 2 WHEN 'contributor' THEN 3 ELSE 4 END, id"
  ).all();
  return (result.results || []).map(plan => {
    let raw = null;
    try {
      raw = usdtToRaw(plan.price_usdt);
    } catch {}
    return {
      id: String(plan.id),
      name: String(plan.name),
      billing_period_days: Number(plan.duration_days),
      price_usdt: raw === null ? null : rawToUsdt(raw),
      active: Number(plan.active) === 1,
      configured: raw !== null && raw > 0n
    };
  });
}

async function bscRpc(method, params = []) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (!response.ok) throw new Error(`BNB RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error || body.result === undefined) throw new Error(body.error?.message || `Invalid ${method} response`);
  return body.result;
}

export default {
  async fetch(request, env) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Content-Type": "application/json; charset=utf-8"
    };
    const json = (data, status = 200, extra = {}) =>
      new Response(JSON.stringify(data), {
        status,
        headers: { ...cors, ...extra }
      });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    const url = new URL(request.url);
    const authorized = () => {
      const auth = request.headers.get("Authorization") || "";
      return Boolean(env.INGEST_TOKEN && auth === `Bearer ${env.INGEST_TOKEN}`);
    };

    // Temporary read-only market reference feed.
    // Binance is primary (USDT-quoted); CoinGecko is a USD-quoted fallback.
    // These indicative prices are NOT execution quotes or Venus oracle prices.
    if (url.pathname === "/market-prices" && request.method === "GET") {
      const assetIds = {
        BNB: "binancecoin", BTC: "bitcoin", ETH: "ethereum",
        XRP: "ripple", ADA: "cardano", DOGE: "dogecoin",
        LTC: "litecoin", BCH: "bitcoin-cash", LINK: "chainlink",
        DOT: "polkadot", UNI: "uniswap", XVS: "venus",
        USDT: "tether", USDC: "usd-coin"
      };
      const requested = (url.searchParams.get("assets") || Object.keys(assetIds).join(","))
        .split(",").map(x => x.trim().toUpperCase()).filter(Boolean);
      const assets = [...new Set(requested)];
      if (!assets.length || assets.length > 14 || assets.some(x => !Object.hasOwn(assetIds, x))) {
        return json({ success: false, error: "Unsupported asset list", supported_assets: Object.keys(assetIds) }, 400, {
          "Cache-Control": "no-store"
        });
      }

      const retrievedAt = new Date().toISOString();
      const prices = {};
      let primaryError = null;
      try {
        // USDT is the quote currency itself, so USDTUSDT is not a valid Binance symbol.
        const symbols = assets.filter(x => x !== "USDT").map(x => x + "USDT");
        if (symbols.length) {
          const query = encodeURIComponent(JSON.stringify(symbols));
          const response = await fetch("https://api.binance.com/api/v3/ticker/price?symbols=" + query, {
            method: "GET",
            headers: { "accept": "application/json" },
            redirect: "follow"
          });
          if (!response.ok) throw new Error("Binance HTTP " + response.status);
          const rows = await response.json();
          if (!Array.isArray(rows)) throw new Error("Invalid Binance ticker response");
          for (const row of rows) {
            const symbol = String(row.symbol || "");
            const asset = symbol.endsWith("USDT") ? symbol.slice(0, -4) : "";
            const value = Number(row.price);
            if (assets.includes(asset) && Number.isFinite(value) && value > 0 && value <= 1e12) {
              prices[asset] = { price: value, quote: "USDT", source: "Binance Spot ticker" };
            }
          }
        }
      } catch (error) {
        primaryError = String(error?.message || error).slice(0, 180);
      }

      const missing = assets.filter(x => !prices[x]);
      let fallbackError = null;
      if (missing.length) {
        try {
          const ids = missing.map(x => assetIds[x]).join(",");
          const response = await fetch(
            "https://api.coingecko.com/api/v3/simple/price?ids=" + encodeURIComponent(ids) + "&vs_currencies=usd",
            { method: "GET", headers: { "accept": "application/json" }, redirect: "follow" }
          );
          if (!response.ok) throw new Error("CoinGecko HTTP " + response.status);
          const data = await response.json();
          for (const asset of missing) {
            const value = Number(data?.[assetIds[asset]]?.usd);
            if (Number.isFinite(value) && value > 0 && value <= 1e12) {
              prices[asset] = { price: value, quote: "USD", source: "CoinGecko simple price" };
            }
          }
        } catch (error) {
          fallbackError = String(error?.message || error).slice(0, 180);
        }
      }

      let tertiaryError = null;
      let stillMissing = assets.filter(x => !prices[x]);
      if (stillMissing.length) {
        try {
          // DefiLlama provides a no-key reference-price fallback using CoinGecko asset IDs.
          const coins = stillMissing.map(x => "coingecko:" + assetIds[x]).join(",");
          const response = await fetch(
            "https://coins.llama.fi/prices/current/" + encodeURIComponent(coins) + "?searchWidth=4h",
            { method: "GET", headers: { "accept": "application/json" }, redirect: "follow" }
          );
          if (!response.ok) throw new Error("DefiLlama HTTP " + response.status);
          const data = await response.json();
          for (const asset of stillMissing) {
            const value = Number(data?.coins?.["coingecko:" + assetIds[asset]]?.price);
            if (Number.isFinite(value) && value > 0 && value <= 1e12) {
              prices[asset] = { price: value, quote: "USD", source: "DefiLlama reference price" };
            }
          }
        } catch (error) {
          tertiaryError = String(error?.message || error).slice(0, 180);
        }
      }

      const unavailable = assets.filter(x => !prices[x]);
      return json({
        success: unavailable.length === 0,
        mode: "indicative_reference_only",
        retrieved_at: retrievedAt,
        prices,
        unavailable,
        warnings: [
          "Indicative spot/reference prices only; not executable DEX quotes.",
          "Do not use as Venus oracle prices or for liquidation/profit decisions."
        ],
        ...(primaryError ? { primary_error: primaryError } : {}),
        ...(fallbackError ? { fallback_error: fallbackError } : {}),
        ...(tertiaryError ? { tertiary_error: tertiaryError } : {})
      }, unavailable.length === assets.length ? 502 : 200, { "Cache-Control": "no-store" });
    }

    if (url.pathname === "/health" && request.method === "GET") {
      return json({
        status: "ok",
        service: "BNB Flash Manager",
        network: "BNB Chain",
        mode: "read-only public queries + authenticated database ingestion/market maintenance + membership payments",
        database: "D1"
      });
    }

    if (url.pathname === "/db-status" && request.method === "GET") {
      try {
        const result = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM markets"
        ).first();
        return json({
          status: "ok",
          database: "connected",
          table: "markets",
          stored_markets: Number(result?.count || 0)
        });
      } catch (error) {
        return json({ status: "error", details: String(error) }, 500);
      }
    }

    // Read-only: discover Venus Core Pool markets directly from BNB Chain.
    if (url.pathname === "/sync-markets") {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      if (!authorized()) return json({ error: "Unauthorized" }, 401);
      try {
        const rpcResponse = await fetch(RPC_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_call",
            params: [{ to: COMPTROLLER, data: "0xb0772d0b" }, "latest"]
          })
        });
        if (!rpcResponse.ok) throw new Error(`RPC HTTP ${rpcResponse.status}`);
        const rpc = await rpcResponse.json();
        if (rpc.error || typeof rpc.result !== "string") {
          throw new Error(rpc.error?.message || "Invalid Venus RPC response");
        }

        const hex = rpc.result.slice(2);
        if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length < 128) {
          throw new Error("Invalid ABI response");
        }
        const offset = Number(BigInt("0x" + hex.slice(0, 64)));
        if (offset !== 32) throw new Error("Unexpected getAllMarkets ABI offset");
        const count = Number(BigInt("0x" + hex.slice(64, 128)));
        if (!Number.isInteger(count) || count < 1 || count > 100) {
          throw new Error(`Unexpected market count: ${count}`);
        }
        if (hex.length < 128 + count * 64) throw new Error("Incomplete market data");

        const addresses = [];
        for (let i = 0; i < count; i++) {
          const word = hex.slice(128 + i * 64, 192 + i * 64);
          const address = "0x" + word.slice(24);
          if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
            throw new Error(`Invalid market address at index ${i}`);
          }
          addresses.push(address.toLowerCase());
        }
        if (new Set(addresses).size !== addresses.length) {
          throw new Error("Duplicate market addresses detected");
        }

        const now = Math.floor(Date.now() / 1000);
        const statements = addresses.map(address =>
          env.DB.prepare(`
            INSERT OR IGNORE INTO markets (
              market_address, symbol, borrower_count,
              total_borrows, total_supply, liquidity, updated_at
            ) VALUES (?, 'UNKNOWN', 0, 0, 0, 0, ?)
          `).bind(address, now)
        );
        let inserted = 0;
        for (let i = 0; i < statements.length; i += 50) {
          const results = await env.DB.batch(statements.slice(i, i + 50));
          inserted += results.filter(r => Number(r.meta?.changes || 0) > 0).length;
        }
        const total = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM markets"
        ).first();
        return json({
          status: "success",
          source: "Venus getAllMarkets on BNB Chain",
          markets_received: count,
          new_markets_inserted: inserted,
          total_markets_in_database: Number(total?.count || 0)
        });
      } catch (error) {
        return json({
          status: "error",
          message: "Market synchronization failed",
          details: String(error)
        }, 502);
      }
    }

    // Refresh exactly 1-5 markets per call. Continue with next_offset.
    // Example: POST /refresh-markets?offset=0&limit=5
    if (url.pathname === "/refresh-markets") {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      if (!authorized()) return json({ error: "Unauthorized" }, 401);

      const offset = Math.max(0, Math.floor(Number(url.searchParams.get("offset")) || 0));
      const limit = Math.min(5, Math.max(1,
        Math.floor(Number(url.searchParams.get("limit")) || 5)
      ));

      try {
        const totalRow = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM markets"
        ).first();
        const total = Number(totalRow?.count || 0);
        if (offset >= total) {
          return json({
            status: "complete",
            total_markets: total,
            processed_until: total,
            next_offset: null,
            note: "All market pages have been processed."
          });
        }

        const rows = await env.DB.prepare(`
          SELECT market_address, borrower_count
          FROM markets
          ORDER BY market_address
          LIMIT ? OFFSET ?
        `).bind(limit, offset).all();

        const updated = [];
        const failed = [];
        const now = Math.floor(Date.now() / 1000);

        for (const row of (rows.results || [])) {
          const address = String(row.market_address || "").toLowerCase();
          try {
            if (!/^0x[a-f0-9]{40}$/.test(address)) {
              throw new Error("Invalid market address");
            }
            const item = await readMarket(address);
            await env.DB.prepare(`
              UPDATE markets
              SET symbol = ?, total_borrows = ?, total_supply = ?,
                  liquidity = ?, updated_at = ?
              WHERE market_address = ?
            `).bind(
              item.symbol.slice(0, 50),
              item.totalBorrows,
              item.totalSupplyUnderlying,
              item.liquidity,
              now,
              address
            ).run();

            updated.push({
              address,
              symbol: item.symbol,
              vTokenSymbol: item.vTokenSymbol,
              totalBorrows: item.totalBorrows,
              totalSupplyUnderlying: item.totalSupplyUnderlying,
              liquidity: item.liquidity,
              underlyingDecimals: item.underlyingDecimals,
              vTokenDecimals: item.vTokenDecimals,
              borrowerCount: Number(row.borrower_count || 0)
            });
          } catch (error) {
            failed.push({
              address,
              reason: String(error?.message || error)
            });
          }
        }

        const processed = Math.min(offset + (rows.results || []).length, total);
        const nextOffset = processed < total ? processed : null;
        return json({
          status: nextOffset === null ? "complete" : "partial",
          source: "BNB Chain vToken contract reads",
          total_markets: total,
          offset,
          requested_limit: limit,
          processed_until: processed,
          markets_updated: updated.length,
          markets_failed: failed.length,
          next_offset: nextOffset,
          note: "Borrower counts are preserved, not guessed. Amounts are read-only snapshots from latest block; D1 numeric values are approximate display values.",
          updated,
          failures: failed
        });
      } catch (error) {
        return json({
          status: "error",
          message: "Market refresh failed",
          details: String(error)
        }, 502);
      }
    }

    // Secure ingestion endpoint. Existing payload contract: integer cents.
    // Missing or invalid fields are not written over previously stored valid values.
    if (url.pathname === "/ingest") {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      if (!env.INGEST_TOKEN) return json({ error: "INGEST_TOKEN is not configured" }, 503);
      if (!authorized()) return json({ error: "Unauthorized" }, 401);

      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 1000000) return json({ error: "Payload too large" }, 413);

      try {
        const payload = await request.json();
        const markets = Array.isArray(payload) ? payload : payload?.result;
        if (!Array.isArray(markets) || markets.length === 0) {
          return json({ error: "No markets supplied" }, 400);
        }
        if (markets.length > 100) {
          return json({ error: "Maximum 100 markets per request" }, 400);
        }

        const centsToAmount = value => {
          if (!(typeof value === "string" || typeof value === "number")) return null;
          const text = String(value).trim();
          if (!/^\\d+$/.test(text)) return null;
          try {
            const cents = BigInt(text);
            if (cents > 9000000000000000n) return null;
            return Number(cents) / 100;
          } catch {
            return null;
          }
        };

        const validBorrowerCount = value => {
          if (!(typeof value === "string" || typeof value === "number")) return null;
          const text = String(value).trim();
          if (!/^\\d+$/.test(text)) return null;
          const count = Number(text);
          return Number.isSafeInteger(count) && count <= 1000000000 ? count : null;
        };

        const validSymbol = value => {
          if (typeof value !== "string") return null;
          const symbol = value.trim();
          return /^[A-Za-z0-9._-]{1,50}$/.test(symbol) && symbol.toUpperCase() !== "UNKNOWN"
            ? symbol : null;
        };

        const now = Math.floor(Date.now() / 1000);
        const statements = [];
        let invalidAddresses = 0;
        let incompleteRows = 0;
        let rejectedFields = 0;

        for (const market of markets) {
          if (!market || typeof market.address !== "string" ||
              !/^0x[a-fA-F0-9]{40}$/.test(market.address)) {
            invalidAddresses++;
            continue;
          }

          const symbol = validSymbol(market.symbol) ?? validSymbol(market.underlyingSymbol);
          const borrowerCount = validBorrowerCount(market.borrowerCount);
          const totalBorrows = centsToAmount(market.totalBorrowCents);
          const totalSupply = centsToAmount(market.totalSupplyUnderlyingCents);
          const liquidity = centsToAmount(market.liquidityCents);

          if (symbol === null || borrowerCount === null ||
              totalBorrows === null || totalSupply === null || liquidity === null) {
            incompleteRows++;
            rejectedFields++;
            continue;
          }

          statements.push(env.DB.prepare(
            "INSERT INTO markets (market_address, symbol, borrower_count, total_borrows, total_supply, liquidity, updated_at) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?) " +
            "ON CONFLICT(market_address) DO UPDATE SET " +
            "symbol = excluded.symbol, borrower_count = excluded.borrower_count, " +
            "total_borrows = excluded.total_borrows, total_supply = excluded.total_supply, " +
            "liquidity = excluded.liquidity, updated_at = excluded.updated_at"
          ).bind(
            market.address.toLowerCase(),
            symbol,
            borrowerCount,
            totalBorrows,
            totalSupply,
            liquidity,
            now
          ));
        }

        if (statements.length === 0) {
          return json({
            error: "No complete, valid market rows supplied",
            invalid_addresses: invalidAddresses,
            incomplete_rows: incompleteRows,
            rejected_fields: rejectedFields
          }, 400);
        }

        for (let i = 0; i < statements.length; i += 50) {
          await env.DB.batch(statements.slice(i, i + 50));
        }

        return json({
          status: "success",
          received: markets.length,
          saved: statements.length,
          invalid_addresses: invalidAddresses,
          incomplete_rows: incompleteRows,
          rejected_fields: rejectedFields,
          amount_unit: "integer cents converted to display units",
          updated_at: now,
          safety: "Incomplete rows were rejected; no default zero/UNKNOWN values were written."
        });
      } catch (error) {
        return json({ error: "Ingestion failed", details: String(error?.message || error) }, 500);
      }
    }

    // Public plan catalogue is read from D1; D1 is the single source of truth.
    if (url.pathname === "/membership/plans" && request.method === "GET") {
      try {
        const plans = await membershipPlans(env);
        const configured = Boolean(validAddress(env.PAYMENT_WALLET)) &&
          plans.length > 0 && plans.every(plan => plan.configured);
        return json({
          status: configured ? "ok" : "configuration_required",
          network: "BNB Smart Chain",
          chain_id: 56,
          token: "USDT",
          token_contract: USDT_BSC,
          token_decimals: 18,
          receiving_wallet: validAddress(env.PAYMENT_WALLET) ? normalizeAddress(env.PAYMENT_WALLET) : null,
          plans
        }, 200, { "Cache-Control": "no-store" });
      } catch (error) {
        return json({ error: "Membership plans unavailable", details: String(error?.message || error) }, 500);
      }
    }

    // Admin plan editor API. Configure a separate ADMIN_TOKEN Worker secret.
    if (url.pathname === "/admin/membership/plans") {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      if (!env.ADMIN_TOKEN) return json({ error: "ADMIN_TOKEN is not configured" }, 503);
      const auth = request.headers.get("Authorization") || "";
      if (auth !== `Bearer ${env.ADMIN_TOKEN}`) return json({ error: "Unauthorized" }, 401);
      try {
        const body = await request.json();
        const planId = String(body?.plan_id || "").trim().toLowerCase();
        const price = String(body?.price_usdt ?? "").trim();
        const duration = Number(body?.duration_days);
        const active = body?.active;
        if (!/^[a-z0-9_-]{1,32}$/.test(planId)) return json({ error: "Invalid plan_id" }, 400);
        if (!/^\d+(?:\.\d{1,8})?$/.test(price)) return json({ error: "Invalid price_usdt" }, 400);
        const rawPrice = usdtToRaw(price);
        if (rawPrice <= 0n || rawPrice > 1000000000000000000000000000n) {
          return json({ error: "Price is outside the accepted range" }, 400);
        }
        if (!Number.isInteger(duration) || duration < 1 || duration > 3650) {
          return json({ error: "duration_days must be an integer from 1 to 3650" }, 400);
        }
        if (typeof active !== "boolean") return json({ error: "active must be boolean" }, 400);
        const result = await env.DB.prepare(
          "UPDATE membership_plans SET price_usdt = ?, duration_days = ?, active = ? WHERE id = ?"
        ).bind(rawToUsdt(rawPrice), duration, active ? 1 : 0, planId).run();
        if (Number(result.meta?.changes || 0) !== 1) return json({ error: "Plan not found" }, 404);
        const plans = await membershipPlans(env);
        return json({ status: "updated", plans }, 200, { "Cache-Control": "no-store" });
      } catch (error) {
        return json({ error: "Could not update membership plan", details: String(error?.message || error) }, 400);
      }
    }

    // Create a short-lived payment intent. The payer must send from this wallet address.
    if (url.pathname === "/membership/create-payment") {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      if (!validAddress(env.PAYMENT_WALLET)) return json({ error: "PAYMENT_WALLET is not configured" }, 503);
      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 10000) return json({ error: "Payload too large" }, 413);
      try {
        const body = await request.json();
        const wallet = normalizeAddress(body?.wallet);
        const planId = String(body?.plan_id || "").toLowerCase();
        if (!validAddress(wallet)) return json({ error: "Valid wallet address required" }, 400);
        const plans = await membershipPlans(env);
        const plan = plans.find(item => item.id === planId);
        if (!plan) return json({ error: "Unknown membership plan" }, 400);
        if (!plan.active) return json({ error: "This membership plan is currently inactive" }, 409);
        if (!plan.configured) return json({ error: `Price for ${planId} is not configured` }, 503);
        const amountRaw = usdtToRaw(plan.price_usdt);
        const now = Math.floor(Date.now() / 1000);
        const pendingCount = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM payment_intents WHERE wallet = ? AND status = 'pending' AND expires_at > ?"
        ).bind(wallet, now).first();
        if (Number(pendingCount?.count || 0) >= 5) return json({ error: "Too many pending payment intents for this wallet" }, 429);
        const paymentId = crypto.randomUUID();
        const expiresAt = now + PAYMENT_TTL_SECONDS;
        const recipientWallet = normalizeAddress(env.PAYMENT_WALLET);
        await env.DB.prepare(`
          INSERT INTO payment_intents
            (payment_id, wallet, recipient_wallet, plan_id, amount_raw, amount_usdt, duration_days, status, created_at, expires_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
        `).bind(paymentId, wallet, recipientWallet, planId, amountRaw.toString(), plan.price_usdt, plan.billing_period_days, now, expiresAt).run();
        return json({
          status: "pending",
          payment_id: paymentId,
          plan_id: planId,
          amount_usdt: plan.price_usdt,
          token: "USDT",
          token_contract: USDT_BSC,
          token_decimals: 18,
          network: "BNB Smart Chain (BEP-20)",
          chain_id: 56,
          pay_to: recipientWallet,
          payer_wallet: wallet,
          expires_at: expiresAt,
          instructions: "Send the exact USDT amount on BNB Smart Chain from the payer_wallet, then submit the transaction hash for verification. BNB is required for network gas."
        });
      } catch (error) {
        return json({ error: "Could not create payment intent", details: String(error?.message || error) }, 500);
      }
    }

    // Verify the actual on-chain Transfer event; never trust a client-supplied amount or sender.
    if (url.pathname === "/membership/verify-payment") {
      if (request.method !== "POST") return json({ error: "POST required" }, 405);
      const contentLength = Number(request.headers.get("Content-Length") || 0);
      if (contentLength > 10000) return json({ error: "Payload too large" }, 413);
      try {
        const body = await request.json();
        const paymentId = String(body?.payment_id || "").trim();
        const suppliedHash = String(body?.tx_hash || "").trim().toLowerCase();
        const txHash = suppliedHash.startsWith("0x") ? suppliedHash.slice(2) : suppliedHash;
        if (!/^[0-9a-f]{64}$/.test(txHash)) return json({ error: "Invalid transaction hash" }, 400);
        if (!/^[0-9a-f-]{36}$/i.test(paymentId)) return json({ error: "Invalid payment_id" }, 400);

        const intent = await env.DB.prepare(
          "SELECT payment_id, wallet, recipient_wallet, plan_id, amount_raw, amount_usdt, duration_days, status, expires_at, tx_hash FROM payment_intents WHERE payment_id = ?"
        ).bind(paymentId).first();
        if (!intent) return json({ error: "Payment intent not found" }, 404);
        if (intent.status === "paid") {
          return json({
            status: "already_verified",
            payment_id: paymentId,
            wallet: intent.wallet,
            tx_hash: intent.tx_hash || null
          });
        }
        if (intent.status !== "pending") {
          return json({ error: "Payment intent is already being processed or is not payable" }, 409);
        }
        const now = Math.floor(Date.now() / 1000);
        if (Number(intent.expires_at) < now) return json({ error: "Payment intent expired; create a new one" }, 410);

        const existing = await env.DB.prepare(
          "SELECT tx_hash FROM membership_payments WHERE tx_hash = ?"
        ).bind(txHash).first();
        if (existing) return json({ error: "Transaction hash has already been used" }, 409);

        const chainId = BigInt(await bscRpc("eth_chainId"));
        if (chainId !== BSC_CHAIN_ID) return json({ error: "RPC is not connected to BNB Smart Chain" }, 502);
        const [tx, receipt, latestBlockHex] = await Promise.all([
          bscRpc("eth_getTransactionByHash", ["0x" + txHash]),
          bscRpc("eth_getTransactionReceipt", ["0x" + txHash]),
          bscRpc("eth_blockNumber")
        ]);
        if (!tx || !receipt) return json({ status: "pending", message: "Transaction is not yet available on-chain" }, 202);
        if (BigInt(receipt.status || "0x0") !== 1n) return json({ error: "Transaction failed on-chain" }, 400);
        if (normalizeAddress(tx.from) !== normalizeAddress(intent.wallet)) {
          return json({ error: "Transaction sender does not match the payer wallet" }, 400);
        }
        if (normalizeAddress(tx.to) !== USDT_BSC) {
          return json({ error: "Transaction did not call the configured USDT contract" }, 400);
        }

        const recipient = normalizeAddress(intent.recipient_wallet);
        if (!validAddress(recipient)) return json({ error: "Payment intent has no valid receiving wallet" }, 500);
        const expectedRaw = BigInt(intent.amount_raw);
        const matchingTransfers = (receipt.logs || []).filter(log =>
          normalizeAddress(log.address) === USDT_BSC &&
          Array.isArray(log.topics) && log.topics.length >= 3 &&
          String(log.topics[0]).toLowerCase() === TRANSFER_TOPIC &&
          topicAddress(log.topics[1]) === normalizeAddress(intent.wallet) &&
          topicAddress(log.topics[2]) === recipient &&
          typeof log.data === "string" && /^0x[0-9a-fA-F]{64}$/.test(log.data) &&
          BigInt(log.data) === expectedRaw
        );
        if (matchingTransfers.length !== 1) {
          return json({ error: "No single exact USDT transfer matches this payment intent", expected_usdt: intent.amount_usdt }, 400);
        }

        const blockNumber = BigInt(receipt.blockNumber);
        const latestBlock = BigInt(latestBlockHex);
        const confirmations = Number(latestBlock - blockNumber + 1n);
        const configuredConfirmations = Number(env.PAYMENT_CONFIRMATIONS || 15);
        const requiredConfirmations = Number.isInteger(configuredConfirmations)
          ? Math.max(1, Math.min(100, configuredConfirmations)) : 15;
        if (confirmations < requiredConfirmations) {
          return json({ status: "confirming", confirmations, required_confirmations: requiredConfirmations }, 202);
        }

        const durationDays = Number(intent.duration_days);
        if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 3650) {
          return json({ error: "Payment intent has invalid membership duration" }, 500);
        }
        const durationSeconds = durationDays * 24 * 60 * 60;
        const paidAt = now;
        const expiresAt = now + durationSeconds;
        // Claim the intent inside the same D1 batch as the ledger and membership writes.
        // SQLite changes() gates each following statement on the immediately preceding write,
        // so concurrent verification attempts cannot apply one intent more than once.
        const statements = [
          env.DB.prepare(
            "UPDATE payment_intents SET status = 'processing', tx_hash = ?, confirmed_at = ? WHERE payment_id = ? AND status = 'pending' AND expires_at >= ?"
          ).bind(txHash, paidAt, paymentId, paidAt),
          env.DB.prepare(`
            INSERT INTO membership_payments
              (wallet, plan_id, tx_hash, amount_raw, status, created_at, confirmed_at, applied_at)
            SELECT ?, ?, ?, ?, 'confirmed', ?, ?, ?
            WHERE changes() = 1
          `).bind(intent.wallet, intent.plan_id, txHash, intent.amount_raw, paidAt, paidAt, paidAt),
          env.DB.prepare(`
            INSERT INTO members (wallet, plan_id, status, expires_at, created_at)
            SELECT ?, ?, 'active', ?, ?
            WHERE changes() = 1
            ON CONFLICT(wallet) DO UPDATE SET
              plan_id = excluded.plan_id,
              status = 'active',
              expires_at = CASE
                WHEN members.status = 'active' AND members.expires_at > excluded.created_at
                THEN members.expires_at + ?
                ELSE excluded.expires_at
              END
          `).bind(intent.wallet, intent.plan_id, expiresAt, paidAt, durationSeconds),
          env.DB.prepare(
            "UPDATE payment_intents SET status = 'paid' WHERE payment_id = ? AND status = 'processing' AND tx_hash = ? AND changes() = 1"
          ).bind(paymentId, txHash)
        ];
        await env.DB.batch(statements);
        const settledIntent = await env.DB.prepare(
          "SELECT status, tx_hash FROM payment_intents WHERE payment_id = ?"
        ).bind(paymentId).first();
        if (settledIntent?.status !== "paid" || settledIntent.tx_hash !== txHash) {
          return json({ error: "Payment intent was already claimed or could not be applied" }, 409);
        }
        const member = await env.DB.prepare(
          "SELECT wallet, plan_id, status, expires_at, created_at FROM members WHERE wallet = ?"
        ).bind(intent.wallet).first();
        return json({ status: "verified", payment_id: paymentId, tx_hash: txHash, confirmations, member });
      } catch (error) {
        return json({ error: "Payment verification failed", details: String(error?.message || error) }, 502);
      }
    }

    if (url.pathname === "/membership/status" && request.method === "GET") {
      const wallet = normalizeAddress(url.searchParams.get("wallet"));
      if (!validAddress(wallet)) return json({ error: "Valid wallet query parameter required" }, 400);
      try {
        const member = await env.DB.prepare(
          "SELECT wallet, plan_id, status, expires_at, created_at FROM members WHERE wallet = ?"
        ).bind(wallet).first();
        if (!member) return json({ status: "not_found", wallet });
        const now = Math.floor(Date.now() / 1000);
        const active = member.status === "active" && Number(member.expires_at) > now;
        return json({ ...member, status: active ? "active" : "expired", active });
      } catch (error) {
        return json({ error: "Membership status lookup failed", details: String(error?.message || error) }, 500);
      }
    }

    if (url.pathname === "/markets" && request.method === "GET") {
      const limit = Math.min(100, Math.max(1,
        Number.parseInt(url.searchParams.get("limit") || "50", 10) || 50
      ));
      const page = Math.max(0,
        Number.parseInt(url.searchParams.get("page") || "0", 10) || 0
      );
      const offset = page * limit;
      try {
        const countRow = await env.DB.prepare(
          "SELECT COUNT(*) AS count FROM markets"
        ).first();
        const result = await env.DB.prepare(`
          SELECT market_address AS address, symbol, borrower_count AS borrowerCount,
                 total_borrows AS totalBorrows,
                 total_supply AS totalSupplyUnderlying,
                 liquidity, updated_at AS updatedAt
          FROM markets
          ORDER BY symbol ASC, market_address ASC
          LIMIT ? OFFSET ?
        `).bind(limit, offset).all();
        return json({
          status: "success",
          source: "Cloudflare D1",
          network: "BNB Chain",
          total: Number(countRow?.count || 0),
          page,
          limit,
          markets: result.results || [],
          note: "UNKNOWN symbols and zero metrics mean that market metadata has not yet been populated."
        }, 200, { "Cache-Control": "no-store" });
      } catch (error) {
        return json({ error: "Database market query failed", details: String(error) }, 500);
      }
    }

    if (request.method !== "GET" && request.method !== "POST") {
      return json({ error: "Method not allowed" }, 405);
    }
    return json({
      error: "Not found",
      availableEndpoints: [
        "/health", "/db-status", "/markets",
        "/refresh-markets", "/ingest", "/sync-markets",
        "/membership/plans", "/membership/create-payment",
        "/membership/verify-payment", "/membership/status", "/admin/membership/plans"
      ]
    }, 404);
  }
};
