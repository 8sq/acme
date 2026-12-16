// Gives back what browsers send in `Origin`, so callers can compare with `===`.
export const parsePublicOrigin = (value = "") => {
  if (value === "") return null;

  const url = URL.parse(value);
  const isHttp = url?.protocol === "http:" || url?.protocol === "https:";
  const isOrigin = value === url?.origin || value === `${url?.origin}/`;
  // React Router reads a `*` in its allowed origins as a wildcard.
  if (!url || !isHttp || !isOrigin || value.includes("*")) {
    const rule = "must be an http(s) origin such as https://example.com";
    const message = `PUBLIC_ORIGIN ${rule}, not ${JSON.stringify(value)}`;
    throw new Error(message);
  }

  return url.origin;
};
