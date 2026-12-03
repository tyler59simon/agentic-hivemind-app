// Weekly and monthly pages that need a notebook (OBS-2 Stage E): the settings a notebook resolves to, and making a period's page
// from its template. No workspace or tab code here; `periodicActions.ts` opens the pages.
import { createDoc, readDoc } from "../../documents/io";
import { folderOf, listNotebooks, notebookMeta, obsidianSetting, pageTitle } from "../../lib/notebooks";
import { loadNotebookInfo } from "./dailyPages";
import { expandTemplate, frontmatterOf } from "./templates";
import { periodPath, periodStart, periodTemplatePath, resolvePeriodic, type Period, type PeriodicSettings } from "./periodic";

/** A notebook's name and what its weekly and monthly notes are set to. */
export interface PeriodicInfo {
  title: string;
  settings: PeriodicSettings;
  /** The settings as stored in the sidecar, for the settings dialog. */
  stored: Record<string, unknown> | undefined;
  /** Whether the Periodic Notes plugin has a settings file in the vault. */
  plugin: boolean;
}

/** Hivemind's own setting wins, then the Periodic Notes plugin's (`.obsidian/plugins/periodic-notes/data.json`), then the
 *  defaults. The week start also reads the Calendar plugin's `weekStart` and `app.json`'s `firstDayOfWeek`. A vault without the plugin, or with a damaged file, simply has none. */
export async function loadPeriodicInfo(notebook: string): Promise<PeriodicInfo> {
  const [meta, books, plugin, calendar, app] = await Promise.all([
    notebookMeta(notebook).catch(() => ({} as Awaited<ReturnType<typeof notebookMeta>>)),
    listNotebooks().catch(() => []),
    obsidianSetting(notebook, "periodic-notes.json").catch(() => null),
    obsidianSetting(notebook, "calendar.json").catch(() => null),
    obsidianSetting(notebook, "app.json").catch(() => null),
  ]);
  return {
    title: books.find((b) => b.id === notebook)?.title ?? "", settings: resolvePeriodic(meta.periodic, plugin, { calendar, app }),
    stored: meta.periodic && typeof meta.periodic === "object" ? (meta.periodic as Record<string, unknown>) : undefined, plugin: plugin !== null,
  };
}

/** The query that holds a notebook's `PeriodicInfo`; settings dialogs invalidate it by the `periodic-settings` key. */
export const periodicQuery = (notebook: string) => ({ queryKey: ["periodic-settings", notebook], queryFn: () => loadPeriodicInfo(notebook) });

/** The page a period was made for: where it is, whether this call made it, and where `{{cursor}}` was in its text. */
export interface PeriodicPage { path: string; created: boolean; text: string; cursor: number | null; missingTemplate: string | null }

/** The page of the period holding `date`, made from the period's template when it does not exist yet; one that exists is left
 *  alone. `{{date}}` and the other variables of the template read the period's first day (the Periodic Notes plugin's way),
 *  not today. A template that cannot be read gives an empty page, and says so in `missingTemplate`. */
export async function ensurePeriodic(notebook: string, period: Period, date: Date, info?: PeriodicInfo): Promise<PeriodicPage> {
  const { title, settings } = info ?? await loadPeriodicInfo(notebook);
  const start = periodStart(period, date, settings.weekStart);
  const path = periodPath(period, settings, start);
  const templatePage = periodTemplatePath(period, settings);
  let text = "";
  let cursor: number | null = null;
  let missingTemplate: string | null = null;
  if (templatePage) {
    try {
      const [template, { templating }] = await Promise.all([readDoc({ notebook, path: templatePage }), loadNotebookInfo(notebook)]);
      ({ text, cursor } = expandTemplate(template.text, {
        title: pageTitle(path), date: start, notebook: title, weekStart: settings.weekStart, dateFormat: templating.dateFormat, timeFormat: templating.timeFormat,
        folder: folderOf(path), created: new Date(), frontmatter: frontmatterOf(template.text),
      }));
    } catch {
      missingTemplate = settings[period].template;
    }
  }
  try {
    await createDoc(notebook, path, text);
    return { path, created: true, text, cursor, missingTemplate };
  } catch (e) {
    // The page was there already (Rust says it exists).
    if (!/exists/i.test(String(e instanceof Error ? e.message : e))) throw e;
    return { path, created: false, text: "", cursor: null, missingTemplate: null };
  }
}
