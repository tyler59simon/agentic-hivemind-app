// Base64 text and bytes, for moving a Word document's images between windows as bytes (DOCOS-1G).

/** The base64 text of `bytes`. */
export function toBase64(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(bin);
}

/** The bytes of `text`, but only when `toBase64` of them gives `text` back exactly (no whitespace, no missing padding);
 *  otherwise null, and the caller keeps the text as it is. */
export function exactBytes(text: string): Uint8Array | null {
  try {
    const bin = atob(text);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return toBase64(bytes) === text ? bytes : null;
  } catch {
    return null;
  }
}
