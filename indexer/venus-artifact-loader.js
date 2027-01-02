const TRANSIENT_STATUS = new Set([429, 500, 502, 503, 504]);

async function requestText(url, { fetchImpl, headers = {}, attempts = 4, sleepImpl }) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers,
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) {
        const error = new Error("HTTP " + response.status + " for " + url);
        if (!TRANSIENT_STATUS.has(response.status)) throw error;
        lastError = error;
      } else {
        return await response.text();
      }
    } catch (error) {
      lastError = error;
      const message = String(error);
      const retryable = /HTTP (429|500|502|503|504)|timeout|fetch failed|AbortError/i.test(message);
      if (!retryable) throw error;
    }
    if (attempt + 1 < attempts) {
      await sleepImpl(500 * (2 ** attempt));
    }
  }
  throw lastError || new Error("Request failed without a response");
}

export async function loadPinnedVenusArtifact({
  sourceCommit,
  path,
  fetchImpl = globalThis.fetch,
  sleepImpl = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
}) {
  if (typeof sourceCommit !== "string" || !/^[0-9a-f]{40}$/i.test(sourceCommit)) {
    throw new Error("A full pinned Venus source commit is required");
  }
  if (typeof path !== "string" || !/^deployments\/bscmainnet\/[A-Za-z0-9_.-]+\.json$/.test(path)) {
    throw new Error("A valid pinned BNB deployment artifact path is required");
  }
  if (typeof fetchImpl !== "function") throw new Error("A fetch implementation is required");

  const rawUrl = "https://raw.githubusercontent.com/VenusProtocol/venus-protocol/" + sourceCommit + "/" + path;
  let rawError;
  try {
    const rawText = await requestText(rawUrl, { fetchImpl, attempts: 4, sleepImpl });
    return JSON.parse(rawText);
  } catch (error) {
    rawError = error;
  }

  const apiUrl = "https://api.github.com/repos/VenusProtocol/venus-protocol/contents/" +
    path + "?ref=" + sourceCommit;
  try {
    const apiText = await requestText(apiUrl, {
      fetchImpl,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28"
      },
      attempts: 3,
      sleepImpl
    });
    const payload = JSON.parse(apiText);
    if (payload.encoding !== "base64" || typeof payload.content !== "string") {
      throw new Error("GitHub Contents API did not return base64 content for pinned artifact " + path);
    }
    const decoded = Buffer.from(payload.content.replace(/\s/g, ""), "base64").toString("utf8");
    return JSON.parse(decoded);
  } catch (apiError) {
    throw new Error(
      "Could not fetch pinned Venus artifact " + path +
      " from raw.githubusercontent.com (" + String(rawError) +
      ") or the GitHub Contents API (" + String(apiError) + ")"
    );
  }
}
