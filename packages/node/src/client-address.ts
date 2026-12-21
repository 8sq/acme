import { BlockList } from "node:net";
import {
  type Address,
  formatAddress,
  getAddressKey,
  parseHop,
  parseIp,
} from "@acme/shared/address";

export interface TrustedProxies {
  ranges: BlockList;
  unix: boolean;
}

const getFamily = ({ version }: Address) => {
  return version === 4 ? "ipv4" : "ipv6";
};

const isIn = (list: BlockList, address: Address) => {
  return list.check(formatAddress(address), getFamily(address));
};

const prefixPattern = /^\d{1,3}$/u;

const parsePrefix = (text: string | undefined, width: number) => {
  if (text === undefined) return width;

  return prefixPattern.test(text) ? Number(text) : Number.NaN;
};

const addRange = (ranges: BlockList, entry: string) => {
  const [text = "", prefixText, extra] = entry.split("/");
  const address = parseIp(text);
  const width = address?.version === 4 ? 32 : 128;
  const prefix = parsePrefix(prefixText, width);
  // Written as IPv6, a mapped range would need its prefix moved too.
  const isMapped = address?.version === 4 && text.includes(":");
  if (!address || isMapped || extra !== undefined || !(prefix <= width)) {
    const rule = "needs comma-separated CIDRs or unix";
    throw new Error(`TRUSTED_PROXIES ${rule}, not ${JSON.stringify(entry)}`);
  }
  if (prefix === 0) {
    const message = `TRUSTED_PROXIES must not trust every address: ${entry}`;
    throw new Error(message);
  }

  ranges.addSubnet(formatAddress(address), prefix, getFamily(address));
};

// Unset or empty trusts no proxy. `unix` trusts requests over a Unix socket.
export const parseTrustedProxies = (value = ""): TrustedProxies => {
  const trusted = { ranges: new BlockList(), unix: false };
  if (value.trim() === "") return trusted;

  for (const entry of value.split(",").map((part) => part.trim())) {
    if (entry === "unix") {
      trusted.unix = true;
    } else {
      addRange(trusted.ranges, entry);
    }
  }
  return trusted;
};

const privateRanges = new BlockList();
for (const [network, prefix] of [
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  privateRanges.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  privateRanges.addSubnet(network, prefix, "ipv6");
}

let hasLoggedUnknown = false;
let hasWarnedForwarded = false;

const countAsUnknown = (what: string) => {
  if (!hasLoggedUnknown) {
    hasLoggedUnknown = true;
    console.warn(`rate limits count ${what} as one client, "unknown"`);
  }
  return "unknown";
};

const warnForwarded = (peer: Address) => {
  if (hasWarnedForwarded) return;

  hasWarnedForwarded = true;
  const proxy = formatAddress(peer);
  const advice = "a proxy probably missing from TRUSTED_PROXIES";
  console.warn(`X-Forwarded-For came from ${proxy}, ${advice}`);
};

const resolveForwarded = (
  peer: Address | null,
  forwardedFor: string | null,
  trusted: TrustedProxies,
) => {
  const hops = (forwardedFor ?? "").split(",").map((hop) => hop.trim());
  if (hops.every((hop) => hop === "")) {
    return countAsUnknown(
      "requests from a trusted proxy without X-Forwarded-For",
    );
  }

  // A client can only prepend: walk from the proxy's end.
  for (const hop of hops.toReversed()) {
    const address = parseHop(hop);
    if (!address) {
      return countAsUnknown("X-Forwarded-For hops that are not addresses");
    }
    if (!isIn(trusted.ranges, address)) return getAddressKey(address);
  }
  return peer
    ? getAddressKey(peer)
    : countAsUnknown("requests through trusted proxies alone");
};

// An empty `peer` is a Unix socket.
export const resolveClientAddress = (
  peer: string,
  forwardedFor: string | null,
  trusted: TrustedProxies,
) => {
  const isUnix = peer === "";
  const address = isUnix ? null : parseHop(peer);
  if (!isUnix && !address)
    return countAsUnknown("peers that are not addresses");

  const isTrusted = address ? isIn(trusted.ranges, address) : trusted.unix;
  if (isTrusted) return resolveForwarded(address, forwardedFor, trusted);

  if (!address) {
    return countAsUnknown("requests over a Unix socket TRUSTED_PROXIES lacks");
  }
  if (forwardedFor !== null && isIn(privateRanges, address)) {
    warnForwarded(address);
  }
  return getAddressKey(address);
};
