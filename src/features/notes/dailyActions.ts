// What the user does with daily pages and templates on the Notes page (NS-7A): open Today or another day, and start a page
// from a template. The pages themselves are made by `dailyPages.ts`.
import type { QueryClient } from "@tanstack/react-query";
import { readDoc, treeQuery } from "../../documents/io";
import { toast } from "../../ui/toast";
import { createUnique, openPage } from "./actions";
import { templatesIn } from "./daily";
import { reportUnsupported } from "./templateActions";
import { askAll } from "./templatePrompts";
import { expandTemplate, frontmatterOf, promptsOf } from "./templates";
import { ensureDaily, loadNotebookInfo } from "./dailyPages";
import { placeCursor } from "./placeCursor";

export { placeCursor };

/** Open the daily page of `date`, making it from the daily template when it does not exist. */
export async function openDay(client: QueryClient, notebook: string, date: Date) {
  const day = await ensureDaily(notebook, date);
  if (day.missingTemplate) toast(`The daily template ${day.missingTemplate} was not found, so the page is empty.`, "warn");
  if (day.created) client.invalidateQueries({ queryKey: ["notebook-tree", notebook] });
  const ref = { notebook, path: day.path };
  openPage(ref);
  if (day.created && day.cursor !== null) placeCursor(ref, day.text, day.cursor);
  return ref;
}

export const openToday = (client: QueryClient, notebook: string) => openDay(client, notebook, new Date());

/** The templates of a notebook: the Markdown pages under its templates folder. */
export async function listTemplates(client: QueryClient, notebook: string): Promise<string[]> {
  const [{ settings }, tree] = await Promise.all([loadNotebookInfo(notebook), client.fetchQuery({ ...treeQuery(notebook), staleTime: 0 })]);
  return templatesIn(tree.entries.filter((e) => e.kind === "page").map((e) => e.path), settings.templates);
}

/** Make a page from `template` (a page of the notebook) under a free name in `folder` and open it. `{{title}}` is the page's
 *  name, `{{project}}` the picked project's name. A template that asks questions asks them first; null when the user cancelled one
 *  (no page is made). */
export async function newPageFromTemplate(client: QueryClient, opts: { notebook: string; folder: string; template: string; title: string; project?: string }) {
  const { notebook, folder, template, project } = opts;
  const [source, info] = await Promise.all([readDoc({ notebook, path: template }), loadNotebookInfo(notebook)]);
  const answers = await askAll(promptsOf(source.text));
  if (!answers) return null;
  const now = new Date();
  const front = frontmatterOf(source.text);
  let made: { text: string; cursor: number | null } = { text: "", cursor: null };
  let reported = false;
  const path = await createUnique(notebook, folder, opts.title.trim() || "Untitled", (name) => {
    const { templating } = info;
    const expanded = expandTemplate(source.text, {
      title: name, date: now, notebook: info.title, project, weekStart: info.periodic.weekStart, folder, created: now, frontmatter: front, dateFormat: templating.dateFormat, timeFormat: templating.timeFormat,
    }, answers);
    made = expanded;
    if (!reported) { reported = true; reportUnsupported(expanded.unsupported); }
    return made.text;
  });
  client.invalidateQueries({ queryKey: ["notebook-tree", notebook] });
  const ref = { notebook, path };
  openPage(ref);
  if (made.cursor !== null) placeCursor(ref, made.text, made.cursor);
  return ref;
}
