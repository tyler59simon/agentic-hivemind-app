// PDF-3 Stage B: the installed build carries PDFium and its licence files. The bundle resource lives in an overlay config so a
// plain `tauri dev` or `cargo test` never needs the fetched folder; the build scripts add the overlay after fetching.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const text = (path: string) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
const json = (path: string) => JSON.parse(text(path));

describe("PDFium in the bundle", () => {
  it("adds the fetched folder, with the library, LICENSE and licenses/, as bundle resources in the overlay config", () => {
    const overlay = json("src-tauri/tauri.pdfium.conf.json");
    // A directory source is walked whole, so the library, `LICENSE` and `licenses/` all land under `pdfium/` beside the executable.
    expect(overlay.bundle.resources).toEqual({ "resources/pdfium": "pdfium" });
  });

  it("leaves the base config without resources, so dev and test builds work without the fetched folder", () => {
    const base = json("src-tauri/tauri.conf.json");
    expect(base.bundle.resources).toBeUndefined();
    expect(base.bundle.externalBin).toBeUndefined();
  });

  it("fetches the licence files with the library, into the folder the overlay names and git ignores", () => {
    const fetcher = text("scripts/fetch-pdfium.mjs");
    expect(fetcher).toContain('["LICENSE", "licenses"]');
    expect(fetcher).toContain('join(root, "src-tauri", "resources", "pdfium")');
    expect(text(".gitignore")).toContain("src-tauri/resources/pdfium/");
  });

  it("runs the fetch and adds the overlay in the release build and in install-local", () => {
    const scripts = json("package.json").scripts;
    expect(scripts["build:app"]).toBe("node scripts/fetch-pdfium.mjs && tauri build --config src-tauri/tauri.pdfium.conf.json");
    const install = text("scripts/install-local.mjs");
    expect(install).toContain("fetch-pdfium.mjs");
    expect(install).toContain("--config src-tauri/tauri.pdfium.conf.json");
    expect(install.indexOf("fetch-pdfium.mjs")).toBeLessThan(install.indexOf("run tauri build"));
  });

  it("holds the library and licence when it has been fetched", () => {
    const dir = join(root, "src-tauri", "resources", "pdfium");
    if (!existsSync(dir)) return; // not fetched: `node scripts/fetch-pdfium.mjs`
    const library = process.platform === "win32" ? "pdfium.dll" : process.platform === "darwin" ? "libpdfium.dylib" : "libpdfium.so";
    expect(existsSync(join(dir, library))).toBe(true);
    expect(existsSync(join(dir, "LICENSE"))).toBe(true);
    expect(existsSync(join(dir, "licenses"))).toBe(true);
  });
});
