// OBS-2 Stage F: template expansion (core variables and the fixed list of Templater calls), prompts, folder templates, settings
// fallbacks and the merge of a template into a page. Dates are local, built from a fixed "now".
import { describe, expect, it } from "vitest";
import {
  expandTemplate, folderTemplateFor, mergeProperties, planInsertion, promptsOf, resolveTemplating, splitFront, templateLabels, templatingPatch, type TemplateContext,
} from "./templates";

// Sunday 22 November 2026, 09:07.
const now = new Date(2026, 10, 22, 9, 7);
const ctx: TemplateContext = { title: "Plan", date: now, notebook: "Work", folder: "Projects/Alpha", created: new Date(2026, 10, 1, 8, 30), frontmatter: { status: "open", tags: ["a", "b"], "due date": "2026-12-01", n: 3 } };
const run = (t: string, over: Partial<TemplateContext> = {}, answers: string[] = []) => expandTemplate(t, { ...ctx, ...over }, answers);

describe("core variables", () => {
  it("fill {{title}}, {{date}}, {{time}} and their formats, and use the vault's formats for the bare forms", () => {
    expect(run("{{title}} {{date}} {{time}} {{date:dddd D MMMM}} {{time:hh:mm A}}").text).toBe("Plan 2026-11-22 09:07 Sunday 22 November 09:07 AM");
    expect(run("{{date}} {{time}} {{date:YYYY}}", { dateFormat: "DD/MM/YYYY", timeFormat: "h:mm a" }).text).toBe("22/11/2026 9:07 am 2026");
    expect(run("{{date}}", { dateFormat: "" }).text).toBe("2026-11-22");
  });

  it("add {{yesterday}} and {{tomorrow}}", () => {
    expect(run("{{yesterday}} {{tomorrow}} {{tomorrow:ddd D}}").text).toBe("2026-11-21 2026-11-23 Mon 23");
  });

  it("are read once: a value that looks like a tag or variable is not expanded again", () => {
    expect(run("{{title}}|{{notebook}}", { title: "<% tp.file.title %>", notebook: "{{date}}" }).text).toBe("<% tp.file.title %>|{{date}}");
  });
});

describe("date offsets and Templater dates", () => {
  it("move tp.date.now by days, negative days and ISO durations", () => {
    expect(run('<% tp.date.now("YYYY-MM-DD", 7) %>').text).toBe("2026-11-29");
    expect(run('<% tp.date.now("YYYY-MM-DD", -22) %>').text).toBe("2026-10-31");
    expect(run("<% tp.date.now() %>").text).toBe("2026-11-22");
    expect(run('<% tp.date.now("YYYY-MM-DD", "P1M") %>').text).toBe("2026-12-22");
    expect(run('<% tp.date.now("YYYY-MM-DD", "-P1W2D") %>').text).toBe("2026-11-13");
    expect(run('<% tp.date.now("YYYY-MM-DD", "P1Y") %>').text).toBe("2027-11-22");
    expect(run('<% tp.date.now("ddd", 1) %>').text).toBe("Mon");
  });

  it("clamp a month offset to the last day of the month", () => {
    expect(run('<% tp.date.now("YYYY-MM-DD", "P1M") %>', { date: new Date(2026, 0, 31) }).text).toBe("2026-02-28");
  });

  it("give tomorrow, yesterday and weekday counted from the first day of the week", () => {
    expect(run("<% tp.date.tomorrow() %> <% tp.date.yesterday('ddd') %>").text).toBe("2026-11-23 Sat");
    // Sunday first: 22 November is the first day. Monday first: it is the sixth.
    expect(run('<% tp.date.weekday("YYYY-MM-DD", 0) %>').text).toBe("2026-11-22");
    expect(run('<% tp.date.weekday("YYYY-MM-DD", 0) %>', { weekStart: 1 }).text).toBe("2026-11-16");
    expect(run('<% tp.date.weekday("YYYY-MM-DD", 4) %>', { weekStart: 1 }).text).toBe("2026-11-20");
    expect(run('<% tp.date.weekday("YYYY-MM-DD", -7) %>').text).toBe("2026-11-15");
  });

  it("start from the date of the context, so a periodic note's first day is the base", () => {
    expect(run('<% tp.date.now("YYYY-MM-DD", 1) %>', { date: new Date(2026, 11, 28) }).text).toBe("2026-12-29");
  });
});

