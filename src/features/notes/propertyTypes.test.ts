// OBS-2 Stage G: the property type map (sidecar over a vault's types.json), how a value compares and fits under a type, and the
// map a query over several notebooks gets.
import { beforeEach, describe, expect, it, vi } from "vitest";

const sent: { cmd: string; args: Record<string, unknown> }[] = [];
let metas: Record<string, unknown> = {};
let vaults: Record<string, unknown> = {};
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, args: Record<string, unknown>) => {
    sent.push({ cmd, args });
    switch (cmd) {
      case "notebooks_list": return Object.keys(metas).map((id) => ({ id, title: id, path: id }));
      case "notebook_meta_get": return metas[args.id as string] ?? {};
      case "notebook_property_type_set": { const m = (metas[args.id as string] ?? {}) as { propertyTypes?: object }; metas[args.id as string] = { ...m, propertyTypes: { ...m.propertyTypes, [args.name as string]: args.kind } }; return metas[args.id as string]; }
      case "obsidian_setting": if (vaults[args.notebook as string] === "bad") throw new Error("not valid JSON"); return vaults[args.notebook as string] ?? null;
      case "index_property_keys": return [{ key: "rating", pages: 3 }];
    }
    return null;
  }),
}));

const t = await import("./propertyTypes");

describe("a typed cell or board column", () => {
  it("reads the text typed into it by the property's type", () => {
    expect(t.valueForType("number", "1e3")).toBe(1000);
    expect(t.valueForType("number", "twelve")).toBe("twelve");
    expect(t.valueForType("text", "12")).toBe("12");
    expect(t.valueForType("checkbox", "TRUE")).toBe(true);
    expect(t.valueForType(undefined, "12")).toBe(12);
    expect(t.valueForType(undefined, "1e3")).toBe("1e3");
  });
});

beforeEach(() => { sent.length = 0; metas = {}; vaults = {}; });

describe("the type map", () => {
  it("reads the sidecar over a vault's types.json, drops what it does not know, and fixes tags and aliases", () => {
    const map = t.resolveTypes({ year: "number", fruit: "banana", tags: "text" }, { types: { year: "text", rating: "number", Mood: "checkbox", tags: "number", odd: 5 } });
    expect(map).toEqual({ year: "number", rating: "number", Mood: "checkbox", tags: "tags", aliases: "aliases", cssclasses: "multitext" });
    // Names are matched as written.
    expect(t.typeOf(map, "mood")).toBeUndefined();
    expect(t.typeOf(map, "constructor")).toBeUndefined();
    expect(t.resolveTypes(null, "not an object")).toEqual({ tags: "tags", aliases: "aliases", cssclasses: "multitext" });
  });

  it("guesses a type from the kind of a value when the key has none", () => {
    expect(["list", "number", "checkbox", "date", "link", "text"].map((k) => t.guessType(k as never))).toEqual(["multitext", "number", "checkbox", "date", "text", "text"]);
  });

  it("loads a notebook's map: the sidecar first, the vault file as the fallback, a damaged file as nothing", async () => {
    metas = { a: { propertyTypes: { year: "number" } } };
    vaults = { a: { types: { year: "text", day: "date" } } };
    expect(await t.loadTypes("a")).toMatchObject({ year: "number", day: "date" });
    vaults = { a: "bad" };
    expect(await t.loadTypes("a")).toMatchObject({ year: "number" });
    expect(await t.loadTypes("none")).toEqual({ tags: "tags", aliases: "aliases", cssclasses: "multitext" });
  });

  it("sets one key through the Rust command, which merges it under the sidecar lock, and refuses a fixed name", async () => {
    metas = { a: { propertyTypes: { keep: "date" }, other: 1 } };
    vaults = { a: { types: { year: "text" } } };
    await t.setPropertyType("a", "year", "number");
    expect(metas.a).toEqual({ propertyTypes: { keep: "date", year: "number" }, other: 1 });
    // One call that names the key: the webview does not read the whole map and write it back, so two changes at once cannot drop each other.
    expect(sent).toEqual([{ cmd: "notebook_property_type_set", args: { id: "a", name: "year", kind: "number" } }]);
    await expect(t.setPropertyType("a", "tags", "text")).rejects.toThrow("fixed type");
  });

  it("gives a query over several notebooks the types they agree on", async () => {
    metas = { a: { propertyTypes: { n: "number", d: "date", only: "checkbox" } }, b: { propertyTypes: { n: "text", d: "date" } } };
    const map = await t.typesFor([]);
    expect(map).toMatchObject({ d: "date", only: "checkbox" });
    expect(map.n).toBeUndefined();
    expect(await t.typesFor(["a"])).toMatchObject({ n: "number" });
  });

  it("lists the keys of a notebook from the index", async () => {
    expect(await t.propertyKeys("a")).toEqual([{ key: "rating", pages: 3 }]);
    expect(sent[0]).toEqual({ cmd: "index_property_keys", args: { notebook: "a" } });
  });
});

