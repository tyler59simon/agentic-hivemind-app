// @vitest-environment jsdom
// MD-1 stage C: the dialogs of a Markdown page leave out what Markdown has nowhere to save; `.hmdoc` keeps them.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(async () => null) }));

import { GalleryDialog, PdfDialog } from "./EmbedDialogs";

const files = { files: ["x.pdf", "a.png"], url: () => null, read: vi.fn(), create: vi.fn(), save: vi.fn(), trash: vi.fn() } as never;
let root: Root | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; });

async function show(node: React.ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(node); });
}
const has = (label: string) => document.querySelector(`[aria-label="${label}"]`) !== null;

describe("dialogs for Markdown", () => {
  it("a PDF page has no title field and a gallery no column count in Markdown, and both in .hmdoc", async () => {
    await show(<PdfDialog initial={null} files={files} markdown onPick={() => {}} onClose={() => {}} />);
    expect(has("Page")).toBe(true);
    expect(has("Title")).toBe(false);
    await act(async () => root!.unmount());
    await show(<PdfDialog initial={null} files={files} onPick={() => {}} onClose={() => {}} />);
    expect(has("Title")).toBe(true);
    await act(async () => root!.unmount());
    await show(<GalleryDialog initial={null} files={files} markdown onPick={() => {}} onClose={() => {}} />);
    expect(has("Columns")).toBe(false);
    expect(has("Title")).toBe(true);
    await act(async () => root!.unmount());
    await show(<GalleryDialog initial={null} files={files} onPick={() => {}} onClose={() => {}} />);
    expect(has("Columns")).toBe(true);
  });
});
