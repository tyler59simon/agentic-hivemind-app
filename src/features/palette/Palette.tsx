import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { parentFolder } from "../../lib/platform";
import { useLayer } from "../../ui/layers";
import { drawnTab } from "../../documents/viewer";
import { keyOf, useDocuments } from "../../documents/store";
import { isZoomableTab, setDocZoomOf, stepTabZoom } from "../../lib/docZoom";
import { zoomBy } from "../../lib/zoom";
import { format, useShortcutVersion } from "../../lib/shortcuts";
import { useShortcutsDialog } from "../shortcuts/ShortcutsDialog";
import { useEffect, useMemo, useRef, useState } from "react";
import { useMaintenanceEnabled, useProjectsEnabled, useSystemsEnabled, useWikiEnabled } from "../../lib/connection";
import { copyDiagnostics, openLogsFolder, reportProblem } from "../../lib/diagnostics";
import { useAboutDialog } from "../help/AboutDialog";
import { addBookmark, useBookmarked } from "../../lib/bookmarks";
import { turnOffSnippets } from "../../lib/snippets";
import { isPopout } from "../../lib/windows";
import { useWorkspaceDialog } from "../workspaces/WorkspaceDialogs";
import { domains, list } from "../../lib/lm";
import { folderOf, isMarkdown, isPdf, notebooksQuery, pageTitle, treeQuery } from "../../lib/notebooks";
import { pagesQuery } from "../../lib/noteindex";
import { recentQuery, recentRef } from "../../lib/opens";
import { openFromDisk } from "../notes/opening";
import { readDoc } from "../../documents/io";
import type { FileRef } from "../../documents/keys";
import { useRecentPages, watchRecentPages } from "../../lib/recentPages";
import { blockIds, blockRanges, headingList } from "../editor/rich/parse";
import { readTyped } from "./switcher";
import { createNamedPage, currentNotebook, firstNotebook, newPageHere, openPage, splitTyped } from "../notes/actions";
import { anchorAt, bookmarkOfTab, openAtOffset, toggleBookmark } from "../notes/bookmarkActions";
import { openToday } from "../notes/dailyActions";
import { openThisPeriod, stepPeriodic } from "../notes/periodicActions";
import { usePrintIntent } from "../notes/printPage";
import { usePdfPrintIntent } from "../pdf/printState";
import { useTemplateIntent } from "../notes/DailyViews";
import { useImportIntent } from "../import/ImportDialog";
import { useAddNotebook } from "../notes/NotesPage";
import { refreshStore } from "../../lib/refresh";
import { usePdfCapable } from "../../lib/pdfExport";
import { openPdfDialog } from "../pdf/PdfDialog";
import { fuzzy } from "../../lib/text";
import { classify } from "../../lib/errors";
import { isLoose } from "../../lib/opens";
import { useHidden } from "../../shell/hidden";
import { leaveFocusMode, toggleFocusMode, toggleFullscreen, toggleRail, toggleSidebar, useLayout } from "../../shell/layout";
import { useBudget } from "../../shell/useBudget";
import { toast } from "../../ui/toast";
import { openProject, openSettings, openSystem, useApp, type Page, type Route } from "../../store";
import { activeTab, hasTabs, railShown, useWorkspace } from "../../workspace/store";
import { useComparePicker } from "../power/ComparePicker";
import { openFindInFiles } from "../search/FindInFiles";
import { useNotesSearch } from "../search/store";
import { LINE_TOOLS } from "../power/lineTools";
import { playMacro, toggleRecording, useRecorder, type Target } from "../power/macros";
import { toolRunner } from "../power/PowerBar";
import { editorOf, shownEditorOf } from "../power/registry";
import { useInsertIntent } from "../notes/insertTemplate";
import { useProjectIntent } from "../projects/intent";
import { projectsQuery } from "../projects/useProject";
import { systemsQuery, useSystemIntent } from "../systems/useSystem";

/** `section`: the sidebar section this entry goes to; hiding the section drops the entry. */
interface Entry {
  key: string; label: string; detail?: string; section?: Page;
  /** `beside` (Ctrl+Enter, or Ctrl+click) opens a page next to the one on screen. */
  run: (beside?: boolean) => void;
  /** Other names the entry is found by: a page's front matter aliases (OBS-1). */
  also?: string[];
  /** The notebook page the entry opens. */
  page?: FileRef;
}

