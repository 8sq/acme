export interface Address {
  version: 4 | 6;
  bytes: Uint8Array;
}

// Dotted decimal only: no `127.1`, hex or octal, no leading zeros.
const ipv4Pattern =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const groupPattern = /^[\da-f]{1,4}$/iu;
const portPattern = /^\d{1,5}$/u;

const parseIpv4Bytes = (text: string) => {
  if (!ipv4Pattern.test(text)) return null;

  return Uint8Array.from(text.split("."), Number);
};

const parseGroups = (text: string) => {
  if (text === "") return [];

  const groups = text.split(":");
  if (!groups.every((group) => groupPattern.test(group))) return null;

  return groups.map((group) => Number.parseInt(group, 16));
};

const parseIpv6Bytes = (text: string) => {
  let head = text;
  let tail: number[] = [];
  if (text.includes(".")) {
    const lastColon = text.lastIndexOf(":");
    const ipv4 = parseIpv4Bytes(text.slice(lastColon + 1));
    if (!ipv4) return null;

    const view = new DataView(ipv4.buffer);
    tail = [view.getUint16(0), view.getUint16(2)];
    // Keeps a `::` that ends right before the IPv4 part.
    head = text.slice(
      0,
      text[lastColon - 1] === ":" ? lastColon + 1 : lastColon,
    );
  }

  const halves = head.split("::");
  if (halves.length > 2) return null;

  const [left = "", right] = halves;
  const leftGroups = parseGroups(left);
  const rightGroups = right === undefined ? [] : parseGroups(right);
  if (!leftGroups || !rightGroups) return null;

  const count = leftGroups.length + rightGroups.length + tail.length;
  const isCompressed = right !== undefined;
  if (isCompressed ? count > 7 : count !== 8) return null;

  const zeros = Array.from({ length: 8 - count }, () => 0);
  const groups = [...leftGroups, ...zeros, ...rightGroups, ...tail];
  const bytes = new Uint8Array(16);
  const view = new DataView(bytes.buffer);
  for (const [index, group] of groups.entries())
    view.setUint16(index * 2, group);
  return bytes;
};

const isMapped = (bytes: Uint8Array) => {
  return (
    bytes.subarray(0, 10).every((byte) => byte === 0) &&
    bytes[10] === 255 &&
    bytes[11] === 255
  );
};

/**
 * A plain IPv4 or IPv6 address; IPv4-mapped IPv6 folds to IPv4.
 */
export const parseIp = (text: string): Address | null => {
  const ipv4 = parseIpv4Bytes(text);
  if (ipv4) return { version: 4, bytes: ipv4 };

  const ipv6 = parseIpv6Bytes(text);
  if (!ipv6) return null;

  return isMapped(ipv6)
    ? { version: 4, bytes: ipv6.slice(12) }
    : { version: 6, bytes: ipv6 };
};

const isPort = (text: string) => {
  return portPattern.test(text) && Number(text) <= 65_535;
};

const stripZone = (text: string) => {
  const zone = text.indexOf("%");
  return zone === -1 ? text : text.slice(0, zone);
};

/**
 * Also takes `ip:port`, `[v6]`, `[v6]:port` and a zone id, which is dropped.
 */
export const parseHop = (text: string): Address | null => {
  const bracketed = /^\[([^\]]*)\](?::(.*))?$/u.exec(text);
  if (bracketed) {
    const [, inside = "", port] = bracketed;
    if (port !== undefined && !isPort(port)) return null;

    return inside.includes(":") ? parseIp(stripZone(inside)) : null;
  }

  const colons = text.split(":").length - 1;
  if (colons === 1) {
    const [host = "", port = ""] = text.split(":");
    const address = isPort(port) ? parseIp(host) : null;
    return address?.version === 4 ? address : null;
  }

  return colons === 0 ? parseIp(text) : parseIp(stripZone(text));
};

/**
 * Dotted IPv4, or IPv6 as eight hex groups.
 */
export const formatAddress = ({ version, bytes }: Address) => {
  if (version === 4) return bytes.join(".");

  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const groups = Array.from({ length: 8 }, (_unused, index) => {
    return view.getUint16(index * 2).toString(16);
  });
  return groups.join(":");
};

/**
 * What a limit counts by: the IPv4 address, or the IPv6 /64.
 */
export const getAddressKey = (address: Address) => {
  if (address.version === 4) return formatAddress(address);

  const prefix = formatAddress(address).split(":").slice(0, 4);
  return `${prefix.join(":")}::/64`;
};