describe("typed values", () => {
  it("turns a value into a number by its type: text never, a checkbox 0 or 1, a date by its time", () => {
    expect(t.typedNumber(undefined, "10")).toBe(10);
    expect(t.typedNumber("number", " 1e3 ")).toBe(1000);
    expect(t.typedNumber("text", "10")).toBeNull();
    expect(t.typedNumber("checkbox", "True")).toBe(1);
    expect(t.typedNumber("checkbox", "no")).toBeNull();
    expect(t.typedNumber("date", "2026-12-01")).toBe(Date.UTC(2026, 11, 1));
    expect(t.typedNumber("datetime", "2026-12-01T09:30")).toBe(Date.UTC(2026, 11, 1, 9, 30));
    expect(t.typedNumber("datetime", "2026-12-01 09:30:15")).toBe(Date.UTC(2026, 11, 1, 9, 30, 15));
    expect(t.typedNumber("date", "2026-02-30")).toBeNull();
    expect(t.typedNumber("date", "tomorrow")).toBeNull();
  });

  it("orders by type: 10 after 9 as numbers, before it as text, dates by moment", () => {
    expect(["10", "9", "x"].sort((a, b) => t.compareTyped(a, b, "number"))).toEqual(["9", "10", "x"]);
    expect(["10", "9", "x"].sort((a, b) => t.compareTyped(a, b, "text"))).toEqual(["10", "9", "x"]);
    expect(["2026-12-01T10:00", "2026-12-01", "soon"].sort((a, b) => t.compareTyped(a, b, "datetime"))).toEqual(["2026-12-01", "2026-12-01T10:00", "soon"]);
  });
});

describe("a value that does not fit its type", () => {
  it("is named, and an empty value fits every type", () => {
    const bad = (type: Parameters<typeof t.mismatch>[0], value: Parameters<typeof t.mismatch>[1]) => t.mismatch(type, value);
    expect(bad("number", 3)).toBeNull();
    expect(bad("number", "3")).toContain("not a number");
    expect(bad("checkbox", "yes")).toContain("true or false");
    expect(bad("checkbox", false)).toBeNull();
    expect(bad("date", "2026-12-01")).toBeNull();
    expect(bad("date", "2026-12-01T09:00")).toContain("not a date");
    expect(bad("datetime", "2026-12-01T09:00")).toBeNull();
    expect(bad("datetime", "2026-12-01")).toContain("date and time");
    expect(bad("multitext", ["a"])).toBeNull();
    expect(bad("tags", "a")).toContain("not a list");
    expect(bad("text", ["a"])).toContain("is a list");
    expect(bad("text", 5)).toBeNull();
    for (const type of ["text", "multitext", "number", "checkbox", "date", "datetime", "tags", "aliases"] as const) {
      expect(bad(type, "")).toBeNull();
      expect(bad(type, [])).toBeNull();
    }
  });
});