/** Entries shown at most. */
const SHOWN = 50;

/** The entries `query` finds, best first: by name, or by an alias, which shows as the detail and ranks just below the same match
 *  on the page's own name. */
function rank(list: Entry[], query: string): Entry[] {
  return list
    .map((e) => {
      let name = fuzzy(query, e.label);
      // `folder/Name` also finds the page by its path, as the Create row's own exact check does.
      if (e.page && query.includes("/")) {
        const byPath = fuzzy(query.split(String.fromCharCode(92)).join("/"), e.page.path.replace(/[.](md|markdown)$/i, ""));
        if (byPath !== null && (name === null || byPath > name)) name = byPath;
      }
      const hit = (e.also ?? []).map((a) => ({ a, score: fuzzy(query, a) })).filter((x) => x.score !== null).sort((x, y) => y.score! - x.score!)[0];
      if (hit && (name === null || hit.score! - 1 > name)) return { e: { ...e, detail: [`alias ${hit.a}`, e.detail].filter(Boolean).join(" · ") }, score: hit.score! - 1 };
      return { e, score: name };
    })
    .filter((x) => x.score !== null)
    .sort((a, b) => (b.score! - a.score!))
    .map((x) => x.e);
}

/** Extra commands registered by features (new note, graph, activity, tags…). */
export const EXTRA_COMMANDS: { key: string; label: string; detail?: string; run: () => void }[] = [];

