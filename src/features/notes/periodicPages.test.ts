// OBS-2 Stage E: the settings a notebook resolves to (sidecar, then the Periodic Notes plugin, then the defaults) and making a
// period's page from its template with the period's own dates.
import { invoke } from "@tauri-apps/api/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PERIODIC } from "./periodic";
import { ensurePeriodic, loadPeriodicInfo } from "./periodicPages";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

type Handler = (args: Record<string, unknown>) => unknown;
let rust: Record<string, Handler>;
const sent: { cmd: string; args: Record<string, unknown> }[] = [];
beforeEach(() => {
  rust = {};
  sent.length = 0;
  vi.mocked(invoke).mockImplementation(async (cmd: string, args?: unknown) => {
    sent.push({ cmd, args: (args ?? {}) as Record<string, unknown> });
    const handler = rust[cmd];
    if (!handler) throw new Error(`no Rust command ${cmd} in this test`);
    return handler((args ?? {}) as Record<string, unknown>);
  });
});

const loaded = (text: string) => ({ text, sha256: "s", size: text.length, mtimeMs: 1, format: { encoding: "UTF-8", bom: false, eol: "lf" }, readOnly: null, binary: false });
const notebook = (periodic: unknown, plugin: unknown) => {
  rust.notebooks_list = () => [{ id: "nb-1", title: "Work", path: "C:\\work", added: "" }];
  rust.notebook_meta_get = () => (periodic ? { periodic } : {});
  rust.obsidian_setting = ({ name }) => (name === "periodic-notes.json" ? plugin : null);
};

describe("a notebook's weekly and monthly settings", () => {
  it("come from its sidecar first, then the Periodic Notes plugin's file, then the defaults", async () => {
    notebook({ weekly: { folder: "Mine" } }, { weekly: { folder: "Theirs", format: "YYYY-[W]WW", enabled: true }, monthly: { format: "MMM YYYY" } });
    const info = await loadPeriodicInfo("nb-1");
    expect(info).toMatchObject({ title: "Work", plugin: true, stored: { weekly: { folder: "Mine" } } });
    expect(info.settings.weekly).toEqual({ enabled: true, folder: "Mine", format: "YYYY-[W]WW", template: null });
    expect(info.settings.monthly).toEqual({ ...DEFAULT_PERIODIC.monthly, format: "MMM YYYY" });
    expect(sent.filter((s) => s.cmd === "obsidian_setting").map((s) => s.args.name).sort()).toEqual(["app.json", "calendar.json", "periodic-notes.json"]);
    expect(info.settings.weekStart).toBe(0);
  });

  it("are the defaults for a vault without the plugin, and a damaged plugin file counts as none", async () => {
    notebook(null, null);
    expect(await loadPeriodicInfo("nb-1")).toMatchObject({ settings: DEFAULT_PERIODIC, plugin: false, stored: undefined });
    rust.obsidian_setting = () => { throw new Error(".obsidian/plugins/periodic-notes/data.json is not valid JSON"); };
    expect((await loadPeriodicInfo("nb-1")).settings).toEqual(DEFAULT_PERIODIC);
  });
});

describe("making a week's or month's page", () => {
  const TEMPLATE = "# {{title}}\n{{date}} {{date:gggg-[W]ww}} {{date:MMMM}} {{notebook}}\n\n{{cursor}}";

  it("fills a weekly template with the week's first day, not today", async () => {
    notebook({ weekStart: "monday", weekly: { enabled: true, template: "Templates/Weekly" } }, null);
    rust.file_read = ({ path }) => { expect(path).toBe("Templates/Weekly.md"); return loaded(TEMPLATE); };
    rust.file_create = () => ({ sha256: "s", size: 1, mtimeMs: 1 });
    // Thursday Dec 31 2026 is in the week that started on Monday Dec 28 and is ISO week 53.
    const page = await ensurePeriodic("nb-1", "weekly", new Date(2026, 11, 31, 9, 30));
    expect(page).toMatchObject({ path: "Weekly/2026-W53.md", created: true, text: "# 2026-W53\n2026-12-28 2026-W53 December Work\n\n", missingTemplate: null });
    expect(page.cursor).toBe(page.text.length);
    expect(sent.find((s) => s.cmd === "file_create")?.args).toEqual({ notebook: "nb-1", path: "Weekly/2026-W53.md", text: page.text });
  });

  it("takes the week start from the Calendar plugin's file when Hivemind has none", async () => {
    notebook({ weekly: { enabled: true } }, null);
    rust.obsidian_setting = ({ name }) => (name === "calendar.json" ? { weekStart: "monday" } : null);
    expect((await loadPeriodicInfo("nb-1")).settings.weekStart).toBe(1);
  });

  it("fills a monthly template with the first of the month, and a week on Sunday with Sunday", async () => {
    notebook({ monthly: { enabled: true, template: "T/M.md" }, weekStart: "sunday", weekly: { enabled: true, template: "T/W" } }, null);
    rust.file_read = () => loaded("{{date}}|{{date:dddd}}");
    rust.file_create = () => ({ sha256: "s", size: 1, mtimeMs: 1 });
    expect(await ensurePeriodic("nb-1", "monthly", new Date(2026, 10, 22))).toMatchObject({ path: "Monthly/2026-11.md", text: "2026-11-01|Sunday" });
    expect(await ensurePeriodic("nb-1", "weekly", new Date(2026, 10, 25))).toMatchObject({ path: "Weekly/2026-W48.md", text: "2026-11-22|Sunday" });
  });

  it("leaves a page that exists as it is, and makes an empty one when the template is gone", async () => {
    notebook({ weekly: { enabled: true, template: "Gone" } }, null);
    rust.file_read = () => { throw new Error("does not exist"); };
    rust.file_create = () => { throw new Error("C:\\work\\Weekly\\2026-W48.md already exists"); };
    expect(await ensurePeriodic("nb-1", "weekly", new Date(2026, 10, 25))).toMatchObject({ created: false, cursor: null, missingTemplate: null });
    rust.file_create = () => ({ sha256: "s", size: 0, mtimeMs: 1 });
    expect(await ensurePeriodic("nb-1", "weekly", new Date(2026, 10, 25))).toMatchObject({ created: true, text: "", missingTemplate: "Gone" });
  });
});
