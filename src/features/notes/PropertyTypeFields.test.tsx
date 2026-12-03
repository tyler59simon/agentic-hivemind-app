// @vitest-environment jsdom
// OBS-2 Stage G: the property list in notebook settings: every key the index has, its pages, and a type that is saved at once.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let keys: unknown = [];
let sidecar: Record<string, string> = {};
const writes: unknown[] = [];
vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (cmd: string, a: Record<string, unknown>) => {
    switch (cmd) {
      case "index_property_keys": if (keys === "fail") throw "The index is being rebuilt"; return keys;
      case "notebook_meta_get": return { propertyTypes: sidecar };
      case "notebook_meta_set": writes.push(a.patch); sidecar = (a.patch as { propertyTypes: Record<string, string> }).propertyTypes; return {};
      case "obsidian_setting": return a.name === "types.json" ? { types: { Year: "number" } } : null;
    }
    return null;
  }),
}));

const { PropertyTypeFields } = await import("./PropertyTypeFields");

let root: Root | null = null;
const settle = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 10)); }); };
async function show() {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root!.render(<QueryClientProvider client={client}><PropertyTypeFields notebook="nb-1" /></QueryClientProvider>));
  await settle();
}
beforeEach(() => { keys = []; sidecar = {}; writes.length = 0; });
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

describe("the properties list of a notebook", () => {
  it("lists each key with its type and the number of pages, from the index", async () => {
    keys = [{ key: "rating", pages: 12 }, { key: "Year", pages: 4 }, { key: "tags", pages: 3 }];
    sidecar = { rating: "number" };
    await show();
    const rows = [...document.querySelectorAll("tbody tr")].map((r) => [r.querySelector("th")!.textContent, r.querySelector("select")!.value, r.querySelector("select")!.disabled, r.querySelectorAll("td")[1].textContent]);
    // `Year` is typed by the vault's types.json, `tags` is fixed, and a key that is typed nowhere reads "Not set".
    expect(rows).toEqual([["rating", "number", false, "12"], ["Year", "number", false, "4"], ["tags", "tags", true, "3"]]);
    keys = [{ key: "mood", pages: 1 }];
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    await show();
    expect(document.querySelector<HTMLSelectElement>("[aria-label='Type of mood']")!.selectedOptions[0].textContent).toBe("Not set");
  });

  it("saves a type at once to the sidecar", async () => {
    keys = [{ key: "rating", pages: 12 }];
    sidecar = { keep: "date" };
    await show();
    const select = document.querySelector<HTMLSelectElement>("[aria-label='Type of rating']")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, "number"); select.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
    expect(writes).toEqual([{ propertyTypes: { keep: "date", rating: "number" } }]);
    expect(document.querySelector<HTMLSelectElement>("[aria-label='Type of rating']")!.value).toBe("number");
  });

  it("says so when there are no properties, and when the index cannot answer", async () => {
    await show();
    expect(document.body.textContent).toContain("No page of this notebook has properties yet");
    await act(async () => root?.unmount());
    document.body.innerHTML = "";
    keys = "fail";
    await show();
    expect(document.body.textContent).toContain("could not list the properties");
  });
});