/** Ctrl+O: jump to a note by title. Ctrl+P: run a command. */
export function Palette({ onSettings, onReconnect }: { onSettings: () => void; onReconnect: () => void }) {
  const app = useApp();
  const ws = useWorkspace();
  const client = useQueryClient();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const notes = useQuery({ queryKey: ["list", "*"], queryFn: () => list({ allDomains: true }), enabled: app.palette === "notes" });
  const known = useQuery({ queryKey: ["domains"], queryFn: domains, enabled: app.palette === "commands" });
  const projectsOn = useProjectsEnabled();
  const registry = useQuery({ ...projectsQuery(), enabled: projectsOn && app.palette === "commands" });
  const systemsOn = useSystemsEnabled();
  const wikiOn = useWikiEnabled();
  const pdfOn = usePdfCapable();
  const maintenanceOn = useMaintenanceEnabled();
  const hidden = useHidden((s) => s.hidden);
  const systems = useQuery({ ...systemsQuery(), enabled: systemsOn && app.palette === "commands" });
  const notebooks = useQuery({ ...notebooksQuery(), enabled: app.palette === "notes" });
  // Every indexed page of every notebook (NS-4A). The notebook trees stand in only when the index cannot answer.
  const indexed = useQuery({ ...pagesQuery(), enabled: app.palette === "notes" });
  const trees = useQueries({ queries: (notebooks.data ?? []).map((nb) => ({ ...treeQuery(nb.id), enabled: app.palette === "notes" && indexed.isError })) });
  const recent = useQuery({ ...recentQuery(), enabled: app.palette === "notes" });
  const recentPages = useRecentPages((s) => s.pages);
  useEffect(() => watchRecentPages(), []);
  const addNotebook = useAddNotebook();
  const collapsed = useLayout((s) => s.sidebarCollapsed);
  const focusMode = useLayout((s) => s.focusMode);
  const overlay = useBudget().overlay;
  // The rail only draws beside an open note on the Notes page, so only there is there a rail to show or hide.
  const railHere = app.route.page === "notes" && !app.route.view && hasTabs(ws);
  const keys = useShortcutVersion(); // the entries show the keys as they are now
  // The tab on screen, for the bookmark commands.
  const onTab = app.palette === "commands" ? activeTab(ws) : undefined;
  const tabMark = useMemo(() => bookmarkOfTab(onTab), [onTab?.id, onTab?.title, onTab?.file?.notebook, onTab?.file?.path, onTab?.ref]); // eslint-disable-line react-hooks/exhaustive-deps
  const tabMarked = useBookmarked(tabMark);
  useEffect(() => { setQuery(""); setIndex(0); }, [app.palette]);
  // What had the focus before the palette opened, for the sheet it may open: the palette's own controls are gone by then.
  const before = useRef<Element | null>(null);
  useEffect(() => useApp.subscribe((s, prev) => { if (s.palette && !prev.palette) before.current = document.activeElement; }), []);
  /** Run `act` for the notebook of the focused page, else the first notebook; says so when there is none. */
  const onNotebook = async (act: (notebook: string, folder: string) => unknown) => {
    const { notebook, folder } = currentNotebook(await firstNotebook(client));
    if (!notebook) { toast("Add a notebook first: the Notes page lists them.", "warn"); return; }
    try { await act(notebook, folder); } catch (e) { toast(classify(e).message, "error"); }
  };

  const entries = useMemo<Entry[]>(() => {
    if (app.palette === "notes") {
      const found: Entry[] = (notes.data?.notes ?? []).map((n) => ({
        key: n.ref, label: n.title, detail: `${n.domain} · ${n.type}`,
        run: () => { app.setDomain(n.domain); app.setPalette(null); ws.openNote(n.ref, { title: n.title }); },
      }));
      // Every page of every notebook too, with its notebook and folder as the detail.
      const names = new Map((notebooks.data ?? []).map((nb) => [nb.id, nb.title]));
      const entry = (notebook: string, path: string, also?: string[]): Entry => ({
        key: `${notebook}:${path}`, label: pageTitle(path), detail: [names.get(notebook), folderOf(path)].filter(Boolean).join(" · "), also, page: { notebook, path },
        run: (beside) => { app.setPalette(null); openPage({ notebook, path }, { split: !!beside }); },
      });
      const pages = indexed.data
        ? indexed.data.filter((p) => names.has(p.notebook)).map((p) => entry(p.notebook, p.path, p.aliases))
        : (notebooks.data ?? []).flatMap((nb, i) => (trees[i]?.data?.entries ?? []).filter((e) => e.kind === "page").map((e) => entry(nb.id, e.path)));
      // Files opened from outside a notebook, newest first (NS-1B).
      const files = (recent.data ?? []).filter((r) => r.exists).map((r) => ({
        key: `recent:${r.id}`, label: r.name, detail: `${parentFolder(r.path)} · recent file`,
        run: () => { app.setPalette(null); openPage(recentRef(r)); },
      }));
      // The pages opened most recently in this app lead, newest first, so an empty query shows them and equal matches keep that
      // order; then the newest files from disk (NS-1B).
      const order = new Map(recentPages.map((p, i) => [`${p.notebook}:${p.path}`, i]));
      const lead = pages.filter((p) => order.has(p.key)).sort((a, b) => order.get(a.key)! - order.get(b.key)!);
      return [...lead, ...files.slice(0, 8), ...found, ...pages.filter((p) => !order.has(p.key)), ...files.slice(8)];
    }
    const close = () => app.setPalette(null);
    const page = (route: Route) => () => { close(); app.go(route); };
    // Line tools and macros act on the editor of the focused file tab, when it shows source (NS-6A).
    const tab = activeTab(ws);
    const editor = tab?.kind === "file" ? editorOf(tab.id) : undefined;
    const runTool = toolRunner(() => editor ?? null);
    const macro = useRecorder.getState();
    const power: Entry[] = editor ? [
      ...LINE_TOOLS.map((t) => ({ key: `line:${t.id}`, label: `Lines: ${t.label}`, run: () => { close(); runTool(t); } })),
      { key: "macro-record", label: macro.recording ? "Macro: stop recording" : "Macro: record", detail: format("editor.macro-record"), run: () => { close(); toggleRecording(); editor.focus(); } },
      { key: "macro-play", label: "Macro: play the last one", detail: format("editor.macro-play"), run: () => { close(); void playMacro(editor as unknown as Target, macro.steps, 1); editor.focus(); } },
      { key: "macro-end", label: "Macro: play to the end of the file", run: () => { close(); void playMacro(editor as unknown as Target, macro.steps, "end"); editor.focus(); } },
    ] : [];
    // Export to PDF (DOCOS-1A), HTML and Word, and Print page (DOCOS-1E) when a Markdown page is the tab on screen;
    // the tab runs it.
    const pageOnScreen = tab?.kind === "file" && !!tab.file && isMarkdown(tab.file.path) && railHere;
    if (pageOnScreen) {
      power.push({ key: "export-pdf", label: "Export to PDF…", run: () => { close(); usePrintIntent.getState().request(tab.id, "pdf"); } });
      power.push({ key: "export-html", label: "Export to HTML…", run: () => { close(); usePrintIntent.getState().request(tab.id, "html"); } });
    }
    if (pageOnScreen) power.push({ key: "export-docx", label: "Export to Word…", run: () => { close(); usePrintIntent.getState().request(tab.id, "docx"); } });
    if (pageOnScreen) power.push({ key: "print", label: "Print page", run: () => { close(); usePrintIntent.getState().request(tab.id, "print"); } });
    // Print PDF (PDF-3 Stage E): Ctrl+P is this palette's key, so the PDF tab's Print is a command and a menu item, not a shortcut.
    if (tab?.kind === "file" && tab.file && isPdf(tab.file.path) && railHere && tab.mode !== "history" && tab.mode !== "hex") {
      power.push({ key: "print-pdf", label: "Print PDF…", run: () => { close(); usePdfPrintIntent.getState().request(tab.id); } });
    }
    // Zoom of the document on screen (DOC-ZOOM); the window zoom entries below stay for everything else.
    // What is on screen decides: a file in the hex or large file viewer is zoomed as that, whatever mode its tab has.
    const onScreen = tab?.kind === "file" && tab.file ? drawnTab(tab, useDocuments.getState().docs[keyOf(tab.file)]) : tab;
    const zoomDoc: Entry[] = tab && railHere && isZoomableTab(onScreen) ? [
      { key: "doc-zoom-in", label: "Zoom document in", run: () => { close(); stepTabZoom(tab, 1); } },
      { key: "doc-zoom-out", label: "Zoom document out", run: () => { close(); stepTabZoom(tab, -1); } },
      { key: "doc-zoom-actual", label: "Document actual size", run: () => { close(); stepTabZoom(tab, 0); } },
      { key: "doc-zoom-fit", label: "Fit document to width", run: () => { close(); setDocZoomOf(tab, "fit-width"); } },
    ] : [];
    // Bookmarks (DOCOS-1H B).
    const marks: Entry[] = [
      ...(tabMark ? [{ key: "bookmark-tab", label: tabMarked ? "Remove bookmark of current tab" : "Bookmark current tab", run: () => { close(); void toggleBookmark(client, tabMark, tabMarked); } }] : []),
      ...(editor && tab?.kind === "file" && tab.file && isMarkdown(tab.file.path) ? [{ key: "bookmark-anchor", label: "Bookmark heading or block at cursor", run: () => {
        close();
        const mark = anchorAt(tab.file!, editor.state.doc.toString(), editor.state.selection.main.head);
        if (!mark) { toast("Put the cursor in a block with a ^id, or under a heading.", "warn"); return; }
        addBookmark(client, mark).then(() => toast(`Bookmarked ${mark.title}`), (e) => toast(classify(e).message, "error"));
      } }] : []),
      { key: "show-bookmarks", label: "Show bookmarks", section: "notes" as Page, run: () => { close(); app.go({ page: "notes" }); setTimeout(() => document.querySelector<HTMLElement>(".bookmarks .notebook-toggle")?.focus(), 50); } },
    ];
    // Named workspaces (DOCOS-1H C): they are the main window's layout, so a pop-out has none of these.
    const named: Entry[] = isPopout() ? [] : (["save", "open", "rename", "delete"] as const).map((k) => ({
      key: `workspace-${k}`, label: `${k[0].toUpperCase()}${k.slice(1)} workspace…`,
      run: () => { close(); useWorkspaceDialog.getState().show(k === "save" ? { kind: "save" } : { kind: "pick", then: k }); },
    }));
    const all: Entry[] = [
      { key: "go", label: "Go to note…", detail: format("palette.notes"), run: () => app.setPalette("notes") },
      { key: "new", label: "New note", detail: format("note.new"), run: () => { close(); ws.openTab({ kind: "new-note" }); } },
      { key: "open-file", label: "Open file…", run: () => { close(); void openFromDisk(); } },
      { key: "new-file", label: "New text file", run: () => { close(); ws.openTab({ kind: "new-file" }); } },
      { key: "compare", label: "Compare files…", run: () => { close(); useComparePicker.getState().show(tab?.kind === "file" ? tab.file : undefined); } },
      { key: "find-in-files", label: "Find in files…", detail: "search and replace across a notebook", run: () => { close(); openFindInFiles(); } },
      { key: "zoom-in", label: "Zoom in", detail: format("zoom.in"), run: () => { close(); void zoomBy("in"); } },
      { key: "zoom-out", label: "Zoom out", detail: format("zoom.out"), run: () => { close(); void zoomBy("out"); } },
      { key: "zoom-reset", label: "Reset zoom", detail: format("zoom.reset"), run: () => { close(); void zoomBy("reset"); } },
      ...zoomDoc,
      { key: "sidebar", label: collapsed ? "Expand the sidebar" : "Collapse the sidebar", detail: format("sidebar.toggle"), run: () => { close(); toggleSidebar(); } },
      { key: "focus", label: focusMode ? "Exit focus mode" : "Focus mode", detail: format("focus.toggle"), run: () => { close(); toggleFocusMode(); } },
      { key: "fullscreen", label: "Full screen", detail: format("fullscreen.toggle"), run: () => { close(); void toggleFullscreen(); } },
      ...power,
      ...marks,
      ...named,
      { key: "snippets-off", label: "Turn off CSS snippets", run: () => { close(); turnOffSnippets(); } },
      { key: "home", label: "Home", run: page({ page: "home" }) },
      { key: "notes", label: "Notes", section: "notes" as Page, run: page({ page: "notes" }) },
      { key: "new-page", label: "New page", detail: `${format("note.new")} on Notes`, section: "notes" as Page, run: () => { close(); void newPageHere(client); } },
      { key: "tasks", label: "Tasks", detail: "every task in your notebooks", section: "notes" as Page, run: page({ page: "notes", view: "tasks" }) },
      { key: "views", label: "Views", detail: "saved queries over page properties", section: "notes" as Page, run: page({ page: "notes", view: "views" }) },
      { key: "tags", label: "Tags", detail: "tags across notes and pages, and taxonomy", section: "notes" as Page, run: page({ page: "notes", view: "tags" }) },
      { key: "graph", label: "Open the graph", detail: format("graph.open"), section: "notes" as Page, run: page({ page: "notes", view: "graph" }) },
      { key: "today", label: "Today", detail: "open today's daily page", section: "notes" as Page, run: () => { close(); void onNotebook((notebook) => openToday(client, notebook)); } },
      { key: "this-week", label: "This week's note", detail: "open or make the weekly note", section: "notes" as Page, run: () => { close(); void onNotebook((notebook) => openThisPeriod(client, notebook, "weekly")); } },
      { key: "this-month", label: "This month's note", detail: "open or make the monthly note", section: "notes" as Page, run: () => { close(); void onNotebook((notebook) => openThisPeriod(client, notebook, "monthly")); } },
      ...(onTab?.file && !isLoose(onTab.file) ? [
        { key: "period-previous", label: "Previous weekly or monthly note", detail: "from the open weekly or monthly note", section: "notes" as Page, run: () => { close(); const f = onTab.file!; void stepPeriodic(client, f.notebook, f.path, -1).catch((e) => toast(classify(e).message, "error")); } },
        { key: "period-next", label: "Next weekly or monthly note", detail: "from the open weekly or monthly note", section: "notes" as Page, run: () => { close(); const f = onTab.file!; void stepPeriodic(client, f.notebook, f.path, 1).catch((e) => toast(classify(e).message, "error")); } },
      ] : []),
      ...(tab?.kind === "file" && tab.file && !isLoose(tab.file) && isMarkdown(tab.file.path) && shownEditorOf(tab.id) && !shownEditorOf(tab.id)!.state.readOnly
        ? [{ key: "insert-template", label: "Insert template…", detail: `at the cursor, ${format("editor.insert-template")}`, section: "notes" as Page, run: () => { close(); useInsertIntent.getState().open(tab.id); } }] : []),
      ...(tab?.kind === "file" && tab.file && !isLoose(tab.file) && isMarkdown(tab.file.path)
        ? [{ key: "refresh-pdf-extract", label: "Refresh PDF highlights in this note", detail: "quotes, new and removed annotations, from the PDF the note extracts", section: "notes" as Page, run: () => { close(); const file = tab.file!; void import("../pdf/extractActions").then((m) => m.refreshFromNote(file)); } }] : []),
      { key: "new-from-template", label: "New page from template…", section: "notes" as Page, run: () => { close(); void onNotebook((notebook, folder) => { useTemplateIntent.getState().open(notebook, folder); app.go({ page: "notes" }); }); } },
      { key: "import-onenote", label: "Import from OneNote…", detail: "OneNote section exports (.mht or .docx) as Markdown pages", section: "notes" as Page, run: () => { close(); void onNotebook((notebook, folder) => { useImportIntent.getState().open(notebook, folder); app.go({ page: "notes" }); }); } },
      { key: "add-notebook", label: "Add a notebook…", section: "notes" as Page, run: () => { close(); void addNotebook(); } },
      { key: "people", label: "People", detail: "stakeholders and the tasks they own", section: "notes" as Page, run: page({ page: "notes", view: "people" }) },
      { key: "skills", label: "Skills", detail: "procedures your agents load by name", section: "notes" as Page, run: page({ page: "notes", view: "skills" }) },
      ...(pdfOn ? [{ key: "export-pdf-memory", label: "Export memory as PDF…", detail: "a project report, decision log, runbooks, picked notes or the wiki", run: () => { close(); openPdfDialog(); } }] : []),
      ...(wikiOn ? [{ key: "wiki", label: "Wiki", detail: "the picked project's memory as a wiki", section: "notes" as Page, run: page({ page: "notes", view: "wiki" }) }] : []),
      ...(projectsOn ? [
        { key: "new-project", label: "New project…", run: () => { close(); useProjectIntent.getState().openWizard(); } },
        { key: "new-session", label: "Start an agent session", run: page({ page: "agents", view: "new" }) },
        { key: "project:*", label: "Switch project: All memory", run: () => { close(); openProject(null); } },
        ...(registry.data?.projects ?? []).filter((p) => p.status === "active").map((p) => ({
          key: "project:" + p.slug, label: `Switch project: ${p.name}`, detail: p.tag,
          run: () => { close(); openProject(p.slug); },
        })),
      ] : []),
      ...(systemsOn ? [
        { key: "architecture", label: "Architecture", run: page({ page: "home", tab: "architecture" }) },
        { key: "new-system", label: "New system…", run: () => { close(); app.go({ page: "home", tab: "architecture" }); useSystemIntent.getState().openWizard(); } },
        { key: "sessions", label: "Agents (sessions)", section: "agents" as Page, run: page({ page: "agents" }) },
        ...(systems.data?.systems ?? []).filter((s) => s.status !== "retired").map((s) => ({
          key: "system:" + s.slug, label: `Open system: ${s.name}`, detail: s.tag,
          run: () => { close(); openSystem(s.slug); },
        })),
      ] : []),
      ...EXTRA_COMMANDS.map((c) => ({ ...c, run: () => { close(); c.run(); } })),
      { key: "split", label: "Open the note side by side", detail: format("view.split"), run: () => { ws.split(); close(); } },
      ...(railHere ? [{ key: "rail", label: railShown(ws, overlay) && !focusMode ? "Hide the note's context rail" : "Show the note's context rail", run: () => { toggleRail(overlay); close(); } }] : []),
      { key: "search", label: "Search notes and pages", detail: format("search.focus"), run: () => { close(); leaveFocusMode(); useNotesSearch.getState().focus(); } },
      { key: "active", label: "Search active notes", run: () => { close(); leaveFocusMode(); useNotesSearch.getState().byStatus("active"); } },
      { key: "archive", label: "Search the archive", run: () => { close(); leaveFocusMode(); useNotesSearch.getState().byStatus("archived"); } },
      { key: "back", label: "Back", detail: format("nav.back"), run: () => { close(); app.goBack(); } },
      { key: "refresh", label: "Refresh", run: () => { refreshStore(client); close(); } },
      { key: "reconnect", label: "Reconnect to Living Memory", run: () => { onReconnect(); close(); } },
      { key: "settings", label: "Settings", run: () => { onSettings(); close(); } },
      { key: "shortcuts", label: "Keyboard shortcuts", detail: format("shortcuts.show"), run: () => { close(); useShortcutsDialog.getState().show(before.current); } },
      { key: "schedules", label: "Schedules", detail: "Settings: briefings, maintenance, rebuilds and automations", run: () => { close(); openSettings("schedules"); } },
      { key: "spend", label: "Spend", detail: "Settings: budgets and today's spending", run: () => { close(); openSettings("spend"); } },
      { key: "copy-diagnostics", label: "Copy diagnostics", detail: "version, settings summary and the end of the log; no note text", run: () => { close(); void copyDiagnostics(); } },
      { key: "open-logs", label: "Open logs folder", run: () => { close(); void openLogsFolder(); } },
      { key: "report-problem", label: "Report a problem", detail: "copies diagnostics, then opens a new GitHub issue", run: () => { close(); void reportProblem(); } },
      { key: "about", label: "About Hivemind", detail: "version and folders", run: () => { close(); useAboutDialog.getState().show(before.current); } },
      ...(maintenanceOn ? [{ key: "maintenance", label: "Maintenance", detail: "Settings: automatic note review", run: () => { close(); openSettings("maintenance"); } }] : []),
      ...(known.data?.domains ?? []).map((d) => ({
        key: "domain:" + d.name, label: `Switch domain: ${d.name}`, detail: `${d.active} notes`,
        run: () => { app.setDomain(d.name); close(); },
      })),
    ];
    return all.filter((e) => !e.section || !hidden.includes(e.section));
  }, [app, ws, notes.data, known.data, registry.data, projectsOn, systems.data, systemsOn, wikiOn, pdfOn, maintenanceOn, hidden, client, onSettings, onReconnect, notebooks.data, trees, indexed.data, addNotebook, recent.data, recentPages, keys, collapsed, focusMode, overlay, railHere, tabMark, tabMarked]);

  // What is typed, read as `Page#heading`, `Page#^block` or a plain search (OBS-1 stage C).
  const typed = useMemo(() => (app.palette === "notes" ? readTyped(query) : { kind: "pages" as const }), [app.palette, query]);
  const target = useMemo(() => (typed.kind === "pages" ? undefined : rank(entries.filter((e) => e.page), typed.page)[0]?.page), [entries, typed]);
  const body = useQuery({
    queryKey: ["switcher-text", target?.notebook, target?.path],
    queryFn: async () => {
      const open = useDocuments.getState().docs[keyOf(target!)];
      return open && open.status !== "loading" && open.status !== "error" ? open.text : (await readDoc(target!)).text;
    },
    enabled: !!target && isMarkdown(target.path), gcTime: 0, retry: false,
  });
  // Where the Create row would put the page: `folder/Name` in that folder, a bare name where Ctrl+N puts a page.
  const create = useMemo(() => {
    if (app.palette !== "notes" || typed.kind !== "pages" || !query.trim()) return null;
    const named = splitTyped(query);
    if (!named) return null;
    const here = currentNotebook(notebooks.data?.[0]?.id);
    const pagesHere = entries.filter((e) => e.page && e.page.notebook === here.notebook);
    const stem = (path: string) => path.replace(/\.(md|markdown)$/i, "").toLowerCase();
    const want = named.name.toLowerCase();
    const taken = named.folder !== null
      ? pagesHere.some((e) => stem(e.page!.path) === `${named.folder!.toLowerCase()}/${want}`)
      : pagesHere.some((e) => e.label.toLowerCase() === want || (e.also ?? []).some((a) => a.toLowerCase() === want));
    return taken ? null : query.trim();
  }, [app.palette, typed, query, entries, notebooks.data]);

  const shown = useMemo(() => {
    if (typed.kind !== "pages") {
      if (!target || !body.data) return [];
      const title = pageTitle(target.path);
      const close = () => app.setPalette(null);
      if (typed.kind === "headings") {
        const list = headingList(body.data).filter((h) => h.title).map((h) => ({ h, score: fuzzy(typed.filter, h.title) })).filter((x) => x.score !== null);
        if (typed.filter) list.sort((x, y) => y.score! - x.score!);
        return list.slice(0, SHOWN).map(({ h }, i): Entry => ({
          key: `heading:${i}`, label: h.title, detail: `${"#".repeat(h.level)} · ${title}`,
          run: (beside) => { close(); openAtOffset(target, body.data!, h.from, { split: !!beside }); },
        }));
      }
      const ranges = blockRanges(body.data);
      const list = blockIds(body.data).map((b, i) => ({ b, from: ranges[i].from, score: fuzzy(typed.filter, `${b.id} ${b.line}`) })).filter((x) => x.score !== null);
      if (typed.filter) list.sort((x, y) => y.score! - x.score!);
      return list.slice(0, SHOWN).map(({ b, from }): Entry => ({
        key: `block:${b.id}`, label: `^${b.id}`, detail: `${b.line.length > 80 ? `${b.line.slice(0, 80)}…` : b.line} · ${title}`,
        run: (beside) => { close(); openAtOffset(target, body.data!, from, { split: !!beside }); },
      }));
    }
    const best = rank(entries, query).slice(0, SHOWN);
    if (app.palette !== "notes") return best;
    // Ctrl+O ends with Create (when no page has the typed name) and the way to any file on disk (NS-1B).
    return [
      ...best,
      ...(create ? [{ key: "create", label: `Create ${create}`, detail: "Shift+Enter", run: (beside?: boolean) => { app.setPalette(null); void createNamedPage(client, create, { split: !!beside }); } }] : []),
      { key: "open-from-disk", label: "Open file from disk…", detail: "any file", run: () => { app.setPalette(null); void openFromDisk(); } },
    ];
  }, [entries, query, app, typed, target, body.data, create, client]);

  // Escape closes the palette, and only the palette when it is open over a dialog (DESK-4).
  useLayer(!!app.palette, () => app.setPalette(null));
  if (!app.palette) return null;
  const choose = (entry?: Entry, beside = false) => entry?.run(beside);
  return (
    <div className="overlay" onMouseDown={() => app.setPalette(null)}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()} role="dialog" aria-label="Palette">
        <input autoFocus value={query} placeholder={app.palette === "notes" ? "Go to note or page…" : "Run a command…"}
          onChange={(e) => { setQuery(e.target.value); setIndex(0); }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(i + 1, shown.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
            else if (e.key === "Enter") {
              // Shift+Enter makes the page typed, whatever is selected; Ctrl+Enter opens beside the page on screen (as Ctrl+click does).
              const make = e.shiftKey && app.palette === "notes" && typed.kind === "pages" && splitTyped(query) ? query.trim() : null;
              if (make) void createNamedPage(client, make, { split: e.ctrlKey || e.metaKey }).then(() => undefined), app.setPalette(null);
              else choose(shown[index], e.ctrlKey || e.metaKey);
            }
          }} />
        <ul>
          {shown.map((entry, i) => (
            <li key={entry.key}>
              <button className={i === index ? "on" : ""} onMouseEnter={() => setIndex(i)} onClick={(e) => choose(entry, e.ctrlKey || e.metaKey)}>
                <span>{entry.label}</span>{entry.detail && <span className="muted">{entry.detail}</span>}
              </button>
            </li>
          ))}
          {app.palette === "notes" && (notes.isLoading || (typed.kind !== "pages" && !!target && body.isLoading)) && <li className="muted pad">Loading…</li>}
        </ul>
        <div className="visually-hidden" role="status">{shown.length ? `${shown.length} ${shown.length === 1 ? "result" : "results"}` : "No results"}</div>
      </div>
    </div>
  );
}
