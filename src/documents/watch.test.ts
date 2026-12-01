import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyOf, useDocuments } from "./store";
import { notifyFilesChanged, watchPage } from "./watch";
import type { DocState } from "./session";

const ref = { notebook: "nb", path: "Plans/Q1.md" };
const doc = (text: string) => ({ text }) as DocState;
const setText = (text: string) => useDocuments.setState({ docs: { [keyOf(ref)]: doc(text) } });

beforeEach(() => { vi.useFakeTimers(); useDocuments.setState({ docs: {} }); });
afterEach(() => { vi.useRealTimers(); });

describe("watchPage", () => {
  it("fires once, after the delay, for a burst of unsaved edits to that page", () => {
    setText("a");
    const on = vi.fn();
    const stop = watchPage(ref, on);
    setText("ab");
    setText("abc");
    useDocuments.setState({ docs: { ...useDocuments.getState().docs, other: doc("x") } });
    vi.advanceTimersByTime(299);
    expect(on).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(on).toHaveBeenCalledTimes(1);
    stop();
  });

  it("fires for saved changes to the page or a folder holding it, and not for others", () => {
    const on = vi.fn();
    const stop = watchPage(ref, on);
    notifyFilesChanged({ notebook: "nb", paths: ["Plans/Other.md"] });
    notifyFilesChanged({ notebook: "elsewhere", paths: ["Plans/Q1.md"] });
    vi.advanceTimersByTime(300);
    expect(on).not.toHaveBeenCalled();
    notifyFilesChanged({ notebook: "nb", paths: ["plans/q1.md"] });
    vi.advanceTimersByTime(300);
    expect(on).toHaveBeenCalledTimes(1);
    notifyFilesChanged({ notebook: "nb", paths: ["Plans"] });
    vi.advanceTimersByTime(300);
    expect(on).toHaveBeenCalledTimes(2);
    stop();
  });

  it("stops, and drops a pending call, when stopped", () => {
    const on = vi.fn();
    const stop = watchPage(ref, on);
    setText("a");
    stop();
    vi.advanceTimersByTime(1000);
    setText("b");
    notifyFilesChanged({ notebook: "nb", paths: ["Plans/Q1.md"] });
    vi.advanceTimersByTime(1000);
    expect(on).not.toHaveBeenCalled();
  });
});
