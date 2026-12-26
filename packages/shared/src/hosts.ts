export interface AllowedHost {
  hostname: string;
  /**
   * Null for the scheme's default.
   */
  port: number | null;
}

/**
 * Null allows any host.
 */
export type AllowedHosts = readonly AllowedHost[] | null;

const entryPattern = /^(\[[^\]]+\]|[^\s/\\?#@%:*[\]]+)(?::(\d{1,5}))?$/u;
// As `URL` normalizes it, without empty labels or a trailing dot.
const hostnamePattern = /^(?:[\da-z-]+(?:\.[\da-z-]+)*|\[[\da-f:]+\])$/u;

export const isHostPort = (text: string) => {
  const port = Number(text);
  return port >= 1 && port <= 65_535;
};

const parseEntry = (entry: string): AllowedHost => {
  const [, name = "", port] = entryPattern.exec(entry) ?? [];
  const hostname = URL.parse(`http://${name}`)?.hostname ?? "";
  const hasValidPort = port === undefined || isHostPort(port);
  if (!hostnamePattern.test(hostname) || !hasValidPort) {
    const rule = "needs comma-separated hosts such as example.com";
    throw new Error(`ALLOWED_HOSTS ${rule}, not ${JSON.stringify(entry)}`);
  }

  return { hostname, port: port === undefined ? null : Number(port) };
};

/**
 * Throws naming the first entry that is not `host` or `host:port`.
 */
export const parseAllowedHosts = (value: unknown = ""): AllowedHosts => {
  // A Worker var can hold JSON.
  if (typeof value !== "string") {
    throw new TypeError("ALLOWED_HOSTS must be a string");
  }

  const list = value.trim();
  if (list === "" || list === "*") return null;

  return list.split(",").map((entry) => parseEntry(entry.trim()));
};

const isAllowedHost = (allowedHosts: AllowedHosts, url: URL) => {
  if (allowedHosts === null) return true;

  const defaultPort = url.protocol === "https:" ? 443 : 80;
  const urlPort = url.port === "" ? defaultPort : Number(url.port);
  return allowedHosts.some(({ hostname, port }) => {
    return hostname === url.hostname && (port ?? defaultPort) === urlPort;
  });
};

/**
 * Docker and Kubernetes probe by `localhost` or pod address, on any host.
 */
export const isHealthProbe = (method: string, url: URL) => {
  const isRead = method === "GET" || method === "HEAD";
  return isRead && url.pathname === "/_health";
};

const refuse = (status: number, text: string) => {
  const headers = {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "X-Robots-Tag": "noindex",
  };
  return new Response(text, { status, headers });
};

export const refuseHost = () => refuse(400, "Bad request");

export const refuseService = () => refuse(503, "Service unavailable");

export const checkHost = (
  allowedHosts: AllowedHosts,
  method: string,
  url: URL,
) => {
  const isAllowed =
    isHealthProbe(method, url) || isAllowedHost(allowedHosts, url);
  return isAllowed ? null : refuseHost();
};
