// The properties panel above a page (NS-7B): the frontmatter as typed fields. An edit changes the page's text through its
// document session (the open editor follows it, in Live and Source alike), and only the value of that key: `frontmatter.ts`
// copies every other byte of the block as it was. The page is then saved the way any edit is.
// Each key has a type for the whole notebook (OBS-2 Stage G, `propertyTypes.ts`): it picks the editor, the "Property type" menu
// changes it, and a value that does not fit it is flagged and left as written.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Plus, TriangleAlert, X } from "lucide-react";
import { useMemo, useState } from "react";
import { edit, useDocuments } from "../../documents/store";
import { classify } from "../../lib/errors";
import { INDEX_KEY } from "../../lib/noteindex";
import { toast } from "../../ui/toast";
import { readProps, removeProp, setProp, type PropRow, type PropValue } from "./frontmatter";
import { FIXED, PICKABLE, TYPE_LABEL, guessType, mismatch, setPropertyType, typeOf, typesQuery, type PropType, type TypeMap } from "./propertyTypes";
import { isoDate } from "./tasks";

const pad = (n: number) => String(n).padStart(2, "0");

/** The value a new property of a type starts with. */
function startOf(type: PropType): PropValue {
  const now = new Date();
  switch (type) {
    case "number": return 0;
    case "checkbox": return false;
    case "multitext": case "tags": case "aliases": return [];
    case "date": return isoDate(now);
    case "datetime": return `${isoDate(now)}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
    default: return "";
  }
}

/** The value a field's text stands for under `type`. A list is its comma separated items; text that is not a number, or not
 *  true or false, stays text, so a value is never lost to the type. */
function valueOfField(type: PropType, raw: string): PropValue {
  if (type === "multitext" || type === "tags" || type === "aliases") return raw.split(",").map((s) => (type === "tags" ? s.trim().replace(/^#/, "") : s.trim())).filter(Boolean);
  if (type === "number") return raw.trim() === "" || Number.isNaN(Number(raw)) ? raw : Number(raw);
  if (type === "checkbox") return raw === "true" ? true : raw === "false" ? false : raw;
  return raw;
}

const shownOf = (value: PropValue) => (Array.isArray(value) ? value.join(", ") : String(value));

/** A list as chips: each item has a remove button, and the box at the end adds one (Enter or a comma). */
function Chips({ name, items, disabled, tags, onSet }: { name: string; items: string[]; disabled: boolean; tags: boolean; onSet: (value: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const one = tags ? draft.trim().replace(/^#/, "") : draft.trim();
    setDraft("");
    if (one && !items.includes(one)) onSet([...items, one]);
  };
  return (
    <div className="props-chips" role="group" aria-label={`Property ${name}`}>
      {items.map((item) => (
        <span key={item} className="chip">
          {tags ? "#" : ""}{item}
          {!disabled && <button type="button" className="ghost icon" aria-label={`Remove ${item} from ${name}`} onClick={() => onSet(items.filter((i) => i !== item))}><X size="0.8em" aria-hidden /></button>}
        </span>
      ))}
      {!disabled && (
        <input
          aria-label={`Add to ${name}`} placeholder={items.length ? "" : "Add"} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={add}
          onKeyDown={(e) => { if (e.key === "Enter" || e.key === ",") { e.preventDefault(); add(); } }}
        />
      )}
    </div>
  );
}

function Field({ row, type, disabled, onSet, onOpen }: { row: PropRow; type: PropType; disabled: boolean; onSet: (value: PropValue) => void; onOpen?: (target: string) => void }) {
  const shown = shownOf(row.value);
  const label = `Property ${row.key}`;
  if (!row.editable) return <code className="props-source" title="Hivemind leaves this value as it is">{row.source}</code>;
  // A value that does not fit the type is shown as written, in a plain box, so it is neither hidden nor rewritten.
  const fits = mismatch(type, row.value) === null;
  // A date and time box holds `YYYY-MM-DDTHH:mm`; a page may have a space or seconds.
  const initial = fits && type === "datetime" ? shown.replace(/^(\S+) /, "$1T").slice(0, 16) : shown;
  // Leaving the box writes only what was edited. Enter writes the text as the type reads it even when the text is unchanged, so
  // a value stored as `"2026"` under Number is repaired by entering 2026 again.
  const commit = (raw: string, enter = false) => {
    if (raw === initial && !enter) return;
    const next = valueOfField(type, raw);
    if (JSON.stringify(next) !== JSON.stringify(row.value)) onSet(next);
  };
  const plain = (kind: string, className?: string, placeholder?: string) => (
    <input
      // A new key gives the field a fresh value when the page text changes under it.
      // The editor type is in the key: an uncontrolled box kept across a change of type would hold the old type's text.
      key={`${kind}:${shown}`} aria-label={label} className={className} defaultValue={initial} disabled={disabled} type={kind} placeholder={placeholder}
      onBlur={(e) => commit(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { commit(e.currentTarget.value, true); e.currentTarget.blur(); } }}
    />
  );
  if (!fits) return plain("text", undefined, type === "multitext" || type === "tags" || type === "aliases" ? "a, b, c" : undefined);
  switch (type) {
    case "checkbox": return <input type="checkbox" aria-label={label} checked={row.value === true} disabled={disabled} onChange={(e) => onSet(e.target.checked)} />;
    case "multitext": case "tags": case "aliases":
      return <Chips key={shown} name={row.key} items={Array.isArray(row.value) ? row.value : []} disabled={disabled} tags={type === "tags"} onSet={onSet} />;
    case "number": return plain("number");
    case "date": return plain("date");
    case "datetime": return plain("datetime-local");
    default: {
      const link = row.kind === "link" ? String(row.value).slice(2, -2).split(/[|#]/)[0] : null;
      return (
        <>
          {plain("text", row.kind === "link" ? "props-link" : undefined)}
          {link && onOpen && <button type="button" className="link" onClick={() => onOpen(link)} title={`Open ${link}`}>Open</button>}
        </>
      );
    }
  }
}

/** `docKey`: the document session of the page. `readOnly`: the page cannot take edits now. `onOpenLink` follows a `[[link]]`. */
export function PropertiesPanel({ docKey, readOnly, onOpenLink }: { docKey: string; readOnly: boolean; onOpenLink?: (target: string) => void }) {
  const text = useDocuments((s) => s.docs[docKey]?.text ?? "");
  const notebook = useDocuments((s) => s.refs[docKey]?.notebook ?? "");
  const client = useQueryClient();
  const typed = useQuery({ ...typesQuery(notebook), enabled: notebook !== "" });
  const types: TypeMap = typed.data ?? FIXED;
  // Until the map has arrived a key's type is not known: adding a property or changing a type then could use the wrong one.
  const loaded = notebook === "" || typed.isSuccess;
  const read = useMemo(() => readProps(text), [text]);
  const rows = read.state === "ok" ? read.props : [];
  const [adding, setAdding] = useState<{ name: string; kind: PropType } | null>(null);
  const [open, setOpen] = useState(rows.length > 0);
  const change = (make: (current: string) => string) => {
    try {
      const current = useDocuments.getState().docs[docKey]?.text ?? "";
      const next = make(current);
      if (next !== current) edit(docKey, next, true);
    } catch (e) {
      toast(classify(e).message, "error");
    }
  };
  /** Sets the key's type for the notebook (the sidecar), then lets the queries and lists that read the map run again. */
  const setType = async (key: string, type: PropType) => {
    try {
      await setPropertyType(notebook, key, type);
      toast(`${key} is now ${TYPE_LABEL[type]} for every page in this notebook.`);
    } catch (e) {
      toast(classify(e).message, "error");
    } finally {
      for (const queryKey of [["property-types", notebook], [INDEX_KEY]]) client.invalidateQueries({ queryKey });
    }
  };
  const forced = adding ? typeOf(types, adding.name.trim()) : undefined;
  const add = () => {
    const name = adding?.name.trim() ?? "";
    if (!adding || !name || !loaded) return;
    if (rows.some((r) => r.key === name)) { toast(`This page already has a property named ${name}.`, "warn"); return; }
    // A name the notebook has a type for keeps it; a new name gets the chosen one, as in Obsidian.
    const type = forced ?? adding.kind;
    change((current) => setProp(current, name, startOf(type)));
    if (!forced && notebook) void setType(name, type);
    setAdding(null);
  };

  return (
    <section className="props-panel" aria-label="Properties">
      <button type="button" className="props-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronRight size="1em" aria-hidden className={open ? "turned" : ""} />Properties <span className="muted small">{rows.length || ""}</span>
      </button>
      {open && (
        <div className="props-body">
          {read.state === "bad" && <p className="muted small">{read.reason}, so Hivemind leaves them alone. Fix them in Source mode.</p>}
          {read.state === "ok" && (
            <dl>
              {rows.map((row) => {
                const type = typeOf(types, row.key) ?? guessType(row.kind);
                const fixed = Object.prototype.hasOwnProperty.call(FIXED, row.key);
                const wrong = row.editable ? mismatch(type, row.value) : null;
                return (
                  <div key={row.key} className="props-row">
                    <dt title={TYPE_LABEL[type]}>{row.key}</dt>
                    <dd>
                      <Field row={row} type={type} disabled={readOnly} onOpen={onOpenLink} onSet={(value) => change((current) => setProp(current, row.key, value))} />
                      {wrong && <TriangleAlert size="1em" aria-hidden className="props-warn-icon" />}
                      <select
                        className="props-type" aria-label={`Property type of ${row.key}`} title="Type of this property in every page of the notebook"
                        value={fixed || typeOf(types, row.key) ? type : ""} disabled={fixed || !notebook || !loaded} onChange={(e) => void setType(row.key, e.target.value as PropType)}
                      >
                        {!fixed && typeOf(types, row.key) === undefined && <option value="" disabled>{TYPE_LABEL[type]} (guessed)</option>}
                        {(fixed ? [{ id: type, label: TYPE_LABEL[type] }] : PICKABLE).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                      </select>
                      {!readOnly && <button type="button" className="ghost icon" aria-label={`Remove property ${row.key}`} title="Remove" onClick={() => change((current) => removeProp(current, row.key))}><X size="1em" aria-hidden /></button>}
                    </dd>
                    {wrong && <p className="props-warn small" role="note">{wrong} The page keeps it as written.</p>}
                  </div>
                );
              })}
            </dl>
          )}
          {read.state !== "bad" && !readOnly && (adding
            ? (
              <form className="props-add" onSubmit={(e) => { e.preventDefault(); add(); }}>
                <input autoFocus aria-label="Property name" placeholder="Name" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
                <select aria-label="Property type" value={forced ?? adding.kind} disabled={forced !== undefined || !loaded} onChange={(e) => setAdding({ ...adding, kind: e.target.value as PropType })}>
                  {(forced ? [{ id: forced, label: TYPE_LABEL[forced] }] : PICKABLE).map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
                </select>
                <button type="submit" className="primary" disabled={!adding.name.trim() || !loaded}>Add</button>
                <button type="button" onClick={() => setAdding(null)}>Cancel</button>
              </form>
            )
            : <button type="button" className="ghost" onClick={() => setAdding({ name: "", kind: "text" })}><Plus size="1em" aria-hidden />Add property</button>)}
        </div>
      )}
    </section>
  );
}
