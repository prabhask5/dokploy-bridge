// HTTP clients for the Dokploy API (API key), the GitHub API (as Dokploy's own GitHub App) and
// Cloudflare's Access API (API token).
//
// All retry what is safe to retry: a request that never got an answer, or an answer of 502, 503
// or 504, is sent again twice more (after 1 s, then 3 s), but only for methods that change nothing
// when repeated. A POST that creates something is never repeated here: it may have been created
// before the connection broke, and the caller's next pass finds out from its own records.
import crypto from "node:crypto";

const UA = "dokploy-bridge (+https://github.com/prabhask5/dokploy-bridge)";
const isWrite = (method) => method !== "GET";
const IDEMPOTENT = new Set(["GET", "PUT", "PATCH", "DELETE"]);
const TRANSIENT = new Set([502, 503, 504]);
export const RETRY_DELAYS_MS = [1000, 3000];
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  // status: the HTTP status. permission: GitHub said the App lacks a permission. rateLimited:
  // GitHub's rate limit, with retryAt (ms since the epoch) when it said when to come back.
  constructor(message, status, extra = {}) {
    super(message);
    this.status = status;
    Object.assign(this, extra);
  }
}

// Calls send() and retries it while the failure is transient and the method is safe to repeat.
// send() throws a NetworkError when no answer came, and returns the response otherwise.
class NetworkError extends Error {}
async function withRetries(method, send, sleep) {
  const retryable = IDEMPOTENT.has(method);
  for (let attempt = 0; ; attempt++) {
    const last = !retryable || attempt >= RETRY_DELAYS_MS.length;
    try {
      const res = await send();
      if (last || !TRANSIENT.has(res.status)) return res;
    } catch (e) {
      if (last || !(e instanceof NetworkError)) throw e;
    }
    await sleep(RETRY_DELAYS_MS[attempt]);
  }
}

const reason = (e) => e.cause?.code || (e.name === "TimeoutError" ? "no answer in 30s" : e.message);

function parseJson(text, what, hint = "") {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `${what} answered with something that is not JSON (${JSON.stringify(text.slice(0, 80))})${hint}`,
    );
  }
}

