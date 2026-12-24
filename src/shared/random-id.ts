// crypto.randomUUID() exists only in a SecureContext. Plain http:// pages may
// expose crypto without randomUUID, so fall back to getRandomValues.

export interface RandomSource {
  getRandomValues?: (array: Uint8Array) => Uint8Array;
  randomUUID?: () => string;
}

function defaultRandomSource(): RandomSource | undefined {
  return typeof crypto === "undefined" ? undefined : (crypto as RandomSource);
}

export function randomId(
  source: RandomSource | undefined = defaultRandomSource(),
): string {
  if (source && typeof source.randomUUID === "function") {
    try {
      return source.randomUUID();
    } catch {
      // Some engines expose randomUUID but reject the call outside https.
    }
  }
  const bytes = new Uint8Array(16);
  if (source && typeof source.getRandomValues === "function") {
    source.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
