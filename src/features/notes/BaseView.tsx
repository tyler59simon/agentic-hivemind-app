// A `.base` file drawn as a table or cards over a notebook's pages (DOCOS-1H Stage E). The controls change the file's text
// through `onChange`, the tab's normal edit path, so save, drafts and undo work as for any text file.
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { classify } from "../../lib/errors";
import { notebooksQuery } from "../../lib/notebooks";
import { INDEX_KEY } from "../../lib/noteindex";
import { toast } from "../../ui/toast";
import { addFilterRow, addView, cellText, compileView, filterRows, groupRows, parseBase, removeFilterRow, renameView, runBase, setOrder, setSort, type Base, type Cmp, type SortBy } from "./bases";
import { Cards, Table, useWriteProp, type Shape } from "./QueryView";
import type { QueryRow } from "./queries";

const OPS: Cmp[] = ["==", "!=", ">", "<", ">=", "<="];

const sortText = (sort: SortBy[]) => sort.map((s) => `${s.property} ${s.dir}`).join(", ");
function parseSort(raw: string): SortBy[] {
  return raw.split(",").map((part) => part.trim().split(/\s+/).filter(Boolean)).filter((t) => t.length).map((t) => {
    const last = t[t.length - 1].toLowerCase();
    return t.length > 1 && (last === "asc" || last === "desc") ? { property: t.slice(0, -1).join(" "), dir: last } : { property: t.join(" "), dir: "asc" };
  });
}

/** A text input that applies its value when it loses focus or gets Enter. */
function Field({ label, value, onCommit, wide }: { label: string; value: string; onCommit: (v: string) => void; wide?: boolean }) {
  const done = (v: string) => { if (v.trim() !== value.trim()) onCommit(v); };
  return (
    <label>{label} <input key={value} defaultValue={value} style={wide ? { minWidth: "16rem" } : undefined} onBlur={(e) => done(e.target.value)}
      onKeyDown={(e) => { if (e.key === "Enter") done((e.target as HTMLInputElement).value); }} /></label>
  );
}

function AddFilter({ onAdd }: { onAdd: (row: { prop: string; op: Cmp; value: string }) => void }) {
  const [prop, setProp] = useState("");
  const [op, setOp] = useState<Cmp>("==");
  const [value, setValue] = useState("");
  return (
    <div className="row">
      <input aria-label="Filter property" placeholder="property" value={prop} onChange={(e) => setProp(e.target.value)} />
      <select aria-label="Filter operator" value={op} onChange={(e) => setOp(e.target.value as Cmp)}>{OPS.map((o) => <option key={o}>{o}</option>)}</select>
      <input aria-label="Filter value" placeholder="value" value={value} onChange={(e) => setValue(e.target.value)} />
      <button type="button" disabled={!prop.trim()} onClick={() => { onAdd({ prop, op, value }); setProp(""); setValue(""); }}>Add filter</button>
    </div>
  );
}

function BaseBody({ text, base, notebook, readOnly, onChange }: { text: string; base: Base; notebook: string; readOnly: boolean; onChange: (text: string) => void }) {
  const [picked, setPicked] = useState(0);
  const index = Math.min(picked, Math.max(0, base.views.length - 1));
  const compiled = useMemo(() => (base.views.length ? compileView(base, index, notebook) : null), [base, index, notebook]);
  const write = useWriteProp();
  const folders = useQuery(notebooksQuery());
  const names = useMemo(() => {
    const map = new Map((folders.data ?? []).map((n) => [n.id, n.title]));
    return (r: QueryRow) => map.get(r.notebook) ?? r.notebook;
  }, [folders.data]);
  const result = useQuery({
    queryKey: [INDEX_KEY, "base", JSON.stringify(compiled && [compiled.spec, compiled.clientFilter, compiled.sort, compiled.limit])],
    queryFn: () => runBase(compiled!),
    enabled: !!compiled?.display,
  });
  const edit = (change: (text: string) => string) => {
    try { onChange(change(text)); } catch (e) { toast(e instanceof Error ? e.message : classify(e).message, "error"); }
  };
  const addNew = () => { edit((t) => addView(t, `View ${base.views.length + 1}`)); setPicked(base.views.length); };

  if (!compiled) {
    return <div className="base-view"><p className="muted pad">This base has no views.</p>{!readOnly && <div className="base-bar"><button type="button" onClick={addNew}>Add view</button></div>}</div>;
  }
  const view = base.views[index];
  const byKey = new Map(compiled.columns.map((c) => [c.ref.k === "note" ? c.ref.key : c.id, c]));
  const shape: Shape = {
    label: (c) => byKey.get(c)?.label ?? c,
    read: (row, c) => { const col = byKey.get(c); return col && col.ref.k !== "note" ? cellText(row, col.id) : null; },
  };
  const rows = result.data?.rows ?? [];
  const show = (list: QueryRow[]): ReactNode => compiled.display === "cards"
    ? <Cards spec={compiled.spec} rows={list} {...shape} />
    : <Table spec={compiled.spec} rows={list} names={names} write={write} {...shape} />;
  return (
    <div className="base-view">
      <div className="base-bar">
        {base.views.length > 1 && (
          <select aria-label="View" value={index} onChange={(e) => setPicked(Number(e.target.value))}>
            {base.views.map((v, i) => <option key={i} value={i}>{v.name}</option>)}
          </select>
        )}
        {!readOnly && <button type="button" onClick={addNew}>Add view</button>}
      </div>
      {!readOnly && (
        <details className="base-edit">
          <summary>Edit view</summary>
          <Field label="Name" value={view.name} onCommit={(v) => v.trim() && edit((t) => renameView(t, index, v.trim()))} />
          <Field label="Columns" wide value={view.order.join(", ")} onCommit={(v) => edit((t) => setOrder(t, index, v.split(",").map((s) => s.trim()).filter(Boolean)))} />
          <Field label="Sort" wide value={sortText(view.sort)} onCommit={(v) => edit((t) => setSort(t, index, parseSort(v)))} />
          <div>
            {filterRows(view).map((f) => (
              <div key={f.index} className="row"><code>{f.source}</code>
                <button type="button" aria-label={`Remove filter ${f.source}`} onClick={() => edit((t) => removeFilterRow(t, index, f.index))}>Remove</button></div>
            ))}
            <AddFilter onAdd={(r) => edit((t) => addFilterRow(t, index, r))} />
          </div>
        </details>
      )}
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
          {result.data && !rows.length && <p className="muted pad">No page matches this view.</p>}
          {result.data && rows.length >= 1000 && compiled.clientFilter && <p className="muted small pad">Only the first 1,000 pages of the notebook were checked against the filters.</p>}
          {!!rows.length && (compiled.groupBy
            ? groupRows(rows, compiled.groupBy).map((g) => (
              <section key={g.name} className="base-group" aria-label={g.name || "No value"}>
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
export function BaseView({ text, notebook, readOnly, onChange, onSource }: { text: string; notebook: string; readOnly: boolean; onChange: (text: string) => void; onSource: () => void }) {
  const parsed = useMemo(() => parseBase(text), [text]);
  if (!parsed.ok) {
    return (
      <div className="base-view">
        <p className="error pad">This base cannot be shown: {parsed.error}. Nothing was written.</p>
        <div className="base-bar"><button type="button" onClick={onSource}>Open Source</button></div>
      </div>
    );
  }
  return <BaseBody text={text} base={parsed.base} notebook={notebook} readOnly={readOnly} onChange={onChange} />;
}
