// A `.base` file drawn as a table or cards over a notebook's pages (DOCOS-1H Stage E). The controls change the file's text
// through `onChange`, the tab's normal edit path, so drafts and Save work as for any text file. The controls have no undo of
// their own: History and Source are the way back. An edit the controls refuse (a shape they do not keep, or one that would
// not read back as meant) leaves the text as it was and says why, with Open Source.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { classify } from "../../lib/errors";
import { notebooksQuery } from "../../lib/notebooks";
import { INDEX_KEY } from "../../lib/noteindex";
import { PSEUDO_KEYS, addFilterRow, addView, cellText, columnKey, compileView, filterRows, groupRows, idOf, parseBase, removeFilterRow, removeFormula, renameView, runBase, setFormula, setOrder, setSort, setSummaries, summaryRow, type Base, type Cmp, type SortBy } from "./bases";
import { makeFormulas } from "./basesExpr";
import { Cards, PageList, Table, useWriteProp, type Shape } from "./QueryView";
import type { QueryRow } from "./queries";

const OPS: Cmp[] = ["==", "!=", ">", "<", ">=", "<="];

const sortText = (sort: SortBy[]) => sort.map((s) => `${s.property} ${s.dir}`).join(", ");
function parseSort(raw: string): SortBy[] {
  return raw.split(",").map((part) => part.trim().split(/\s+/).filter(Boolean)).filter((t) => t.length).map((t) => {
    const last = t[t.length - 1].toLowerCase();
    const named = t.length > 1 && (last === "asc" || last === "desc");
    return { property: idOf((named ? t.slice(0, -1) : t).join(" ")), dir: named ? (last as "asc" | "desc") : "asc" };
  });
}

// Fields with a value typed but not applied, by the key of the document they edit: Save applies them first (Ctrl+S does not
// blur a field), and a save is not done when one is refused.
const pending = new Map<string, Set<() => boolean>>();
/** Apply what is typed in the open Base controls of a document; false when an edit was refused. */
export function flushBase(docKey: string): boolean {
  let ok = true;
  for (const f of [...(pending.get(docKey) ?? [])]) if (!f()) ok = false;
  return ok;
}

