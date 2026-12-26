import { BlockList } from "node:net";
import {
  type Address,
  formatAddress,
  getAddressKey,
  parseHop,
  parseIp,
} from "@acme/shared/address";

const getFamily = ({ version }: Address) => {
  return version === 4 ? "ipv4" : "ipv6";
};

export const isIn = (list: BlockList, address: Address) => {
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
    const rule = "needs comma-separated CIDRs";
    throw new Error(`TRUSTED_PROXIES ${rule}, not ${JSON.stringify(entry)}`);
  }
  if (prefix === 0) {
    const message = `TRUSTED_PROXIES must not trust every address: ${entry}`;
    throw new Error(message);
  }

  ranges.addSubnet(formatAddress(address), prefix, getFamily(address));
};

// Unset or empty trusts no proxy.
export const parseTrustedProxies = (value = "") => {
  const trusted = new BlockList();
  if (value.trim() === "") return trusted;

  for (const entry of value.split(",").map((part) => part.trim())) {
    addRange(trusted, entry);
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

export const isPrivate = (address: Address) => {
  return isIn(privateRanges, address);
};

const loggedCauses = new Set<string>();
let hasWarnedForwarded = false;

const countAsUnknown = (cause: string) => {
  if (!loggedCauses.has(cause)) {
    loggedCauses.add(cause);
    console.warn(`rate limits count ${cause} as one client, "unknown"`);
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
  peer: Address,
  forwardedFor: string | null,
  trusted: BlockList,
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
    if (!isIn(trusted, address)) return getAddressKey(address);
  }
  return getAddressKey(peer);
};

// A connection the client already reset has an empty `peer`: never trust it.
export const resolveClientAddress = (
  peer: string,
  forwardedFor: string | null,
  trusted: BlockList,
) => {
  if (peer === "") {
    return countAsUnknown("requests whose connection already closed");
  }

  const address = parseHop(peer);
  if (!address) return countAsUnknown("peers that are not addresses");

  if (isIn(trusted, address)) {
    return resolveForwarded(address, forwardedFor, trusted);
  }

  if (forwardedFor !== null && isPrivate(address)) {
    warnForwarded(address);
  }
  return getAddressKey(address);
};
