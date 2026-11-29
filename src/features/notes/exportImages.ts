// Pictures for HTML and Word export (DOCOS-1E): their type from the file name, base64 for data URLs, and the canvas
// work that turns a picture or a drawn diagram into bytes Word can hold.

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif",
  bmp: "image/bmp", ico: "image/x-icon", svg: "image/svg+xml",
};

/** The extension of `path`, lower case. */
export const extOf = (path: string) => (/\.([A-Za-z0-9]+)$/.exec(path)?.[1] ?? "").toLowerCase();

/** The picture type a file name says, or null when it is not one `page_inline_image` reads. */
export const mimeOf = (path: string): string | null => MIME[extOf(path)] ?? null;

/** `bytes` as base64, in slices so a large picture does not overflow the call stack. */
export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(out);
}

/** A picture in a form the `docx` package takes. Width and height are in pixels. */
export interface Pic { data: Uint8Array; type: "png" | "jpg" | "gif" | "bmp"; width: number; height: number }

function load(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("The picture could not be decoded"));
    img.src = src;
  });
}

/** `img` drawn on a white canvas as PNG bytes. A canvas that holds a picture the browser treats as foreign refuses to
 *  give its pixels, which rejects here. */
async function png(img: CanvasImageSource, width: number, height: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const cx = canvas.getContext("2d");
  if (!cx) throw new Error("No canvas");
  cx.fillStyle = "#fff";
  cx.fillRect(0, 0, canvas.width, canvas.height);
  cx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!blob) throw new Error("The canvas gave no picture");
  return new Uint8Array(await blob.arrayBuffer());
}

/** Picture bytes of file type `ext` as Word holds them: PNG, JPEG, GIF and BMP as they are, anything else (WebP, AVIF,
 *  SVG, icons) redrawn as PNG. Null when the picture cannot be decoded. */
export async function decodePicture(bytes: Uint8Array, ext: string): Promise<Pic | null> {
  const mime = MIME[ext];
  if (!mime) return null;
  try {
    const img = await load(`data:${mime};base64,${toBase64(bytes)}`);
    // An SVG with no size of its own draws at the browser's default.
    const width = img.naturalWidth || 300, height = img.naturalHeight || 150;
    const type = ext === "jpeg" ? "jpg" : ext;
    if (type === "png" || type === "jpg" || type === "gif" || type === "bmp") return { data: bytes, type, width, height };
    return { data: await png(img, width, height), type: "png", width, height };
  } catch {
    return null;
  }
}

/** A drawn diagram (an SVG in the page) as a PNG at twice its size, or null when the browser will not give its pixels
 *  (an SVG with HTML labels can taint the canvas). */
export async function snapshotSvg(svg: Element): Promise<Pic | null> {
  try {
    const box = svg.getAttribute("viewBox")?.split(/[\s,]+/).map(Number);
    const attr = (name: string) => { const n = parseFloat(svg.getAttribute(name) ?? ""); return svg.getAttribute(name)?.endsWith("%") ? NaN : n; };
    const width = attr("width") || box?.[2] || 600, height = attr("height") || box?.[3] || 400;
    const copy = svg.cloneNode(true) as Element;
    copy.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    copy.setAttribute("width", String(width));
    copy.setAttribute("height", String(height));
    const xml = new XMLSerializer().serializeToString(copy);
    const img = await load(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`);
    const scale = Math.min(2, 4000 / Math.max(width, height));
    return { data: await png(img, width * scale, height * scale), type: "png", width, height };
  } catch {
    return null;
  }
}
