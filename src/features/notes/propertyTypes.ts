// Property types (OBS-2 Stage G): one type for each property name in a notebook, as Obsidian Properties has it. The map is
// read from two places and merged: the notebook's sidecar (`propertyTypes` in `.hivemind/notebook.json`, written by Hivemind)
// over a vault's `.obsidian/types.json` (`{"types": {"year": "number"}}`, read only: Hivemind never writes into `.obsidian`).
// `tags`, `aliases` and `cssclasses` have fixed types. A name with no type is guessed from its value, as before.
import { invoke } from "@tauri-apps/api/core";
import { listNotebooks, notebookMeta, obsidianSetting } from "../../lib/notebooks";
import { fromText, type PropKind, type PropValue } from "./frontmatter";

export type PropType = "text" | "multitext" | "number" | "checkbox" | "date" | "datetime" | "tags" | "aliases";
export type TypeMap = Record<string, PropType>;

export const TYPE_LABEL: Record<PropType, string> = {
  text: "Text", multitext: "List", number: "Number", checkbox: "Checkbox", date: "Date", datetime: "Date and time", tags: "Tags", aliases: "Aliases",
};
/** The types a person can pick, in the order the menu shows them. `tags` and `aliases` are fixed and not in it. */
export const PICKABLE: { id: PropType; label: string }[] = (["text", "multitext", "number", "checkbox", "date", "datetime"] as const).map((id) => ({ id, label: TYPE_LABEL[id] }));

/** Names whose type is Obsidian's own and cannot be changed. */
export const FIXED: TypeMap = { tags: "tags", aliases: "aliases", cssclasses: "multitext" };

