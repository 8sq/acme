/// <reference path="./globals.d.ts" />
import { parseHop } from "@acme/shared/address";
import {
  checkHost,
  isHostPort,
  parseAllowedHosts,
  refuseHost,
} from "@acme/shared/hosts";
import { isIn, isPrivate } from "./client-address.ts";
import { trustedProxies } from "./trusted-proxies.ts";

// Vite's own `server.allowedHosts` guards the dev server.
const allowedHosts = parseAllowedHosts(
  __ACME_DEV_SERVER__ ? "" : process.env.ALLOWED_HOSTS,
);

const hostPattern = /^(?:[\dA-Za-z.-]+|\[[\d:A-Fa-f.]+\])(?::(\d{1,5}))?$/u;

const isHostHeader = (host: string) => {
  const match = hostPattern.exec(host);
  return match !== null && (match[1] === undefined || isHostPort(match[1]));
};

const warnedCauses = new Set<string>();

const warnOnce = (cause: string, message: string) => {
  if (warnedCauses.has(cause)) return;

  warnedCauses.add(cause);
  console.warn(message);
};

// The last value counts: the nearest proxy set it, a client can only prepend.
const readForwardedScheme = (forwardedProto: string | null) => {
  if (forwardedProto === null) {
    const message =
      "a trusted proxy sent no X-Forwarded-Proto: HTTPS page forms answer 400";
    warnOnce("missing", message);
    return null;
  }

  const scheme = forwardedProto.split(",").at(-1)?.trim().toLowerCase();
  if (scheme === "http" || scheme === "https") return `${scheme}:`;

  const message =
    "a trusted proxy sent an X-Forwarded-Proto that is not http or https";
  warnOnce("invalid", message);
  return null;
};

// A connection the client already reset has an empty `peer`: never trust it.
const getScheme = (
  connectionScheme: string,
  peer: string,
  forwardedProto: string | null,
) => {
  const address = parseHop(peer);
  if (!address) return connectionScheme;

  if (isIn(trustedProxies, address)) {
    return readForwardedScheme(forwardedProto) ?? connectionScheme;
  }

  if (forwardedProto !== null && isPrivate(address)) {
    const advice = "a proxy probably missing from TRUSTED_PROXIES";
    const message = `X-Forwarded-Proto came from ${peer}, ${advice}: HTTPS page forms answer 400`;
    warnOnce("untrusted", message);
  }
  return connectionScheme;
};

/**
 * The request with the URL its browser used, or the response refusing its host.
 */
export const receiveRequest = (request: Request, peer = "") => {
  const { headers, method } = request;
  const url = new URL(request.url);
  const host = headers.get("Host") ?? "";
  // An absolute target or an empty Host gives the URL another host.
  const isSameHost =
    isHostHeader(host) &&
    URL.parse(`${url.protocol}//${host}`)?.host === url.host;
  if (!isSameHost || url.username !== "" || url.password !== "") {
    return refuseHost();
  }

  const forwardedProto = headers.get("X-Forwarded-Proto");
  const scheme = getScheme(url.protocol, peer, forwardedProto);
  // From the raw header: `url` has already dropped the port 80 of `a.test:80`.
  const { origin } = new URL(`${scheme}//${host}`);
  const publicUrl = new URL(`${origin}${url.pathname}${url.search}`);
  const refusal = checkHost(allowedHosts, method, publicUrl);
  return refusal ?? new Request(publicUrl, request);
};

// Node refuses to start on an invalid list.
export const checkAllowedHosts = () => undefined;
