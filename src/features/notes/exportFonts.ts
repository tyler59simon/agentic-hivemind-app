// KaTeX's fonts as data URLs for HTML export. The app's CSP does not let the webview fetch its own files, so the fonts
// are bundled as separate chunks that load only when an export needs one.
const FONTS = import.meta.glob("../../../node_modules/katex/dist/fonts/*.woff2", { query: "?inline", import: "default" }) as Record<string, () => Promise<string>>;

/** The font file a style sheet names by `url` (`.../KaTeX_Main-Bold-Ab12Cd34.woff2` once built) as a data URL, or null. */
export async function mathFont(url: string): Promise<string | null> {
  const name = url.replace(/[?#].*$/, "").split("/").pop()!.replace(/\.woff2$/, "");
  // The built file has a hash after the font's own name; `KaTeX_Main-Bold` must not take `KaTeX_Main-BoldItalic`.
  const found = Object.entries(FONTS).find(([file]) => {
    const own = file.split("/").pop()!.replace(/\.woff2$/, "");
    return name === own || name.startsWith(`${own}-`);
  });
  return found ? found[1]() : null;
}
