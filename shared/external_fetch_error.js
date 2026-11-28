// Bounded diagnostics for upstream requests. Never retain response bodies or URLs.

export class ExternalFetchError extends Error {
  constructor(message, { code, host, status, expected = false, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ExternalFetchError";
    this.code = code;
    this.host = host;
    if (Number.isInteger(status)) this.status = status;
    this.expected = expected;
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return "unknown";
  }
}

export function responseError(response, { url, body = "", allowRedirects = false } = {}) {
  const status = response.status;
  const host = hostOf(response.url || url);
  // cf-mitigated is Cloudflare's documented challenge indicator. A server/CF-Ray
  // header, generic 403/429, or timeout does not prove a Cloudflare challenge.
  const mitigated = response.headers?.get?.("cf-mitigated");
  const sample = String(body).slice(0, 65_536);
  const challengeHtml = /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?\b(?:window\.)?_cf_chl_opt\s*=/i.test(sample) ||
    (/<title>\s*Just a moment[\s.!]*<\/title>/i.test(sample) &&
      /["']\/?cdn-cgi\/challenge-platform\//i.test(sample));
  if (String(mitigated || "").trim().toLowerCase() === "challenge" || challengeHtml) {
    return new ExternalFetchError(`Cloudflare challenge blocked access to ${host} (HTTP ${status})`, {
      code: "CLOUDFLARE_CHALLENGE", host, status, expected: true,
    });
  }
  if (status >= 200 && status < 300) return null;
  if (allowRedirects && status >= 300 && status < 400) return null;
  return new ExternalFetchError(`HTTP ${status} from ${host}`, { code: "HTTP_ERROR", host, status });
}

export function withFetchContext(error, { url, status, timedOut = false } = {}) {
  if (error instanceof ExternalFetchError) return error;
  const timeout = timedOut || error?.name === "AbortError" || error?.name === "TimeoutError" ||
    /^(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)$/.test(error?.cause?.code || error?.code || "");
  const host = hostOf(url);
  return new ExternalFetchError(`${timeout ? "Request timed out" : "Network request failed"} for ${host}`, {
    code: timeout ? "TIMEOUT" : "NETWORK_ERROR", host, status, cause: error,
  });
}

export function externalFetchErrorTags(error) {
  return {
    error_code: error.code,
    host: error.host,
    http_status: error.status,
  };
}