export function createDokploy({ cfg, log, fetchImpl = fetch, sleep = realSleep }) {
  return async function dk(method, path, body) {
    if (cfg.dryRun && isWrite(method)) {
      log.info(`[dry-run] Dokploy ${method} ${path} ${body ? JSON.stringify(body) : ""}`);
      return null;
    }
    const res = await withRetries(
      method,
      async () => {
        try {
          return await fetchImpl(`${cfg.dokployUrl}/api/${path}`, {
            method,
            headers: {
              "x-api-key": cfg.apiKey,
              "content-type": "application/json",
              "user-agent": UA,
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: AbortSignal.timeout(30000),
          });
        } catch (e) {
          throw new NetworkError(
            `cannot reach Dokploy at ${cfg.dokployUrl} (${reason(e)}); is the bridge on the same Docker network as Dokploy?`,
            { cause: e },
          );
        }
      },
      sleep,
    ).catch((e) => {
      // Callers see a plain Error for "no answer", as before.
      throw e instanceof NetworkError ? new Error(e.message, { cause: e.cause }) : e;
    });
    const text = await res.text();
    if (!res.ok) {
      const hint = res.status === 401 || res.status === 403 ? " (is DOKPLOY_API_KEY valid?)" : "";
      throw new HttpError(
        `Dokploy ${method} ${path} -> ${res.status} ${text.slice(0, 300)}${hint}`,
        res.status,
      );
    }
    return parseJson(text, `Dokploy ${method} ${path}`, "; is DOKPLOY_URL Dokploy's own address?");
  };
}

const b64url = (b) => Buffer.from(b).toString("base64url");

// GitHub's rate limits answer 403 or 429. Retry-After (seconds) or X-RateLimit-Reset (epoch
// seconds) say when to come back; without either, a minute.
function rateLimit(res, text, now) {
  const h = (k) => res.headers?.get?.(k);
  const limited =
    res.status === 429 ||
    (res.status === 403 && (h("x-ratelimit-remaining") === "0" || /rate limit/i.test(text)));
  if (!limited) return null;
  const after = Number(h("retry-after"));
  const reset = Number(h("x-ratelimit-reset"));
  if (Number.isFinite(after) && after > 0) return now + after * 1000;
  if (Number.isFinite(reset) && reset * 1000 > now) return reset * 1000;
  return now + 60000;
}

export function createGitHub({
  cfg,
  log,
  dk,
  fetchImpl = fetch,
  sleep = realSleep,
  now = Date.now,
}) {
  const tokens = {}; // githubId -> { token, exp, api }
  const providers = {}; // githubId -> Dokploy GitHub provider (app id, installation id, private key)
  let fakeId = 0;
  let pausedUntil = 0; // GitHub's rate limit: no calls before this time

  const send = (url, init) =>
    fetchImpl(url, { ...init, signal: AbortSignal.timeout(30000) }).catch((e) => {
      throw new NetworkError(`cannot reach GitHub (${reason(e)})`, { cause: e });
    });

  async function token(githubId) {
    let t = tokens[githubId];
    if (t && now() < t.exp) return t;
    const p = (providers[githubId] ||= await dk(
      "GET",
      `github.one?githubId=${encodeURIComponent(githubId)}`,
    ));
    if (!p?.githubPrivateKey) {
      delete providers[githubId];
      throw new Error(
        "the Dokploy API key cannot read the GitHub App private key: use an API key of an owner or admin",
      );
    }
    const api =
      cfg.githubApi ||
      (/(^|\.)github\.com$/.test(new URL(p.githubUrl || "https://github.com").host)
        ? "https://api.github.com"
        : `${p.githubUrl.replace(/\/$/, "")}/api/v3`);
    const sec = Math.floor(now() / 1000);
    const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({ iat: sec - 60, exp: sec + 540, iss: String(p.githubAppId) }),
    );
    const sig = crypto
      .createSign("RSA-SHA256")
      .update(`${head}.${claims}`)
      .sign(p.githubPrivateKey)
      .toString("base64url");
    // Asking for a token again changes nothing, so it is retried like a read.
    const r = await withRetries(
      "PUT",
      () =>
        send(`${api}/app/installations/${p.githubInstallationId}/access_tokens`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${head}.${claims}.${sig}`,
            accept: "application/vnd.github+json",
            "user-agent": UA,
          },
        }),
      sleep,
    ).catch(unwrap);
    if (!r.ok) {
      // The App's key may have been changed in Dokploy: read the provider again next time.
      if (r.status === 401) delete providers[githubId];
      throw new HttpError(
        `GitHub installation token -> ${r.status} ${(await r.text()).slice(0, 200)}`,
        r.status,
      );
    }
    t = tokens[githubId] = { token: (await r.json()).token, exp: now() + 50 * 60 * 1000, api };
    return t;
  }

  async function call(githubId, method, path, body) {
    const t = await token(githubId);
    return withRetries(
      method,
      () =>
        send(`${t.api}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${t.token}`,
            accept: "application/vnd.github+json",
            "x-github-api-version": "2022-11-28",
            "user-agent": UA,
            "content-type": "application/json",
          },
          body: body ? JSON.stringify(body) : undefined,
        }),
      sleep,
    ).catch(unwrap);
  }

  return async function gh(githubId, method, path, body) {
    if (cfg.dryRun && isWrite(method)) {
      log.info(`[dry-run] GitHub ${method} ${path}`);
      return method === "DELETE" ? null : { id: --fakeId };
    }
    if (now() < pausedUntil) {
      throw new HttpError(
        `GitHub rate limit: no calls until ${new Date(pausedUntil).toISOString()}`,
        429,
        { rateLimited: true, retryAt: pausedUntil },
      );
    }
    let res = await call(githubId, method, path, body);
    if (res.status === 401) {
      // A token GitHub no longer takes (revoked, or the App's key changed): get a new one, once.
      delete tokens[githubId];
      delete providers[githubId];
      res = await call(githubId, method, path, body);
    }
    const text = await res.text();
    if (!res.ok) {
      const retryAt = rateLimit(res, text, now());
      if (retryAt) {
        pausedUntil = Math.max(pausedUntil, retryAt);
        log.info(
          `GitHub rate limit reached; no GitHub calls until ${new Date(pausedUntil).toISOString()}`,
        );
        throw new HttpError(`GitHub ${method} ${path} -> ${res.status} rate limited`, res.status, {
          rateLimited: true,
          retryAt: pausedUntil,
        });
      }
      const permission = res.status === 403 && /not accessible by integration/i.test(text);
      const hint = permission
        ? ' (the GitHub App is missing a permission: see README "GitHub App permissions")'
        : "";
      throw new HttpError(
        `GitHub ${method} ${path} -> ${res.status} ${text.slice(0, 200)}${hint}`,
        res.status,
        { permission },
      );
    }
    return parseJson(text, `GitHub ${method} ${path}`);
  };
}

// Cloudflare's Access API: cf(method, path, body), with path below the account's access/. Returns
// the answer's `result`; a list comes whole, page after page.
export function createCloudflare({ cfg, log, fetchImpl = fetch, sleep = realSleep }) {
  let fakeId = 0;
  const base = `https://api.cloudflare.com/client/v4/accounts/${cfg.access.account}/access`;

  async function call(method, path, body) {
    const res = await withRetries(
      method,
      () =>
        fetchImpl(`${base}/${path}`, {
          method,
          headers: {
            authorization: `Bearer ${cfg.access.token}`,
            "content-type": "application/json",
            "user-agent": UA,
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(30000),
        }).catch((e) => {
          throw new NetworkError(`cannot reach Cloudflare (${reason(e)})`, { cause: e });
        }),
      sleep,
    ).catch(unwrap);
    const text = await res.text();
    if (!res.ok) {
      const hint =
        res.status === 401 || res.status === 403
          ? ' (is CLOUDFLARE_API_TOKEN valid, with the permissions in README "Cloudflare Access"?)'
          : "";
      throw new HttpError(
        `Cloudflare ${method} ${path} -> ${res.status} ${text.slice(0, 300)}${hint}`,
        res.status,
      );
    }
    return parseJson(text, `Cloudflare ${method} ${path}`);
  }

  return async function cf(method, path, body) {
    if (cfg.dryRun && isWrite(method)) {
      log.info(`[dry-run] Cloudflare ${method} ${path} ${body?.name || ""}`);
      return method === "DELETE" ? null : { id: `dry-run-${++fakeId}` };
    }
    if (method !== "GET") return (await call(method, path, body))?.result;
    const all = [];
    for (let page = 1; ; page++) {
      const answer = await call("GET", `${path}?page=${page}&per_page=100`);
      if (!Array.isArray(answer?.result))
        throw new Error(`Cloudflare GET ${path} did not answer with a list`);
      all.push(...answer.result);
      const pages = answer.result_info?.total_pages;
      if (pages ? page >= pages : answer.result.length < 100) return all;
    }
  };
}

function unwrap(e) {
  throw e instanceof NetworkError ? new Error(e.message, { cause: e.cause }) : e;
}