/** A text input that applies its value when it loses focus or gets Enter. `onCommit` says whether the edit was made. */
function Field({ docKey, label, value, onCommit, wide }: { docKey: string; label: string; value: string; onCommit: (v: string) => boolean; wide?: boolean }) {
  const input = useRef<HTMLInputElement>(null);
  const done = (v: string) => (v.trim() === value.trim() ? true : onCommit(v));
  const commit = useRef(done);
  commit.current = done;
  useEffect(() => {
    const flush = () => (input.current ? commit.current(input.current.value) : true);
    const set = pending.get(docKey) ?? new Set();
    set.add(flush);
    pending.set(docKey, set);
    return () => { set.delete(flush); };
  }, [docKey]);
  return (
    <label>{label} <input ref={input} key={value} defaultValue={value} style={wide ? { minWidth: "16rem" } : undefined} onBlur={(e) => done(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") done((e.target as HTMLInputElement).value); }} /></label>
  );
}

const summariesText = (m: Record<string, string>) => Object.entries(m).map(([k, v]) => `${k}: ${v}`).join(", ");
function parseSummaries(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const at = part.lastIndexOf(":");
    if (at < 0) continue;
    const [prop, name] = [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    if (prop && name) out[idOf(prop)] = name;
  }
  return out;
}

function AddFormula({ onAdd }: { onAdd: (name: string, expression: string) => boolean }) {
  const [name, setName] = useState("");
  const [expression, setExpression] = useState("");
  return (
    <div className="row">
      <input aria-label="Formula name" placeholder="name" value={name} onChange={(e) => setName(e.target.value)} />
      <input aria-label="Formula expression" placeholder="expression, for example price * 2" value={expression} onChange={(e) => setExpression(e.target.value)} style={{ minWidth: "14rem" }} />
      <button type="button" disabled={!name.trim() || !expression.trim()} onClick={() => { if (onAdd(name, expression)) { setName(""); setExpression(""); } }}>Save formula</button>
    </div>
  );
}

function AddFilter({ onAdd }: { onAdd: (row: { prop: string; op: Cmp; value: string }) => boolean }) {
  const [prop, setProp] = useState("");
  const [op, setOp] = useState<Cmp>("==");
  const [value, setValue] = useState("");
  return (
    <div className="row">
      <input aria-label="Filter property" placeholder="property" value={prop} onChange={(e) => setProp(e.target.value)} />
      <select aria-label="Filter operator" value={op} onChange={(e) => setOp(e.target.value as Cmp)}>{OPS.map((o) => <option key={o}>{o}</option>)}</select>
      <input aria-label="Filter value" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} />
      <button type="button" disabled={!prop.trim()} onClick={() => { if (onAdd({ prop, op, value })) { setProp(""); setValue(""); } }}>Add filter</button>
    </div>
  );
}

/** `fixed` is the view an embedded base draws (OBS-2 stage I): there is no view picker and no editing, and `onOpen` opens the file. */
export function BaseBody({ docKey, text, base, notebook, readOnly, onChange, onSource, fixed, onOpen }: { docKey: string; text: string; base: Base; notebook: string; readOnly: boolean; onChange: (text: string) => void; onSource: () => void; fixed?: number; onOpen?: () => void }) {
  const [picked, setPicked] = useState(0);
  const [issue, setIssue] = useState<string | null>(null);
  // Several fields can be applied in one go (Save), so each edit builds on the text the one before made.
  const latest = useRef(text);
  latest.current = text;
  const index = fixed ?? Math.min(picked, Math.max(0, base.views.length - 1));
  const compiled = useMemo(() => (base.views.length ? compileView(base, index, notebook) : null), [base, index, notebook]);
  const write = useWriteProp();
  const folders = useQuery(notebooksQuery());
  const names = useMemo(() => {
    const map = new Map((folders.data ?? []).map((n) => [n.id, n.title]));
    return (r: QueryRow) => map.get(r.notebook) ?? r.notebook;
  }, [folders.data]);
  const result = useQuery({
    queryKey: [INDEX_KEY, "base", JSON.stringify(compiled && [compiled.spec, compiled.clientFilter, compiled.sort, compiled.limit, compiled.formulas])],
    queryFn: () => runBase(compiled!),
    enabled: !!compiled?.display,
  });
  // The formulas are read with the property types the view ran with.
  const fx = useMemo(() => makeFormulas(compiled?.formulas ?? {}, result.data?.types), [compiled?.formulas, result.data?.types]);
  /** Make an edit of the text; a refusal leaves the text as it was, says why, and offers Source. */
  const edit = (change: (text: string) => string): boolean => {
    try {
      const next = change(latest.current);
      latest.current = next;
      onChange(next);
      setIssue(null);
      return true;
    } catch (e) {
      setIssue(e instanceof Error ? e.message : classify(e).message);
      return false;
    }
  };
  const addNew = () => { if (edit((t) => addView(t, `View ${base.views.length + 1}`))) setPicked(base.views.length); };
  const problem = issue && (
    <div className="banner warn note-banner" role="alert">{issue}. Nothing was changed. <button type="button" onClick={onSource}>Open Source</button></div>
  );

  if (!compiled) {
    return <div className="base-view">{problem}<p className="muted pad">This base has no views.</p>{!readOnly && <div className="base-bar"><button type="button" onClick={addNew}>Add view</button></div>}</div>;
  }
  const view = base.views[index];
  const byKey = new Map(compiled.columns.map((c) => [columnKey(c), c]));
  const shape: Shape = {
    label: (c) => byKey.get(c)?.label ?? c,
    // A file property, a formula, or a frontmatter key the saved-query index reads as the page's own is drawn from the row.
    read: (row, c) => { const col = byKey.get(c); return col && (col.ref.k !== "note" || PSEUDO_KEYS.includes(col.ref.key)) ? cellText(row, col.id, fx) : null; },
  };
  const rows = result.data?.rows ?? [];
  const listSpec = { ...compiled.spec, columns: compiled.spec.columns.filter((c) => c !== "file.name") };
  const show = (list: QueryRow[]): ReactNode => compiled.display === "cards"
    ? <Cards spec={compiled.spec} rows={list} {...shape} />
    : compiled.display === "list"
      ? <PageList spec={listSpec} rows={list} columns={listSpec.columns} {...shape} />
      : <Table spec={compiled.spec} rows={list} names={names} write={write} {...shape} foot={summaryRow(compiled, list, fx)} />;
  return (
    <div className="base-view">
      <div className="base-bar">
        {fixed === undefined && base.views.length > 1 && (
          <select aria-label="View" value={index} onChange={(e) => setPicked(Number(e.target.value))}>
            {base.views.map((v, i) => <option key={i} value={i}>{v.name}</option>)}
          </select>
        )}
        {!readOnly && <button type="button" onClick={addNew}>Add view</button>}
        {onOpen && <button type="button" className="link" onClick={onOpen}>Open base</button>}
      </div>
      {!readOnly && (
        <details className="base-edit">
          <summary>Edit view</summary>
          <Field docKey={docKey} label="Name" value={view.name} onCommit={(v) => !v.trim() || edit((t) => renameView(t, index, v.trim()))} />
          <Field docKey={docKey} label="Columns" wide value={view.order.join(", ")} onCommit={(v) => edit((t) => setOrder(t, index, v.split(",").map(idOf).filter((s) => s !== 'note[""]')))} />
          <Field docKey={docKey} label="Sort" wide value={sortText(view.sort)} onCommit={(v) => edit((t) => setSort(t, index, parseSort(v)))} />
          <Field docKey={docKey} label="Summaries" wide value={summariesText(view.summaries)} onCommit={(v) => edit((t) => setSummaries(t, index, parseSummaries(v)))} />
          <div>
            {Object.entries(base.formulas).map(([name, expression]) => (
              <div key={name} className="row"><code>formula.{name} = {expression}</code>
                <button type="button" aria-label={`Remove formula ${name}`} onClick={() => edit((t) => removeFormula(t, name))}>Remove</button></div>
            ))}
            <AddFormula onAdd={(name, expression) => edit((t) => setFormula(t, name, expression))} />
          </div>
          <div>
            {filterRows(view).map((f) => (
              <div key={f.index} className="row"><code>{f.source}</code>
                <button type="button" aria-label={`Remove filter ${f.source}`} onClick={() => edit((t) => removeFilterRow(t, index, f.index))}>Remove</button></div>
            ))}
            <AddFilter onAdd={(r) => edit((t) => addFilterRow(t, index, r))} />
          </div>
        </details>
      )}
      {problem}
      {!!compiled.unsupported.length && (
        <div className="banner warn note-banner" role="note">
          Kept in the file but not supported here: {compiled.unsupported.join("; ")}.
          {compiled.wider && " The filters named above are not applied, so these results can be wider than in Obsidian."}
        </div>
      )}
      {compiled.display && (
        <>
          {result.isLoading && <p className="muted pad">Running the view…</p>}
          {result.error && <p className="error pad">{classify(result.error).message}</p>}
          {result.data?.problems.map((p) => <p key={p} className="error small pad">{p}</p>)}
          {result.data?.incomplete && <p className="muted small pad" role="note">Only the first 1,000 pages of the notebook were checked against the filters and sort, so the results may be incomplete.</p>}
          {result.data && !rows.length && <p className="muted pad">No page matches this view.</p>}
          {!!rows.length && (compiled.groupBy
            ? groupRows(rows, compiled.groupBy, fx).map((g) => (
              <section key={g.key} className="base-group" aria-label={g.name || "No value"}>
                <h3>{g.name || `No ${compiled.groupBy!.property}`} <span className="muted small">{g.rows.length}</span></h3>
                {show(g.rows)}
              </section>
            ))
            : show(rows))}
        </>
      )}
    </div>
  );
}

/** The base `text` holds, drawn; a text that is not a base shows why and offers Source. */
export function BaseView({ docKey, text, notebook, readOnly, onChange, onSource }: { docKey: string; text: string; notebook: string; readOnly: boolean; onChange: (text: string) => void; onSource: () => void }) {
  const parsed = useMemo(() => parseBase(text), [text]);
  if (!parsed.ok) {
    return (
      <div className="base-view">
        <p className="error pad">This base cannot be shown: {parsed.error}. Nothing was written.</p>
        <div className="base-bar"><button type="button" onClick={onSource}>Open Source</button></div>
      </div>
    );
  }
  return <BaseBody docKey={docKey} text={text} base={parsed.base} notebook={notebook} readOnly={readOnly} onChange={onChange} onSource={onSource} />;
}
