// @vitest-environment jsdom
// Settings: the Default document zoom choice next to Document text size. It applies at once, is kept in the settings file and needs no Save.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));
vi.mock("../../shell/Sidebar", () => ({ useAvailableSections: () => [] }));
vi.mock("../../lib/lm", async (original) => ({
  ...(await original<object>()),
  getSettings: vi.fn(async () => ({ python: null, script: null, root: null })),
  captureStatus: vi.fn(async () => ({})),
  saveSettings: vi.fn(async () => ({})),
}));

const { SettingsForm } = await import("./SettingsForm");
const { applyDocZoomDefault, docZoomDefault } = await import("../../lib/docZoom");
const { prefs } = await import("../../lib/prefs");

let root: ReturnType<typeof createRoot> | null = null;
let el: HTMLElement;
beforeEach(async () => {
  localStorage.clear();
  applyDocZoomDefault(1, false);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => root!.render(<QueryClientProvider client={new QueryClient()}><SettingsForm onSaved={() => {}} /></QueryClientProvider>));
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
});
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

const select = () => [...el.querySelectorAll<HTMLLabelElement>("label.field")].find((l) => l.textContent?.startsWith("Default document zoom"))!.querySelector("select")!;
const change = (value: string) => act(async () => {
  select().value = value;
  select().dispatchEvent(new Event("change", { bubbles: true }));
});

describe("the Default document zoom setting", () => {
  it("sits after Document text size, with the percent steps and Fit width, starting on 100%", () => {
    const labels = [...el.querySelectorAll("label.field > span")].map((s) => s.textContent);
    expect(labels.indexOf("Default document zoom")).toBe(labels.indexOf("Document text size") + 1);
    expect([...select().options].map((o) => o.textContent)).toEqual(["50%", "67%", "75%", "90%", "100%", "110%", "125%", "150%", "175%", "200%", "250%", "300%", "Fit width"]);
    expect([...select().options].map((o) => o.value).slice(-2)).toEqual(["3", "fit-width"]);
    expect(select().value).toBe("1");
  });

  it("applies a percent at once and keeps it without pressing Save", async () => {
    await change("1.5");
    expect(docZoomDefault()).toBe(1.5);
    expect(prefs.docZoom()).toBe(1.5);
    expect(select().value).toBe("1.5");
  });

  it("applies Fit width", async () => {
    await change("fit-width");
    expect(docZoomDefault()).toBe("fit-width");
    expect(localStorage.getItem(prefs.docZoomKey)).toBe("fit-width");
    expect(select().value).toBe("fit-width");
  });

  it("shows a value applied from outside the form (the settings file or the other window)", async () => {
    await act(async () => applyDocZoomDefault("fit-width", false));
    expect(select().value).toBe("fit-width");
    await act(async () => applyDocZoomDefault(0.67, false));
    expect(select().value).toBe("0.67");
  });

  it("says in the help text that each document keeps its own zoom", () => {
    expect(el.textContent).toContain("each document keeps its own zoom");
  });
});
