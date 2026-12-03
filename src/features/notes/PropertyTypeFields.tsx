// The property list of a notebook (OBS-2 Stage G), in Notebook settings: every front matter key the index has, how many pages use
// it, and the type it has for the whole notebook. A change is saved at once, to the notebook's sidecar.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { classify } from "../../lib/errors";
import { INDEX_KEY } from "../../lib/noteindex";
import { toast } from "../../ui/toast";
import { FIXED, PICKABLE, TYPE_LABEL, propertyKeys, setPropertyType, typeOf, typesQuery, type PropType } from "./propertyTypes";

export function PropertyTypeFields({ notebook }: { notebook: string }) {
  const client = useQueryClient();
  const keys = useQuery({ queryKey: [INDEX_KEY, "property-keys", notebook], queryFn: () => propertyKeys(notebook) });
  const types = useQuery(typesQuery(notebook));
  const map = types.data ?? FIXED;
  const set = async (key: string, type: PropType) => {
    try {
      await setPropertyType(notebook, key, type);
    } catch (e) {
      toast(classify(e).message, "error");
    } finally {
      client.invalidateQueries({ queryKey: ["property-types", notebook] });
      client.invalidateQueries({ queryKey: [INDEX_KEY] });
    }
  };
  const rows = keys.data ?? [];
  return (
    <fieldset className="field property-types">
      <legend>Properties</legend>
      {keys.isError ? <p className="muted small">The index could not list the properties: {classify(keys.error).message}</p>
        : rows.length === 0 ? <p className="muted small">{keys.isLoading ? "Reading the index..." : "No page of this notebook has properties yet."}</p>
        : (
          <div className="property-keys-wrap"><table className="property-keys">
            <thead><tr><th scope="col">Property</th><th scope="col">Type</th><th scope="col">Pages</th></tr></thead>
            <tbody>
              {rows.map((k) => {
                const type = typeOf(map, k.key);
                const fixed = Object.prototype.hasOwnProperty.call(FIXED, k.key);
                return (
                  <tr key={k.key}>
                    <th scope="row">{k.key}</th>
                    <td>
                      <select aria-label={`Type of ${k.key}`} value={type ?? ""} disabled={fixed} onChange={(e) => void set(k.key, e.target.value as PropType)}>
                        {!type && <option value="" disabled>Not set</option>}
                        {fixed ? <option value={type}>{TYPE_LABEL[type!]}</option> : PICKABLE.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
                      </select>
                    </td>
                    <td>{k.pages}</td>
                  </tr>
                );
              })}
            </tbody>
          </table></div>
        )}
      <p className="muted small">A type applies to every page of the notebook. It is kept in <code>.hivemind/notebook.json</code>; a vault&apos;s <code>.obsidian/types.json</code> is read as a fallback and never written.</p>
    </fieldset>
  );
}