const KNOWN = new Set<string>(["text", "multitext", "number", "checkbox", "date", "datetime", "tags", "aliases"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The valid `name: type` pairs of an object; a type this app does not know (or a non-string) is dropped. */
function pairs(raw: unknown): TypeMap {
  const out: TypeMap = {};
  if (!isObject(raw)) return out;
  for (const [key, type] of Object.entries(raw)) if (typeof type === "string" && KNOWN.has(type)) out[key] = type as PropType;
  return out;
}

/** The map the sidecar's `propertyTypes` and a vault's `types.json` give: the sidecar wins, a fixed name keeps its fixed type.
 *  Names are matched as written. */
export function resolveTypes(sidecar: unknown, vault: unknown): TypeMap {
  return { ...pairs(isObject(vault) ? vault.types : undefined), ...pairs(sidecar), ...FIXED };
}

/** The type a value suggests when its name has none: what the panel showed before types existed. */
export function guessType(kind: PropKind): PropType {
  return kind === "list" ? "multitext" : kind === "link" ? "text" : kind;
}

export const typeOf = (types: TypeMap | undefined, key: string): PropType | undefined => (types && Object.prototype.hasOwnProperty.call(types, key) ? types[key] : undefined);

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const NUMBER = /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/;

/** The UTC milliseconds of `YYYY-MM-DD`, or of `YYYY-MM-DDTHH:mm[:ss]` (a zone or fraction is ignored), or null when the text is
 *  not a real day and time. Mirrors `date_value` in `notes_index/structured.rs`. */
export function dateValue(text: string, withTime = true): number | null {
  const t = text.trim();
  const m = DATE.exec(t) ?? (withTime ? DATETIME.exec(t) : null);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [h, mi, s] = [Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0)];
  if (h > 23 || mi > 59 || s > 59) return null;
  const ms = Date.UTC(2000, 0, 1);
  const day = new Date(ms);
  day.setUTCFullYear(y, mo - 1, d);
  if (day.getUTCFullYear() !== y || day.getUTCMonth() !== mo - 1 || day.getUTCDate() !== d) return null;
  return day.getTime() + ((h * 60 + mi) * 60 + s) * 1000;
}

/** The number a value stands for under a property type, or null when it compares as text: a text kind never (so `001` is not
 *  `1`), a checkbox as 0 or 1, a date as milliseconds, anything else (a number, or no type) as a number when it is one. Mirrors
 *  `typed_number` in `notes_index/structured.rs`. */
export function typedNumber(type: PropType | undefined, text: string): number | null {
  switch (type) {
    case "text": case "multitext": case "tags": case "aliases": return null;
    case "checkbox": { const t = text.trim().toLowerCase(); return t === "true" ? 1 : t === "false" ? 0 : null; }
    case "date": case "datetime": return dateValue(text);
    default: return NUMBER.test(text) ? Number(text) : null;
  }
}

/** How two values compare under a type: by number when both are numbers (dates, checkbox values) under it, else by lower case
 *  text. Numbers come before text. */
export function compareTyped(a: string, b: string, type?: PropType): number {
  const [x, y] = [typedNumber(type, a), typedNumber(type, b)];
  if (x !== null && y !== null) return x - y;
  if (x !== null) return -1;
  if (y !== null) return 1;
  const [p, q] = [a.toLowerCase(), b.toLowerCase()];
  return p < q ? -1 : p > q ? 1 : 0;
}

/** Why `value` does not fit `type`, or null when it does (an empty value fits every type). The panel shows this; it never
 *  rewrites the page. */
export function mismatch(type: PropType, value: PropValue): string | null {
  const empty = value === "" || (Array.isArray(value) && value.length === 0);
  if (empty) return null;
  const list = Array.isArray(value);
  const text = list ? "" : String(value);
  switch (type) {
    case "text": return list ? "This value is a list, but the type is Text." : null;
    case "multitext": case "tags": case "aliases": return list ? null : `This value is not a list, but the type is ${TYPE_LABEL[type]}.`;
    case "number": return typeof value === "number" ? null : "This value is not a number, but the type is Number.";
    case "checkbox": return typeof value === "boolean" ? null : "This value is not true or false, but the type is Checkbox.";
    case "date": return !list && typeof value === "string" && dateValue(text, false) !== null ? null : "This value is not a date (YYYY-MM-DD), but the type is Date.";
    case "datetime": return !list && typeof value === "string" && DATETIME.test(text) && dateValue(text) !== null ? null : "This value is not a date and time (YYYY-MM-DDTHH:mm), but the type is Date and time.";
  }
}

// ---- loading and saving ----------------------------------------------------------------------------------------------

/** A notebook's map: its sidecar over its vault's `types.json`. A missing or damaged file adds nothing. */
export async function loadTypes(notebook: string): Promise<TypeMap> {
  const [meta, vault] = await Promise.all([notebookMeta(notebook).catch(() => null), obsidianSetting(notebook, "types.json").catch(() => null)]);
  return resolveTypes(meta?.propertyTypes, vault);
}

/** The query that holds a notebook's map; changing a type invalidates it by the `property-types` key. */
export const typesQuery = (notebook: string) => ({ queryKey: ["property-types", notebook], queryFn: () => loadTypes(notebook) });

/** The map for queries over several notebooks (every notebook when none is named): a name's type counts when the notebooks that
 *  type it agree. Never throws: a query without types compares as it did before. */
export async function typesFor(notebooks: string[]): Promise<TypeMap> {
  try {
    const ids = notebooks.length ? notebooks : (await listNotebooks()).map((n) => n.id);
    const maps = await Promise.all(ids.map((id) => loadTypes(id).catch(() => ({} as TypeMap))));
    const out: TypeMap = {};
    const clash = new Set<string>();
    for (const map of maps) {
      for (const [key, type] of Object.entries(map)) {
        if (out[key] !== undefined && out[key] !== type) clash.add(key);
        out[key] = type;
      }
    }
    for (const key of clash) delete out[key];
    return out;
  } catch {
    return {};
  }
}

/** Set the type of `key` for the whole notebook: written to the sidecar, never to `.obsidian/types.json`. Rust merges this one
 *  key into the sidecar's `propertyTypes` under its write lock, so two changes at once keep each other. A fixed name is refused. */
export async function setPropertyType(notebook: string, key: string, type: PropType): Promise<void> {
  if (Object.prototype.hasOwnProperty.call(FIXED, key)) throw new Error(`${key} has a fixed type`);
  await invoke("notebook_property_type_set", { id: notebook, name: key, kind: type });
}

/** The value text typed into a table cell or a board column stands for in a property of `type` (none: `fromText`): a number
 *  accepts what `typedNumber` does (`1e3`), a checkbox `true` or `false` in any case; anything else stays text. A list is the
 *  caller's, as it needs the cell's own splitting. */
export function valueForType(type: PropType | undefined, text: string): PropValue {
  if (type === "number") return NUMBER.test(text) ? Number(text) : text;
  if (type === "checkbox") { const t = text.trim().toLowerCase(); return t === "true" ? true : t === "false" ? false : text; }
  if (type === "text" || type === "date" || type === "datetime") return text;
  return fromText(text);
}

/** One front matter key of a notebook and the number of its pages that have it, from the index. */
export interface PropertyKey { key: string; pages: number }
export const propertyKeys = (notebook: string) => invoke<PropertyKey[]>("index_property_keys", { notebook }).then((r) => r ?? []);
