// Download the pinned PDFium build into src-tauri/resources/pdfium (git-ignored). PDF-3 reads PDF text with it.
// The index works without it: PDF text is then skipped and the reason is logged.
//
//   node scripts/fetch-pdfium.mjs [--platform win-x64|win-arm64|mac-x64|mac-arm64|linux-x64]
//
// Only the pinned release of bblanchon/pdfium-binaries on github.com is downloaded, and nothing is unpacked before the
// SHA-256 of the archive matches the table below. To move to another release, change TAG and the table together.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const TAG = "chromium/8125";
const ASSETS = {
  "win-x64": { sha256: "9a964261760cff52570aabf038ab346d3a5034dd8b30d0d5fe8861235d356b8b", library: "bin/pdfium.dll" },
  "win-arm64": { sha256: "d394ba61991fb53f4d87f70988035f337d9e73f2bd2c3c1b966df8c43fcabb05", library: "bin/pdfium.dll" },
  "mac-x64": { sha256: "8a5193535b80c7215d8932f6647ae5097465b6dba2811602c21e120c2af112b0", library: "lib/libpdfium.dylib" },
  "mac-arm64": { sha256: "4939bd935ac83ddc09a3a4f038bc43a19cea1660316a3667f26cb07a070e139d", library: "lib/libpdfium.dylib" },
  "linux-x64": { sha256: "e1c3ce6e270cb5e0c20816b379ad9f2c1309972697c505f508de92bf5e7d6659", library: "lib/libpdfium.so" },
};

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, "src-tauri", "resources", "pdfium");

function fail(message) {
  console.error(`fetch-pdfium: ${message}`);
  process.exit(1);
}

function detect() {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  if (process.platform === "win32") return `win-${arch}`;
  if (process.platform === "darwin") return `mac-${arch}`;
  if (process.platform === "linux" && arch === "x64") return "linux-x64";
  return null;
}

const flag = process.argv.indexOf("--platform");
const platform = flag > 0 ? process.argv[flag + 1] : detect();
const asset = platform ? ASSETS[platform] : null;
if (!asset) fail(`no pinned PDFium build for ${platform ?? `${process.platform}-${process.arch}`}; known: ${Object.keys(ASSETS).join(", ")}`);

const file = asset.library.split("/").pop();
const stamp = join(outDir, ".pinned");
const pinned = `${TAG} ${platform} ${asset.sha256}`;
if (existsSync(join(outDir, file)) && existsSync(stamp) && readFileSync(stamp, "utf8").trim() === pinned) {
  console.log(`fetch-pdfium: ${file} is already here (${pinned})`);
  process.exit(0);
}

const url = `https://github.com/bblanchon/pdfium-binaries/releases/download/${TAG}/pdfium-${platform}.tgz`;

// A GitHub download redirects to its own storage host; every hop must stay on GitHub's hosts over https.
const allowed = (host) => host === "github.com" || host.endsWith(".githubusercontent.com");
function download(from, hops = 0) {
  return new Promise((resolve, reject) => {
    const target = new URL(from);
    if (target.protocol !== "https:" || !allowed(target.hostname)) return reject(new Error(`refusing to fetch ${from}`));
    if (hops > 5) return reject(new Error("too many redirects"));
    get(target, { headers: { "User-Agent": "hivemind-fetch-pdfium" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        return resolve(download(new URL(res.headers.location, target).href, hops + 1));
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${from}`));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve(Buffer.concat(chunks)));
      res.on("error", reject);
    }).on("error", reject);
  });
}

console.log(`fetch-pdfium: downloading ${url}`);
const bytes = await download(url).catch((e) => fail(e.message));
const sum = createHash("sha256").update(bytes).digest("hex");
if (sum !== asset.sha256) fail(`SHA-256 mismatch for pdfium-${platform}.tgz: expected ${asset.sha256}, got ${sum}. Nothing was unpacked.`);

const work = mkdtempSync(join(tmpdir(), "hm-pdfium-"));
try {
  const archive = join(work, "pdfium.tgz");
  writeFileSync(archive, bytes);
  const unpacked = join(work, "out");
  mkdirSync(unpacked);
  // Relative names with the work folder as cwd: GNU tar reads a "C:" path as a remote host.
  const tar = spawnSync("tar", ["-xzf", "pdfium.tgz", "-C", "out"], { cwd: work, stdio: "inherit" });
  if (tar.status !== 0) fail("tar could not unpack the archive");
  const library = join(unpacked, asset.library);
  if (!existsSync(library)) fail(`${asset.library} is not in the archive`);
  mkdirSync(outDir, { recursive: true });
  cpSync(library, join(outDir, file));
  for (const extra of ["LICENSE", "licenses"]) {
    if (existsSync(join(unpacked, extra))) cpSync(join(unpacked, extra), join(outDir, extra), { recursive: true });
  }
  writeFileSync(stamp, `${pinned}\n`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
console.log(`fetch-pdfium: wrote ${join(outDir, file)}`);