describe("the fixed list of Templater calls", () => {
  it("reads tp.file.title, folder, creation_date and tp.frontmatter", () => {
    expect(run("<% tp.file.title %>").text).toBe("Plan");
    expect(run("<% tp.file.folder() %>|<% tp.file.folder(true) %>").text).toBe("Alpha|Projects/Alpha");
    expect(run("<% tp.file.folder() %>|<% tp.file.folder(true) %>", { folder: "" }).text).toBe("|/");
    expect(run('<% tp.file.creation_date("YYYY-MM-DD") %> <% tp.file.creation_date() %>').text).toBe("2026-11-01 2026-11-01 08:30");
    expect(run('<% tp.frontmatter.status %> <% tp.frontmatter["due date"] %> <% tp.frontmatter.tags %> <% tp.frontmatter.n %> [<% tp.frontmatter.missing %>]').text)
      .toBe("open 2026-12-01 a,b 3 []");
  });

  it("puts the caret where tp.file.cursor() or {{cursor}} is, the lowest number first", () => {
    expect(run("a<% tp.file.cursor() %>b").cursor).toBe(1);
    expect(run("ab{{cursor}}c<% tp.file.cursor(2) %>").cursor).toBe(2);
    expect(run("a<% tp.file.cursor(3) %>b<% tp.file.cursor(2) %>c").cursor).toBe(2);
    expect(run("no caret").cursor).toBeNull();
    expect(run("a<% tp.file.cursor() %>b").text).toBe("ab");
  });

  it("leaves everything else as written, runs nothing and lists it once", () => {
    const sentinel = globalThis as { __templateRan?: boolean };
    delete sentinel.__templateRan;
    const text = [
      '<% (globalThis.__templateRan = true) %>',
      '<%* tR += "x" %>',
      '<% tp.user.script() %>',
      '<% tp.date.now("YYYY") + "!" %>',
      '<% tp.date.now(formatVar) %>',
      '<% tp.file.title() %>',
      '<% tp.file.path(true) %>',
      '<% tp.web.daily_quote() %>',
      '<% tp.date.now("YYYY-MM-DD", 7, "2026-01-01", "YYYY-MM-DD") %>',
      '<% tp.system.suggester(items, items) %>',
      '<% tp.date.now("YYYY-MM-DD", 1.5) %>',
      '<%= tp.file.title %>',
      '<% tp.file.title %>',
      '<% tp.file.title %>',
      '<% tp.date.tomorrow("a") ; tp.file.title %>',
    ].join("\n");
    const out = run(text, { created: undefined });
    expect(sentinel.__templateRan).toBeUndefined();
    const lines = out.text.split("\n");
    expect(lines.slice(0, 11)).toEqual(text.split("\n").slice(0, 11));
    expect(lines[11]).toBe("<%= tp.file.title %>");
    expect(lines.slice(12, 14)).toEqual(["Plan", "Plan"]);
    expect(lines[14]).toBe('<% tp.date.tomorrow("a") ; tp.file.title %>');
    expect(out.unsupported).toHaveLength(new Set(text.split("\n").filter((l) => l !== "<% tp.file.title %>")).size);
    expect(new Set(out.unsupported).size).toBe(out.unsupported.length);
  });

  it("leaves tp.file.creation_date as written when the page's creation time is not known", () => {
    const out = run('<% tp.file.creation_date() %>', { created: undefined });
    expect(out.text).toBe("<% tp.file.creation_date() %>");
    expect(out.unsupported).toEqual(["<% tp.file.creation_date() %>"]);
  });

  it("trims white space around a tag with the underscore and one line break with the dash", () => {
    expect(run("a  \n<%_ tp.file.title _%>  \n b").text).toBe("aPlanb");
    expect(run("a\n<%- tp.file.title -%>\nb").text).toBe("aPlanb");
    expect(run("a\n\n<%- tp.file.title -%>\n\nb").text).toBe("a\nPlan\nb");
    expect(run("a <% tp.file.title %> b").text).toBe("a Plan b");
  });
});

