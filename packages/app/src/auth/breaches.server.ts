import { createHash } from "node:crypto";

const rangeUrl = "https://api.pwnedpasswords.com/range/";
const timeoutMs = 2000;

export const breachedError =
  "This password appears in known data breaches. Choose another.";

const readRange = async (prefix: string) => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`no answer within ${timeoutMs} ms`));
  }, timeoutMs);
  try {
    // Padding hides from onlookers how many hashes the range holds.
    const response = await fetch(`${rangeUrl}${prefix}`, {
      // workerd sends no User-Agent of its own, and HIBP may refuse none.
      headers: { "Add-Padding": "true", "User-Agent": "password-breach-check" },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    return await response.text();
  } finally {
    clearTimeout(timer);
  }
};

// Fails open: an error or a 2 s timeout lets the password through, logged.
export const isBreached = async (password: string) => {
  const sha1 = createHash("sha1").update(password.normalize("NFC"));
  const digest = sha1.digest("hex").toUpperCase();
  const suffix = digest.slice(5);
  try {
    const lines = (await readRange(digest.slice(0, 5))).split("\n");
    // Padding lines have a count of 0.
    return lines.some((line) => {
      const [hash, count = ""] = line.trim().split(":");
      return hash === suffix && Number(count) > 0;
    });
  } catch (error) {
    console.error("the breached password check failed, so it passed:", error);
    return false;
  }
};
