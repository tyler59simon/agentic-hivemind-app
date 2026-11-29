// NS-9A: the relative targets of a vault's "relative path" link format.
import { describe, expect, it } from "vitest";
import { resolvePage } from "./resolve";

const pages = ["Inbox.md", "Projects/Plan.md", "Projects/Notes.md", "Archive/Plan.md", "Archive/Old/Notes.md", "Logs/run.log"];
const from = (path: string) => ({ notebook: "nb-1", path });
const at = (path: string) => ({ ref: { notebook: "nb-1", path } });

describe("resolvePage with ./ and ../", () => {
  it("reads them from the page's folder", () => {
    expect(resolvePage("../Archive/Plan", from("Projects/Notes.md"), pages)).toEqual(at("Archive/Plan.md"));
    expect(resolvePage("./Plan", from("Projects/Notes.md"), pages)).toEqual(at("Projects/Plan.md"));
    expect(resolvePage("../Archive/Old/Notes.md", from("Projects/Notes.md"), pages)).toEqual(at("Archive/Old/Notes.md"));
    expect(resolvePage("./Logs/run.log", from("Inbox.md"), pages)).toEqual(at("Logs/run.log"));
    expect(resolvePage("../Plan", from("Archive/Old/Notes.md"), pages)).toEqual(at("Archive/Plan.md"));
  });

  it("do not fall back to a name search, so ../Plan from Projects is not Projects/Plan", () => {
    expect(resolvePage("../Plan", from("Projects/Notes.md"), pages)).toEqual({ missing: "Plan.md" });
    expect(resolvePage("./Nothing", from("Projects/Notes.md"), pages)).toEqual({ missing: "Projects/Nothing.md" });
  });

  it("name nothing above the notebook's root, and a page made for one goes inside it", () => {
    expect(resolvePage("../Inbox", from("Inbox.md"), pages)).toEqual({ missing: "Inbox.md" });
    expect(resolvePage("../../Plan", from("Projects/Notes.md"), pages)).toEqual({ missing: "Plan.md" });
    expect(resolvePage("..", from("Inbox.md"), pages)).toEqual({ missing: "Untitled.md" });
  });
});
