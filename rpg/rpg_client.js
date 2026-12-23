// rpg/rpg_client.js
//
// Lightweight client for TPPC RPG pages.
// Logs in and reuses cookies for scraping leaderboards.

import { setTimeout as delay } from "node:timers/promises";
import { logger } from "../shared/logger.js";
import { metrics } from "../shared/metrics.js";

const MAX_RPG_REDIRECTS = 5;

let rpgFetchQueue = Promise.resolve();

// One deadline covers queueing, login, redirects, and reading the response body.
// A slow upstream must not give every queued command a new full timeout.
function withRpgLock(timeoutMs, fn) {
  const controller = new AbortController();
  const { signal } = controller;
  const next = rpgFetchQueue.then(() => {
    signal.throwIfAborted();
    return fn(signal);
  });
  rpgFetchQueue = next.catch(() => {});
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(new DOMException("RPG request timed out.", "TimeoutError"));
      reject(signal.reason);
    }, timeoutMs);
  });
  return Promise.race([next, expired]).finally(() => clearTimeout(timer));
}

function ensureFetch() {
  if (typeof fetch !== "function") {
    throw new Error("Global fetch() not available. Use Node 18+ or add a fetch polyfill.");
  }
}

function parseCookiePair(setCookieLine) {
  const first = String(setCookieLine || "").split(";")[0];
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (!name) return null;
  return [name, value];
}

function getSetCookiesFromResponse(res) {
  try {
    if (typeof res?.headers?.getSetCookie === "function") {
      return res.headers.getSetCookie() || [];
    }
  } catch {}

  try {
    if (typeof res?.headers?.raw === "function") {
      const raw = res.headers.raw();
      const sc = raw?.["set-cookie"];
      if (Array.isArray(sc)) return sc;
    }
  } catch {}

  try {
    const single = res?.headers?.get?.("set-cookie");
    if (single) return [single];
  } catch {}

  return [];
}

export class RpgClient {
  constructor({
    baseUrl = "https://www.tppcrpg.net",
    username = process.env.RPG_USERNAME,
    password = process.env.RPG_PASSWORD,
    timeoutMs = 8_000,
  } = {}) {
    ensureFetch();

    if (!username || !password) {
      throw new Error("RpgClient missing credentials (RPG_USERNAME / RPG_PASSWORD).");
    }

    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.username = username;
    this.password = password;
    this.timeoutMs = timeoutMs;

    this.cookies = new Map(); // name -> value
    this.loggedIn = false;
  }

  _cookieHeader() {
    if (!this.cookies.size) return "";
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  _updateCookies(res) {
    const setCookies = getSetCookiesFromResponse(res);
    for (const sc of setCookies) {
      const pair = parseCookiePair(sc);
      if (!pair) continue;
      const [name, value] = pair;
      this.cookies.set(name, value);
    }
  }

  async _fetch(pathOrUrl, { method = "GET", headers = {}, body = null, signal } = {}) {
    const url = new URL(pathOrUrl, this.baseUrl);
    if (url.origin !== new URL(this.baseUrl).origin) throw new Error("Unexpected RPG origin.");
    signal ??= AbortSignal.timeout(this.timeoutMs);
    signal.throwIfAborted();
    const cookie = this._cookieHeader();
    try {
      const res = await fetch(url.href, {
        method,
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; SpectreonBot/1.0; +https://www.tppcrpg.net/)",
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body,
        redirect: "manual",
        signal,
      });
      void metrics.increment("rpg.fetch", { status: "ok", method });
      void metrics.incrementExternalFetch("rpg", "ok");
      this._updateCookies(res);
      return res;
    } catch (err) {
      void metrics.increment("rpg.fetch", { status: "error", method });
      void metrics.incrementExternalFetch("rpg", "error");
      logger.error("rpg.fetch.error", {
        path: url.pathname, method, error: logger.serializeError(err),
      });
      throw err;
    }
  }

  async login({ force = false, signal } = {}) {
    // Reuse the server session until TPPC actually asks us to sign in again.
    if (!force && this.loggedIn) return true;
    this.loggedIn = false;
    if (force) this.cookies.clear();

    const form = new URLSearchParams();
    form.set("LoginID", this.username);
    form.set("NewPass", this.password);

    const res = await this._fetch("/login.php", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal,
    });

    const ok = res.status === 200 || res.status === 302;
    if (!ok) {
      await res.body?.cancel();
      logger.error("rpg.login.error", {
        status: res.status,
      });
      throw new Error(`RPG login failed (HTTP ${res.status}).`);
    }

    const bodyText = await res.text();
    if ((bodyText && !bodyText.includes("Logout")) || /login\.php/i.test(res.headers?.get?.("location") ?? "")) {
      logger.error("rpg.login.error", {
        status: res.status,
        reason: "login-rejected",
      });
      throw new Error("RPG login rejected.");
    }

    this.loggedIn = true;
    return true;
  }

