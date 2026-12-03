// What templates do to pages (OBS-2 Stage F): put a template into the open page at the cursor, and start a new page from the template
// of its folder. The pure parts are in `templates.ts`; the questions a template asks are shown by `TemplateDialogs.tsx`. No
// workspace or tab code here beyond the editor view it is given.
import { isolateHistory } from "@codemirror/commands";
import type { EditorView } from "@codemirror/view";
import { readDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { folderOf, pageTitle } from "../../lib/notebooks";
import { toast } from "../../ui/toast";
import { dailyDateOf, templatePath } from "./daily";
import { periodOfPage } from "./periodic";
import { loadNotebookInfo } from "./dailyPages";
import { askAll } from "./templatePrompts";
import { expandTemplate, folderTemplateFor, frontmatterOf, planInsertion, promptsOf } from "./templates";

/** Say once which Templater calls were left as written, and that none of them ran. */
export function reportUnsupported(tags: string[]) {
  if (!tags.length) return;
  const shown = tags.slice(0, 3).map((t) => (t.length > 60 ? `${t.slice(0, 57)}...` : t)).join(", ");
  toast(`${tags.length === 1 ? "A Templater call is" : `${tags.length} Templater calls are`} not supported and ${tags.length === 1 ? "was" : "were"} left as written (nothing was run): ${shown}${tags.length > 3 ? `, and ${tags.length - 3} more` : ""}`, "warn");
}

/** What a new page in a folder starts from. `make(name)` is the page's text for the free name it got. */
export interface FolderStart { make: (name: string) => { text: string; cursor: number | null } }

/** The start of a new page in `folder`, from the folder's template (set in Notebook settings, else the Templater plugin's
 *  `folder_templates`): null when the folder has none or it cannot be read (the page is then empty, with a warning for a template
 *  that is set but missing), "cancel" when the user cancelled one of the template's questions. */
export async function folderStart(notebook: string, folder: string): Promise<FolderStart | "cancel" | null> {
  let template: string | null = null;
  let source = "";
  let info: Awaited<ReturnType<typeof loadNotebookInfo>>;
  try {
    info = await loadNotebookInfo(notebook);
    template = folderTemplateFor(info.templating.folders, folder);
    if (!template) return null;
    source = (await readDoc({ notebook, path: templatePath(template) })).text;
  } catch {
    if (template) toast(`The folder template ${template} was not found, so the page is empty.`, "warn");
    return null;
  }
  const answers = await askAll(promptsOf(source));
  if (!answers) return "cancel";
  const now = new Date();
  const front = frontmatterOf(source);
  let reported = false;
  return {
    make: (name) => {
      const made = expandTemplate(source, {
        title: name, date: now, notebook: info.title, folder, weekStart: info.periodic.weekStart, created: now, frontmatter: front,
        dateFormat: info.templating.dateFormat, timeFormat: info.templating.timeFormat,
      }, answers);
      if (!reported) { reported = true; reportUnsupported(made.unsupported); }
      return made;
    },
  };
}

/** Put `template` (a page of the notebook) into the page `view` shows, at the selection, as one change the editor can undo in one step.
 *  A template that asks questions asks them first; cancelling one leaves the page untouched. Its front matter is merged into the
 *  page's (the page's values win, lists are joined), its `{{cursor}}` or `tp.file.cursor()` places the caret. False when nothing went in. */
export async function insertTemplate(view: EditorView, ref: FileRef, template: string): Promise<boolean> {
  const [source, info] = await Promise.all([readDoc({ notebook: ref.notebook, path: template }), loadNotebookInfo(ref.notebook)]);
  const answers = await askAll(promptsOf(source.text));
  if (!answers) return false;
  if (!view.dom.isConnected) { toast("The page was closed before the template went in.", "warn"); return false; }
  if (view.state.readOnly) { toast("This page is read-only.", "warn"); return false; }
  const page = view.state.doc.toString();
  // A daily note's date is its day and a weekly or monthly note's is the period's first day, as when those pages are made; any other
  // page starts from now.
  const now = new Date();
  const time = (day: Date) => new Date(day.getFullYear(), day.getMonth(), day.getDate(), now.getHours(), now.getMinutes(), now.getSeconds());
  const period = periodOfPage(info.periodic, ref.path);
  const daily = period ? null : dailyDateOf(info.settings, ref.path);
  const date = period ? period.start : daily ? time(daily) : now;
  const expanded = expandTemplate(source.text, {
    title: pageTitle(ref.path), date, weekStart: info.periodic.weekStart, notebook: info.title, folder: folderOf(ref.path), frontmatter: frontmatterOf(page),
    dateFormat: info.templating.dateFormat, timeFormat: info.templating.timeFormat,
  }, answers);
  const plan = planInsertion(page, view.state.selection.main, expanded);
  view.dispatch({ changes: plan.changes, selection: { anchor: plan.anchor }, scrollIntoView: true, userEvent: "input.template", annotations: isolateHistory.of("full") });
  view.focus();
  reportUnsupported(expanded.unsupported);
  if (plan.warn) toast(plan.warn, "warn");
  return true;
}
