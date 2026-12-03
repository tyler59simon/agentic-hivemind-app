// The dialogs of templates (OBS-2 Stage F): the picker for "Insert template" and the questions a template asks. They are mounted once
// in the app, because the command palette and the editor's keys can open them from any page.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { classify } from "../../lib/errors";
import { Modal } from "../../ui/Modal";
import { toast } from "../../ui/toast";
import { shownEditorOf } from "../power/registry";
import { useWorkspace } from "../../workspace/store";
import { listTemplates } from "./dailyActions";
import { dailyQuery } from "./dailyPages";
import { templateLabels } from "./templates";
import { useInsertIntent } from "./insertTemplate";
import { insertTemplate } from "./templateActions";
import { useTemplatePrompts, type PendingPrompt } from "./templatePrompts";

/** One question: a line of text (or several), or a pick from a list. Escape and Cancel cancel the whole insertion. */
function Question({ item }: { item: PendingPrompt }) {
  const { spec, answer } = item;
  const [text, setText] = useState(spec.kind === "prompt" ? spec.initial : "");
  const [pick, setPick] = useState(0);
  const title = spec.kind === "prompt" ? spec.question : spec.placeholder || "Choose one";
  const submit = () => answer(spec.kind === "prompt" ? text : spec.values[pick]);
  return (
    <Modal title={title} onClose={() => answer(null)}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        {spec.kind === "prompt" && !spec.multiline && (
          <label className="field"><span>{spec.question}</span><input autoFocus value={text} onChange={(e) => setText(e.target.value)} onFocus={(e) => e.currentTarget.select()} /></label>
        )}
        {spec.kind === "prompt" && spec.multiline && (
          <label className="field"><span>{spec.question}</span>
            <textarea autoFocus rows={6} value={text} onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } }} />
          </label>
        )}
        {spec.kind === "suggest" && (
          <fieldset className="field" style={{ maxHeight: "40vh", overflow: "auto" }}>
            <legend>{title}</legend>
            {spec.labels.map((label, i) => (
              <label key={i} className="check"><input type="radio" name="template-pick" autoFocus={i === 0} checked={pick === i} onChange={() => setPick(i)} /><span>{label}</span></label>
            ))}
          </fieldset>
        )}
        <div className="actions">
          <button type="button" onClick={() => answer(null)}>Cancel</button>
          <button className="primary">OK</button>
        </div>
      </form>
    </Modal>
  );
}

/** The questions of a running template, one at a time, in the order asked. */
export function TemplatePrompts() {
  const first = useTemplatePrompts((s) => s.queue[0]);
  return first ? <Question key={first.id} item={first} /> : null;
}

/** Pick a template for the page of a tab and put it in at the cursor. */
export function InsertTemplate() {
  const tabId = useInsertIntent((s) => s.tabId);
  const close = useInsertIntent((s) => s.close);
  const client = useQueryClient();
  const file = useWorkspace((s) => (tabId ? s.panes.flatMap((p) => p.tabs).find((t) => t.id === tabId)?.file : undefined));
  const notebook = file?.notebook ?? "";
  const templates = useQuery({ queryKey: ["templates", notebook], queryFn: () => listTemplates(client, notebook), enabled: !!file, staleTime: 0 });
  const folder = useQuery({ ...dailyQuery(notebook), enabled: !!file }).data?.settings.templates ?? "";
  const [template, setTemplate] = useState("");
  if (!tabId || !file) return null;
  const list = templates.data ?? [];
  const labels = templateLabels(list, folder);
  const chosen = list.includes(template) ? template : list[0] ?? "";
  const insert = async () => {
    const view = shownEditorOf(tabId);
    if (!view) { toast("Open the page for editing to insert a template.", "warn"); close(); return; }
    try {
      // The dialog goes first: the template's own questions open after it, and the page takes the focus back when they are done.
      close();
      await insertTemplate(view, file, chosen);
    } catch (e) {
      toast(classify(e).message, "error");
    }
  };
  return (
    <Modal title="Insert template" onClose={close}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); if (chosen) void insert(); }}>
        {templates.isLoading && <p className="muted">Looking for templates…</p>}
        {templates.error && <p className="error">{classify(templates.error).message}</p>}
        {templates.data && !list.length && <p className="muted">This notebook has no templates yet. A template is a page in its templates folder (set in Notebook settings).</p>}
        {list.length > 0 && (
          <label className="field"><span>Template</span>
            <select autoFocus value={chosen} onChange={(e) => setTemplate(e.target.value)}>{list.map((t) => <option key={t} value={t}>{labels.get(t)}</option>)}</select>
          </label>
        )}
        <div className="actions">
          <button type="button" onClick={close}>Cancel</button>
          <button className="primary" disabled={!chosen}>Insert</button>
        </div>
      </form>
    </Modal>
  );
}
