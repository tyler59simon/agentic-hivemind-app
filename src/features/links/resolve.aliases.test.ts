// OBS-1: a page's front matter aliases make `[[Alias]]` reach it. An exact page name wins over an alias, aliases come before
// memory notes, and the page's own notebook is asked before the others.
import { describe, expect, it } from "vitest";
import { buildEnv } from "./env";
import { resolveLink, resolvePage, resolveWritten, unambiguousName } from "./resolve";

const notebooks = [{ id: "nb-1", title: "Main" }, { id: "nb-2", title: "Work" }];
const indexed = [
  { notebook: "nb-1", path: "Roadmap.md", aliases: ["Master plan", "Q4 map"] },
  { notebook: "nb-1", path: "Inbox.md" },
  { notebook: "nb-1", path: "Folder/Deep.md", aliases: ["Deep one"] },
  { notebook: "nb-2", path: "Journal.md", aliases: ["Diary"] },
  { notebook: "nb-2", path: "Plan.md", aliases: ["Inbox", "Shared alias"] },
  { notebook: "nb-1", path: "Other.md", aliases: ["Shared alias"] },
];
const memory = [{ ref: "demo:aaa", title: "Diary", domain: "demo" }, { ref: "demo:bbb", title: "Memory only", domain: "demo" }];
const env = buildEnv(notebooks, indexed, memory);
const from = { notebook: "nb-1", path: "Inbox.md" };

describe("alias resolution", () => {
  it("[[Alias]] reaches the page that lists it, ignoring letter case and a heading or block part", () => {
    expect(resolveLink("Master plan", from, env)).toEqual({ ref: { notebook: "nb-1", path: "Roadmap.md" } });
    expect(resolveLink("master PLAN", from, env)).toEqual({ ref: { notebook: "nb-1", path: "Roadmap.md" } });
    expect(resolveLink("Q4 map#Goals", from, env)).toEqual({ ref: { notebook: "nb-1", path: "Roadmap.md" } });
    expect(resolveLink("Deep one|shown text", from, env)).toEqual({ ref: { notebook: "nb-1", path: "Folder/Deep.md" } });
  });

  it("an alias of a page in another notebook answers when the own notebook has no such name", () => {
    expect(resolveLink("Diary", from, env)).toEqual({ ref: { notebook: "nb-2", path: "Journal.md" } });
  });

  it("aliases come before a memory note of the same title", () => {
    expect(resolveLink("Diary", from, env)).toEqual({ ref: { notebook: "nb-2", path: "Journal.md" } });
    expect(resolveLink("Memory only", from, env)).toEqual({ note: memory[1] });
  });

  it("an exact page name wins over an alias of the same name, in any notebook", () => {
    // `Inbox` is an alias of Work's Plan, and the name of Main's Inbox page.
    expect(resolveLink("Inbox", from, env)).toEqual({ ref: { notebook: "nb-1", path: "Inbox.md" } });
    expect(resolveLink("Inbox", { notebook: "nb-2", path: "Journal.md" }, env)).toEqual({ ref: { notebook: "nb-1", path: "Inbox.md" } });
  });

  it("the page's own notebook is asked first, and two pages with one alias are a tie", () => {
    expect(resolveLink("Shared alias", from, env)).toEqual({ ref: { notebook: "nb-1", path: "Other.md" } });
    const tie = resolveLink("Shared alias", { notebook: "nb-1", path: "Inbox.md" }, buildEnv(notebooks, [...indexed, { notebook: "nb-1", path: "Third.md", aliases: ["Shared alias"] }], memory));
    expect(tie).toMatchObject({ ambiguous: [{ open: { ref: { path: "Other.md" } } }, { open: { ref: { path: "Third.md" } } }] });
  });

  it("without aliases in the world, an alias is a missing page as before", () => {
    const plain = buildEnv(notebooks, indexed.map(({ notebook, path }) => ({ notebook, path })), memory);
    expect(resolveLink("Master plan", from, plain)).toMatchObject({ missing: "Master plan.md" });
  });

  it("ignores an alias of a page the caller's own file list no longer has", () => {
    expect(resolveLink("Master plan", from, env, ["Inbox.md"])).toMatchObject({ missing: expect.any(String) });
    expect(resolveLink("Master plan", from, env, ["Inbox.md", "Roadmap.md"])).toEqual({ ref: { notebook: "nb-1", path: "Roadmap.md" } });
  });

  it("a link written as `[[Alias]]` resolves through resolveWritten, as the backlinks panel asks", () => {
    expect(resolveWritten({ raw: "Q4 map", kind: "wiki" }, from, env)).toEqual({ ref: { notebook: "nb-1", path: "Roadmap.md" } });
  });
});

describe("the name completion writes for an alias", () => {
  const pages = ["Personal/Plan.md", "Work/Plan.md", "Work/Deep/Plan.md", "Inbox.md", "Work/Solo.md"];
  it("is the page's name when it is unique, else the fewest folders that single it out", () => {
    expect(unambiguousName("Inbox.md", pages)).toBe("Inbox");
    expect(unambiguousName("Work/Solo.md", pages)).toBe("Solo");
    expect(unambiguousName("Personal/Plan.md", pages)).toBe("Personal/Plan");
    expect(unambiguousName("Work/Plan.md", pages)).toBe("Work/Plan");
    expect(unambiguousName("Work/Deep/Plan.md", pages)).toBe("Deep/Plan");
  });
  it("reaches the picked file from a page next to another page of the same name", () => {
    const from = { notebook: "nb-1", path: "Personal/Today.md" };
    expect(resolvePage("Plan", from, pages)).toEqual({ ref: { notebook: "nb-1", path: "Personal/Plan.md" } });
    for (const path of pages) expect(resolvePage(unambiguousName(path, pages), from, pages)).toEqual({ ref: { notebook: "nb-1", path } });
  });
});
