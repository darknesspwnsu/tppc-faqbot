import { describe, expect, it } from "vitest";
import { responseError, withFetchContext } from "../../shared/external_fetch_error.js";

const url = "https://forums.tppc.info/private.php?token=secret";
const response = (status, headers = {}) => ({ status, headers: new Headers(headers) });

describe("upstream failure classification", () => {
  it("recognizes Cloudflare's challenge header without retaining sensitive request data", () => {
    const error = responseError(response(403, { "cf-mitigated": "challenge" }), { url, body: "secret body" });
    expect(error).toMatchObject({ code: "CLOUDFLARE_CHALLENGE", expected: true, status: 403, host: "forums.tppc.info" });
    expect(JSON.stringify(error)).not.toMatch(/secret|private\.php/);
    expect(error.message).not.toMatch(/secret|private\.php/);
  });

  it("detects a challenge document returned with HTTP 200", () => {
    const error = responseError(response(200), {
      url: "https://wiki.tppc.info/Main_Page",
      body: '<html><script>window._cf_chl_opt = {cType:"managed"};</script></html>',
    });
    expect(error).toMatchObject({ code: "CLOUDFLARE_CHALLENGE", host: "wiki.tppc.info", status: 200 });
  });

  it.each([403, 429, 500])("keeps ordinary HTTP %s separate from Cloudflare challenges", (status) => {
    const error = responseError(response(status, { server: "cloudflare", "cf-ray": "example" }), {
      url, body: "Access denied",
    });
    expect(error).toMatchObject({ code: "HTTP_ERROR", expected: false, status });
  });

  it("does not confuse Cloudflare discussion or background detection scripts with a challenge", () => {
    expect(responseError(response(200), {
      url,
      body: '<title>TPPC Forums</title><p>window._cf_chl_opt = is a challenge option</p><script src="/cdn-cgi/challenge-platform/scripts/jsd/main.js"></script>',
    })).toBeNull();
  });

  it("preserves a network failure's cause without attributing timeouts to Cloudflare", () => {
    const cause = Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    const original = new TypeError("fetch failed", { cause });
    expect(withFetchContext(original, { url })).toMatchObject({ code: "NETWORK_ERROR", cause: original, expected: false });
    expect(withFetchContext(original, { url, timedOut: true })).toMatchObject({ code: "TIMEOUT", expected: false });
  });
});