  async fetchPage(pathOrUrl, { retryGatewayErrors = false } = {}) {
    return withRpgLock(this.timeoutMs, async signal => {
      await this.login({ signal });
      const ctx = {
        pathOrUrl, method: "GET", headers: {}, body: null, signal,
        allowLoginRetry: true, redirectsRemaining: MAX_RPG_REDIRECTS,
      };
      // Read the body inside the same retry budget. A connection can drop
      // after the headers arrive. Keep login and redirect handling outside it.
      let res, body;
      try {
        res = await this._fetch(pathOrUrl, ctx);
        if (res.ok) body = await res.text();
      } catch (error) {
        const code = error.cause?.code ?? error.code;
        if (signal.aborted || !["ECONNRESET", "EPIPE", "EAI_AGAIN", "UND_ERR_SOCKET"].includes(code)) throw error;
        return this._resolveResponse(await this._fetch(pathOrUrl, ctx), ctx);
      }
      if (retryGatewayErrors && [502, 503, 504].includes(res.status) &&
          !res.headers.has("retry-after") && !res.headers.has("cf-mitigated")) {
        await res.body?.cancel();
        await delay(250, undefined, { signal });
        res = await this._fetch(pathOrUrl, ctx);
      }
      return this._resolveResponse(res, ctx, body);
    });
  }

  async fetchForm(pathOrUrl, form) {
    return withRpgLock(this.timeoutMs, async signal => {
      await this.login({ signal });
      const ctx = {
        pathOrUrl, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: typeof form === "string" ? form : form?.toString?.() ?? "", signal,
        allowLoginRetry: true, redirectsRemaining: MAX_RPG_REDIRECTS,
      };
      return this._resolveResponse(await this._fetch(pathOrUrl, ctx), ctx);
    });
  }

  async _retryLogin(ctx) {
    this.loggedIn = false;
    if (!ctx.allowLoginRetry || ctx.redirectsRemaining <= 0) {
      throw new Error("TPPC returned to login after a session refresh.");
    }
    await this.login({ force: true, signal: ctx.signal });
    const retry = await this._fetch(ctx.pathOrUrl, ctx);
    return this._resolveResponse(retry, {
      ...ctx, allowLoginRetry: false, redirectsRemaining: ctx.redirectsRemaining - 1,
    });
  }

  async _resolveResponse(res, ctx, body) {
    if (res.ok) {
      const html = body ?? await res.text();
      // An expired session can also land directly on the sign-in form.
      // Only replay reads when the response itself is a login page.
      if (ctx.method === "GET" && /<input\b[^>]*\bname\s*=\s*["']?LoginID\b/i.test(html)
          && /<form\b[^>]*\baction\s*=\s*["']?[^>]*login\.php/i.test(html)) {
        return this._retryLogin(ctx);
      }
      return html;
    }

    await res.body?.cancel();
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.("location");
      if (location && ctx.redirectsRemaining <= 0) {
        logger.error("rpg.fetch.error", {
          status: res.status,
          reason: "redirect-limit",
        });
        throw new Error(`RPG fetch exceeded redirect limit (${MAX_RPG_REDIRECTS}).`);
      }
      if (location && /login\.php/i.test(location)) {
        return this._retryLogin(ctx);
      }

      if (location) {
        const nextRes = await this._fetch(location, { method: "GET", signal: ctx.signal });
        return this._resolveResponse(nextRes, {
          pathOrUrl: location, signal: ctx.signal,
          method: "GET",
          headers: {},
          body: null,
          allowLoginRetry: ctx.allowLoginRetry,
          redirectsRemaining: ctx.redirectsRemaining - 1,
        });
      }

      logger.error("rpg.fetch.error", {
        status: res.status,
        reason: "redirect-missing-location",
        url: String(ctx.pathOrUrl),
      });
      throw new Error(`RPG fetch failed (HTTP ${res.status}).`);
    }

    logger.error("rpg.fetch.error", {
      status: res.status,
      reason: "http-error",
      url: String(ctx.pathOrUrl),
    });
    throw Object.assign(new Error(`RPG fetch failed (HTTP ${res.status}).`), { status: res.status });
  }
}

export const __testables = {
  parseCookiePair,
  getSetCookiesFromResponse,
};
