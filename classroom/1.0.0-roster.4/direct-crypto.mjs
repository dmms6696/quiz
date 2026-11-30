import { sha256 } from "./noble/sha2.js";

export function createHash(algorithm) {
  if (algorithm !== "sha256") throw new Error("Only SHA-256 is supported.");
  const hash = sha256.create();
  return {
    update(value) {
      hash.update(typeof value === "string" ? new TextEncoder().encode(value) : value);
      return this;
    },
    digest(encoding) {
      if (encoding !== "hex") throw new Error("Only hex digests are supported.");
      return Array.from(hash.digest(), (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  };
}

export const randomBytes = (count) => ({
  toString: () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(count))))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
});

export function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}