describe("prompts", () => {
  const t = 'Name: <% tp.system.prompt("Your name", "Ann") %>\nKind: <% tp.system.suggester(["Big", "Small"], ["big", "small"]) %>\nAgain: <% tp.system.prompt("Notes", null, false, true) %>';

  it("are listed in the order they are asked, with their defaults and options", () => {
    expect(promptsOf(t)).toEqual([
      { kind: "prompt", question: "Your name", initial: "Ann", multiline: false },
      { kind: "suggest", labels: ["Big", "Small"], values: ["big", "small"], placeholder: "" },
      { kind: "prompt", question: "Notes", initial: "", multiline: true },
    ]);
  });

  it("do not list a call that is not read", () => {
    expect(promptsOf('<% tp.system.prompt(question) %> <% tp.system.suggester(["a"], ["a", "b"]) %> <% tp.system.prompt("a") + 1 %> <% tp.system.clipboard() %>')).toEqual([]);
  });

  it("put the replies in the page in order, and fall back to the default and the first value without one", () => {
    expect(run(t, {}, ["Bo", "small", "x\ny"]).text).toBe("Name: Bo\nKind: small\nAgain: x\ny");
    expect(run(t).text).toBe("Name: Ann\nKind: big\nAgain: ");
  });

  it("do not take the reply of a call that is left as written", () => {
    expect(run('<% tp.nope() %><% tp.system.prompt("Q") %>', {}, ["reply"]).text).toBe("<% tp.nope() %>reply");
  });

  it("put a reply in as text: it is not read for tags", () => {
    expect(run('<% tp.system.prompt("Q") %>', {}, ["<% tp.file.title %> {{title}}"]).text).toBe("<% tp.file.title %> {{title}}");
  });
});

describe("settings", () => {
  it("take Hivemind's formats over the vault's, and the vault's core Templates formats over none", () => {
    expect(resolveTemplating({ dateFormat: "DD.MM.YYYY" }, { templates: { dateFormat: "YYYY/MM/DD", timeFormat: "HH:mm:ss" } })).toMatchObject({ dateFormat: "DD.MM.YYYY", timeFormat: "HH:mm:ss" });
    expect(resolveTemplating(undefined, {})).toEqual({ dateFormat: null, timeFormat: null, folders: [] });
    expect(resolveTemplating({ dateFormat: "  ", timeFormat: 5 }, { templates: { dateFormat: "YYYY" } })).toMatchObject({ dateFormat: "YYYY", timeFormat: null });
  });

  it("read folder templates from Hivemind first, then the Templater plugin's, unless it has them off", () => {
    const plugin = { enable_folder_templates: true, folder_templates: [{ folder: "projects", template: "Templates/Theirs.md" }, { folder: "/Notes/", template: "Templates/Notes.md" }, { folder: "Bad" }, "x"] };
    const got = resolveTemplating({ folders: [{ folder: "Projects", template: "Templates\\Mine" }, { folder: "Skip" }] }, { templater: plugin });
    expect(got.folders).toEqual([{ folder: "Projects", template: "Templates/Mine" }, { folder: "Notes", template: "Templates/Notes.md" }]);
    expect(resolveTemplating(undefined, { templater: { ...plugin, enable_folder_templates: false } }).folders).toEqual([]);
    expect(resolveTemplating(undefined, { templater: { folder_templates: [{ folder: "/", template: "T.md" }] } }).folders).toEqual([{ folder: "", template: "T.md" }]);
    expect(resolveTemplating(undefined, { templater: "damaged" }).folders).toEqual([]);
  });

  it("store only what is set", () => {
    expect(templatingPatch({ dateFormat: "YYYY", other: 1 }, { dateFormat: " ", folders: [{ folder: "/A/", template: "T" }, { folder: "B", template: "" }] })).toEqual({ other: 1, folders: [{ folder: "A", template: "T" }] });
    expect(templatingPatch({ folders: [{ folder: "A", template: "T" }] }, { folders: [] })).toEqual({});
    expect(templatingPatch({}, { timeFormat: "HH" })).toEqual({ timeFormat: "HH" });
  });

  it("pick the deepest folder that holds the page, a blank folder being the whole notebook", () => {
    const folders = [{ folder: "", template: "All" }, { folder: "Projects", template: "P" }, { folder: "Projects/Alpha", template: "A" }];
    expect(folderTemplateFor(folders, "Projects/Alpha/Deep")).toBe("A");
    expect(folderTemplateFor(folders, "projects")).toBe("P");
    expect(folderTemplateFor(folders, "Projects2")).toBe("All");
    expect(folderTemplateFor(folders, "")).toBe("All");
    expect(folderTemplateFor(folders.slice(1), "Elsewhere")).toBeNull();
    expect(folderTemplateFor([], "x")).toBeNull();
  });
});

