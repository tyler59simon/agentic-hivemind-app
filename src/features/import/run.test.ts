// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Stamp } from "../../lib/notebooks";

const disk = new Map<string, string>();
const stampOf = (text: string): Stamp => ({ sha256: `h:${text.length}:${text.slice(0, 12)}`, size: text.length, mtimeMs: 1 });

vi.mock("../../documents/io", () => ({
  createDoc: vi.fn(async (_nb: string, path: string, text: string) => {
    if (disk.has(path)) throw new Error(`${path} already exists`);
    disk.set(path, text);
    return stampOf(text);
  }),
  createSection: vi.fn(async (_nb: string, path: string) => {
    if (disk.has(path)) throw new Error(`"${path}" already exists`);
    disk.set(path, "<dir>");
  }),
  attachBytes: vi.fn(async (_nb: string, page: string, name: string) => {
    const path = `attachments/${name}`;
    disk.set(path, "<bytes>");
    void page;
    return path;
  }),
}));
vi.mock("../../lib/importer", () => ({
  importDocx: vi.fn(),
  importAttach: vi.fn(async (_s: string, part: number, _nb: string, _page: string, name: string) => {
    if (part === 9) throw new Error("A picture is attached only up to 25 MB; this one is 30.0 MB");
    const path = `attachments/${name}`;
    disk.set(path, "<bytes>");
    return { path, stamp: { sha256: `part${part}`, size: 3, mtimeMs: 0 } };
  }),
}));
vi.mock("../../lib/notebooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/notebooks")>()),
  notebookTree: vi.fn(async () => ({ entries: [{ path: "Old.md", kind: "page", size: 1, mtimeMs: 1 }], truncated: false })),
  notebookVaultInfo: vi.fn(async () => ({ vault: false })),
  deleteFile: vi.fn(async (_nb: string, path: string, pre: Stamp) => {
    const now = disk.get(path);
    if (now !== "<bytes>" && stampOf(now ?? "").sha256 !== pre.sha256) throw new Error(`"${path}" changed on disk since it was opened; reopen it before deleting`);
    disk.delete(path);
    return `.hivemind/trash/${path}`;
  }),
}));

const { runImport, undoImport, reportText, ImportStopped } = await import("./run");
const { partSrc } = await import("./onenote");

const plan = (pages: { title: string; html: string }[], name = "Meetings") => ({ session: "s1", sections: [{ name, pages }], warnings: ["Meetings: one warning"], mimes: { 0: "image/png", 9: "image/png" } as Record<number, string> });

describe("runImport", () => {
  beforeEach(() => disk.clear());

  it("writes one page per OneNote page in a folder per section, with pictures attached and linked", async () => {
    disk.set("Meetings", "<dir>");
    disk.set("Meetings 2/Kickoff.md", "taken");
    const png = "data:image/png;base64,iVBORw0KGgo=";
    const seen: number[] = [];
    const report = await runImport(plan([
      { title: "Kickoff", html: `<p>Hello</p><img src="${partSrc(0)}" alt="Board">` },
      { title: "Kickoff", html: `<p>Again</p><img src="${png}">` },
      { title: "Big", html: `<p>Too big</p><img src="${partSrc(9)}">` },
    ]), "nb", "", (done) => seen.push(done));
    expect(seen).toEqual([1, 2, 3]);
    expect(report.folders).toEqual(["Meetings 2"]);
    expect(report.pages).toEqual(["Meetings 2/Kickoff 2.md", "Meetings 2/Kickoff 3.md", "Meetings 2/Big.md"]);
    expect(disk.get("Meetings 2/Kickoff 2.md")).toBe("Hello\n\n![Kickoff 1.png](../attachments/Kickoff%201.png)\n");
    expect(disk.get("Meetings 2/Kickoff 3.md")).toBe("Again\n\n![Kickoff 1.png](../attachments/Kickoff%201.png)\n");
    expect(disk.get("Meetings 2/Big.md")).toBe("Too big\n");
    expect(report.warnings).toEqual(["Meetings: one warning", "Big: picture 1 was left out (A picture is attached only up to 25 MB; this one is 30.0 MB)"]);
    expect(report.created.map((c) => c.path)).toEqual([
      "attachments/Kickoff 1.png", "Meetings 2/Kickoff 2.md", "attachments/Kickoff 1.png", "Meetings 2/Kickoff 3.md", "Meetings 2/Big.md",
    ]);
  });

  it("a failure stops the import with what it made so far", async () => {
    const io = await import("../../documents/io");
    vi.mocked(io.createDoc).mockRejectedValueOnce(new Error("disk full"));
    const err = await runImport(plan([{ title: "A", html: "<p>a</p>" }]), "nb", "Inbox", () => {}).catch((e) => e);
    expect(err).toBeInstanceOf(ImportStopped);
    expect(err.message).toBe("disk full");
    expect(err.report.folders).toEqual(["Inbox/Meetings"]);
    expect(err.report.created).toEqual([]);
  });
});

describe("fillPictures", () => {
  it("removes a left-out picture's own paragraph and nothing else, and touches only this page's tokens", async () => {
    const { fillPictures } = await import("./run");
    const md = "Intro\n\nHIVEMINDIMAGE0X\n\n```\na\n\n\n\nb\n```\n\nsee HIVEMINDIMAGE1X here HIVEMINDIMAGE7X";
    expect(fillPictures(md, ["HIVEMINDIMAGE0X", "HIVEMINDIMAGE1X"], (t) => (t === "HIVEMINDIMAGE1X" ? "![p](p.png)" : null)))
      .toBe("Intro\n\n```\na\n\n\n\nb\n```\n\nsee ![p](p.png) here HIVEMINDIMAGE7X");
  });
});

describe("a stopped import", () => {
  beforeEach(() => disk.clear());

  it("keeps the reason in the saved report", async () => {
    const io = await import("../../documents/io");
    vi.mocked(io.createDoc).mockRejectedValueOnce(new Error("disk full"));
    const err = await runImport(plan([{ title: "A", html: "<p>a</p>" }]), "nb", "", () => {}).catch((e) => e);
    expect(reportText(err.report)).toContain("The import stopped before the last page: disk full");
  });

  it("numbers pages past 99 when they share a title", async () => {
    for (let n = 1; n <= 100; n++) disk.set(`Meetings/Same${n === 1 ? "" : ` ${n}`}.md`, "x");
    const report = await runImport(plan([{ title: "Same", html: "<p>a</p>" }]), "nb", "", () => {});
    expect(report.pages).toEqual(["Meetings/Same 101.md"]);
  });
});

describe("undoImport", () => {
  beforeEach(() => disk.clear());

  it("trashes what is unchanged and keeps an edited page", async () => {
    const report = await runImport(plan([{ title: "A", html: "<p>a</p>" }, { title: "B", html: "<p>b</p>" }]), "nb", "", () => {});
    disk.set("Meetings/B.md", "edited by the user\n");
    const undone = await undoImport(report);
    expect(undone.removed).toEqual(["Meetings/A.md"]);
    expect(undone.kept).toEqual([{ path: "Meetings/B.md", why: "it was changed after the import" }]);
    expect(reportText(report, undone)).toContain("- Kept `Meetings/B.md`: it was changed after the import");
  });
});
