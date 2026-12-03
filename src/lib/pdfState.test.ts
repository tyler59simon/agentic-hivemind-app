import { beforeEach, describe, expect, it, vi } from "vitest";

const kept = new Map<string, unknown>();
let failing = false;
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: { key: string; value?: unknown }) => {
    if (failing) throw new Error("disk");
    if (cmd === "pdf_state_put") { kept.set(args.key, args.value); return null; }
    if (cmd === "pdf_state_get") return kept.get(args.key) ?? null;
    return null;
  }),
}));

const { clampPlace, getPlace, parsePlace, putPlace } = await import("./pdfState");

beforeEach(() => { kept.clear(); failing = false; });

describe("reading places", () => {
  it("keeps a place under the file and reads it back, and a moved file has none", async () => {
    await putPlace({ notebook: "nb", path: "a.pdf" }, { page: 4, frac: 0.25, zoom: "fit-width", at: 1 });
    expect(await getPlace({ notebook: "nb", path: "a.pdf" })).toEqual({ page: 4, frac: 0.25, zoom: "fit-width", at: 1 });
    expect(await getPlace({ notebook: "nb", path: "moved/a.pdf" })).toBeNull();
    expect(await getPlace({ notebook: "other", path: "a.pdf" })).toBeNull();
  });

  it("treats a storage failure as no place", async () => {
    failing = true;
    await expect(putPlace({ notebook: "nb", path: "a.pdf" }, { page: 1, frac: 0, at: 1 })).resolves.toBeUndefined();
    expect(await getPlace({ notebook: "nb", path: "a.pdf" })).toBeNull();
  });

  it("drops what is malformed and clamps what is out of range", () => {
    expect(parsePlace(null)).toBeNull();
    expect(parsePlace({ page: 0 })).toBeNull();
    expect(parsePlace({ page: 1.5 })).toBeNull();
    expect(parsePlace({ page: 2, frac: 9, zoom: 99 })).toEqual({ page: 2, frac: 1, at: 0 });
    expect(parsePlace({ page: 2, frac: -1, zoom: "fit-page", at: 5 })).toEqual({ page: 2, frac: 0, zoom: "fit-page", at: 5 });
  });

  it("goes to the last page, from its top, when the file got shorter", () => {
    expect(clampPlace({ page: 9, frac: 0.6, at: 0 }, 4)).toEqual({ page: 4, frac: 0 });
    expect(clampPlace({ page: 3, frac: 0.6, at: 0 }, 4)).toEqual({ page: 3, frac: 0.6 });
    expect(clampPlace({ page: 3, frac: 0.6, at: 0 }, 0)).toEqual({ page: 1, frac: 0 });
  });
});