describe("front matter of a template going into a page", () => {
  const FM = "---\nstatus: open\ntags: [a, b]\n---\n";

  it("splits a page into its properties and its body", () => {
    expect(splitFront(`${FM}body`)).toMatchObject({ head: FM, body: "body", data: { status: "open", tags: ["a", "b"] } });
    expect(splitFront("body")).toEqual({ head: "", body: "body", data: null });
    expect(splitFront("---\n---\nx").data).toEqual({});
    expect(splitFront("---\na: [\n---\nx").error).toBeTruthy();
  });

  it("keeps the page's value for a key both have, adds keys the page lacks and joins lists", () => {
    const page = "---\nstatus: done\ntags:\n  - a\n  - c\n---\nBody\n";
    const merged = mergeProperties(page, { status: "open", tags: ["b", "a"], owner: "Ann", due: 5, nested: { x: 1 } });
    const data = splitFront(merged).data!;
    expect(data).toEqual({ status: "done", tags: ["a", "c", "b"], owner: "Ann", due: 5, nested: { x: 1 } });
    expect(merged.endsWith("---\nBody\n")).toBe(true);
    expect(merged.startsWith("---\nstatus: done\ntags:\n  - a\n  - c\n  - b\n")).toBe(true);
    expect(mergeProperties(page, { status: "open", tags: ["a"] })).toBe(page);
  });

  it("makes a block for a page that has none", () => {
    expect(mergeProperties("Body", { status: "open", tags: ["a"] })).toBe("---\nstatus: open\ntags: [a]\n---\nBody");
    expect(splitFront(mergeProperties("", { empty: null })).data).toEqual({ empty: "" });
  });

  it("inserts the body at the selection, replacing it, and the caret goes at the template's cursor", () => {
    const page = "one two three";
    const plan = planInsertion(page, { from: 4, to: 7 }, { text: "[X]", cursor: 1 });
    expect(plan.changes).toEqual([{ from: 4, to: 7, insert: "[X]" }]);
    expect(plan.anchor).toBe(5);
    expect(planInsertion(page, { from: 13, to: 13 }, { text: "tail", cursor: null })).toEqual({ changes: [{ from: 13, to: 13, insert: "tail" }], anchor: 17, warn: undefined });
  });

  it("merges the template's properties and puts its body at the cursor, with the caret after both changes", () => {
    const page = `---\nstatus: done\n---\nIntro\n`;
    const expanded = { text: `${FM}\n## Notes\n`, cursor: FM.length + 10 };
    const plan = planInsertion(page, { from: page.length, to: page.length }, expanded);
    let out = page;
    for (const c of [...plan.changes].sort((a, b) => b.from - a.from)) out = out.slice(0, c.from) + c.insert + out.slice(c.to);
    expect(out).toBe("---\nstatus: done\ntags: [a, b]\n---\nIntro\n\n## Notes\n");
    expect(plan.anchor).toBe(out.length);
    expect(plan.changes).toHaveLength(2);
  });

  it("makes one change for an empty page, with the block and the body together", () => {
    const plan = planInsertion("", { from: 0, to: 0 }, { text: `${FM}Body`, cursor: null });
    expect(plan.changes).toEqual([{ from: 0, to: 0, insert: `${FM}Body` }]);
    expect(plan.anchor).toBe(FM.length + 4);
  });

  it("inserts after the page's properties when the cursor is inside them", () => {
    const page = "---\na: 1\n---\nText";
    const plan = planInsertion(page, { from: 6, to: 6 }, { text: "X", cursor: null });
    expect(plan.changes).toEqual([{ from: 13, to: 13, insert: "X" }]);
  });

  it("does not put a cursor that sits in the template's properties into the page", () => {
    const plan = planInsertion("Hi", { from: 2, to: 2 }, { text: "---\nk: v\n---\nBody", cursor: 2 });
    expect(plan.anchor).toBe(plan.changes.reduce((n, c) => n + c.insert.length, 2));
  });

  it("goes in as text when the template's properties cannot be read, and skips the merge when the page's cannot", () => {
    const bad = planInsertion("Hi", { from: 2, to: 2 }, { text: "---\na: [\n---\nBody", cursor: null });
    expect(bad.changes).toEqual([{ from: 2, to: 2, insert: "---\na: [\n---\nBody" }]);
    expect(bad.warn).toMatch(/could not be read/);
    const page = "---\nb: [\n---\nHi";
    const skipped = planInsertion(page, { from: page.length, to: page.length }, { text: "---\nk: v\n---\nBody", cursor: null });
    expect(skipped.changes).toEqual([{ from: page.length, to: page.length, insert: "Body" }]);
    expect(skipped.warn).toMatch(/not added/);
  });
});

