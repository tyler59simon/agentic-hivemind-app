// Daily pages and templates that need a notebook (NS-7A): the settings a notebook resolves to, making a day's page from its
// template, and reading a template. No workspace or tab code here, so the Quick capture window can use it too.
import { createDoc, readDoc } from "../../documents/io";
import { folderOf, listNotebooks, notebookMeta, obsidianSetting, pageTitle } from "../../lib/notebooks";
import { resolvePeriodic, type PeriodicSettings } from "./periodic";
import { dailyPath, dailyPathLegacy, resolveDaily, templatePath, type DailySettings } from "./daily";
import { expandTemplate, frontmatterOf, resolveTemplating, type TemplatingSettings } from "./templates";

/** A notebook's name and daily settings. */
export interface NotebookInfo {
  title: string;
  settings: DailySettings;
  /** The templates settings: date and time formats and folder templates (OBS-2 Stage F). */
  templating: TemplatingSettings;
  /** The weekly and monthly settings, for the week start and for telling which period a page is the note of. */
  periodic: PeriodicSettings;
  /** The settings as stored, for the settings dialog. */
  stored: Record<string, unknown> | undefined;
}

/** The notebook's name and what its daily notes and templates are set to: read from its sidecar, falling back to the vault's
 *  own Obsidian settings. Without a setting anywhere the defaults apply. */
export async function loadNotebookInfo(notebook: string): Promise<NotebookInfo> {
  const [meta, books] = await Promise.all([notebookMeta(notebook).catch(() => ({} as Awaited<ReturnType<typeof notebookMeta>>)), listNotebooks().catch(() => [])]);
  // A vault with no Obsidian settings, or damaged ones, simply has none.
  const [daily, templates, templater, plugin, calendar, app] = await Promise.all([
    obsidianSetting(notebook, "daily-notes.json").catch(() => null),
    obsidianSetting(notebook, "templates.json").catch(() => null),
    obsidianSetting(notebook, "templater.json").catch(() => null),
    obsidianSetting(notebook, "periodic-notes.json").catch(() => null),
    obsidianSetting(notebook, "calendar.json").catch(() => null),
    obsidianSetting(notebook, "app.json").catch(() => null),
  ]);
  return {
    title: books.find((b) => b.id === notebook)?.title ?? "", settings: resolveDaily(meta.daily, { templates: meta.templates, inbox: meta.inbox }, { daily, templates }),
    templating: resolveTemplating(meta.templating, { templates, templater }),
    periodic: resolvePeriodic(meta.periodic, plugin, { calendar, app }),
    stored: meta.daily && typeof meta.daily === "object" ? meta.daily : undefined,
  };
}

/** The query that holds a notebook's `NotebookInfo`; settings dialogs invalidate it by the `daily-settings` key. */
export const dailyQuery = (notebook: string) => ({ queryKey: ["daily-settings", notebook], queryFn: () => loadNotebookInfo(notebook) });

/** The day a page was made for: where it is, whether this call made it, and where `{{cursor}}` was in its text. */
export interface DailyPage { path: string; created: boolean; text: string; cursor: number | null; missingTemplate: string | null }

/** The page of `date` in `notebook`, made from the daily template when it does not exist yet; one that exists is left alone.
 *  A template that cannot be read gives an empty page, and says so in `missingTemplate`. */
export async function ensureDaily(notebook: string, date: Date, info?: NotebookInfo): Promise<DailyPage> {
  const { title, settings, templating, periodic } = info ?? await loadNotebookInfo(notebook);
  const path = dailyPath(settings, date);
  // A page named with the old week-of-year count (late December, formats with `w` or `ww`) is still the day's page.
  const legacy = dailyPathLegacy(settings, date);
  if (legacy) {
    const there = (p: string) => readDoc({ notebook, path: p }).then(() => true, () => false);
    if (!(await there(path)) && (await there(legacy))) return { path: legacy, created: false, text: "", cursor: null, missingTemplate: null };
  }
  let text = "";
  let cursor: number | null = null;
  let missingTemplate: string | null = null;
  if (settings.template) {
    try {
      const template = await readDoc({ notebook, path: templatePath(settings.template) });
      ({ text, cursor } = expandTemplate(template.text, { title: pageTitle(path), date, notebook: title, weekStart: periodic.weekStart, dateFormat: templating.dateFormat, timeFormat: templating.timeFormat, folder: folderOf(path), created: new Date(), frontmatter: frontmatterOf(template.text) }));
    } catch {
      missingTemplate = settings.template;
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
