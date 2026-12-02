// @vitest-environment jsdom
// OBS-1: a link written with a page's alias counts as a backlink of that page; one that reaches another page does not.
import { describe, expect, it, vi } from "vitest";
import type { IncomingLink } from "../../lib/noteindex";

vi.mock("@tauri-apps/plugin-opener", () => ({ openUrl: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

const { confirmBacklinks } = await import("./BacklinksPanel");
const { buildEnv } = await import("./env");

const inLink = (notebook: string, path: string, raw: string): IncomingLink => ({ notebook, path, sha256: "h", raw, kind: "wiki", embed: false, line: 1, context: raw });
const env = buildEnv([{ id: "nb-1", title: "Main" }], [
  { notebook: "nb-1", path: "Roadmap.md", aliases: ["Master plan"] },
  { notebook: "nb-1", path: "Other.md", aliases: ["Other name"] },
  { notebook: "nb-1", path: "A.md" }, { notebook: "nb-1", path: "B.md" }, { notebook: "nb-1", path: "C.md" },
], []);

describe("backlinks through aliases", () => {
  it("counts the links written with an alias, and not those that name another page", () => {
    const rows = confirmBacklinks({ notebook: "nb-1", path: "Roadmap.md" }, [
      inLink("nb-1", "A.md", "Master plan"), inLink("nb-1", "B.md", "Roadmap"), inLink("nb-1", "C.md", "Other name"),
    ], env, new Map());
    expect(rows.map((r) => r.path)).toEqual(["A.md", "B.md"]);
  });
});