describe("review fixes", () => {
  it("starts the body on a new line in a page that is only its front matter (R1)", () => {
    const page = "---\na: 1\n---";
    const plain = planInsertion(page, { from: page.length, to: page.length }, { text: "Body", cursor: null });
    expect(plain.changes).toEqual([{ from: 12, to: 12, insert: "\nBody" }]);
    expect(plain.anchor).toBe(17);
    const caret = planInsertion(page, { from: 0, to: 0 }, { text: "Body{{x}}", cursor: 2 });
    expect(caret.changes[0].insert.startsWith("\nBo")).toBe(true);
    expect(caret.anchor).toBe(12 + 1 + 2);
    const merged = planInsertion(page, { from: page.length, to: page.length }, { text: "---\nb: 2\n---\nBody", cursor: null });
    expect(merged.changes).toEqual([{ from: 0, to: 12, insert: "---\na: 1\nb: 2\n---\nBody" }]);
    expect(merged.anchor).toBe("---\na: 1\nb: 2\n---\nBody".length);
    // A page whose front matter ends in a line break needs none.
    expect(planInsertion("---\na: 1\n---\n", { from: 13, to: 13 }, { text: "Body", cursor: null }).changes).toEqual([{ from: 13, to: 13, insert: "Body" }]);
  });

  it("keeps the time of day when a date is moved (R8)", () => {
    const at = { date: new Date(2026, 10, 22, 9, 7) };
    expect(run('<% tp.date.now("HH:mm", 0) %>', at).text).toBe("09:07");
    expect(run('<% tp.date.now("YYYY-MM-DD HH:mm", 7) %>', at).text).toBe("2026-11-29 09:07");
    expect(run('<% tp.date.now("YYYY-MM-DD HH:mm", "P1M") %>', at).text).toBe("2026-12-22 09:07");
    expect(run('<% tp.date.tomorrow("HH:mm") %> <% tp.date.yesterday("HH:mm") %> <% tp.date.weekday("HH:mm", 2) %>', at).text).toBe("09:07 09:07 09:07");
    expect(run('{{tomorrow:HH:mm}}', at).text).toBe("09:07");
  });

  it("moves a saved caret back when a later trim takes the white space before it (R9)", () => {
    const out = run("ab  {{cursor}}  <%_ tp.file.title %>");
    expect(out.text).toBe("abPlan");
    expect(out.cursor).toBe(2);
    const dash = run("ab\n<% tp.file.cursor() %>\n<%- tp.file.title %>");
    expect(dash.text).toBe("ab\nPlan");
    expect(dash.cursor).toBe(3);
    expect(dash.cursor!).toBeLessThanOrEqual(dash.text.length);
  });

  it("labels templates by their name, and by their path under the templates folder when names repeat (R14)", () => {
    const labels = templateLabels(["Templates/Meeting.md", "Templates/Work/Meeting.md", "Templates/Daily.md", "Templates/Other/daily.md"], "Templates");
    expect(labels.get("Templates/Meeting.md")).toBe("Meeting");
    expect(labels.get("Templates/Work/Meeting.md")).toBe("Work/Meeting");
    expect(labels.get("Templates/Daily.md")).toBe("Daily");
    expect(labels.get("Templates/Other/daily.md")).toBe("Other/daily");
    expect(templateLabels(["T/A/x.md", "T/B/x.md"], "").get("T/B/x.md")).toBe("T/B/x");
    expect([...templateLabels(["Templates/A.md", "Templates/B.md"], "Templates").values()]).toEqual(["A", "B"]);
  });
});
