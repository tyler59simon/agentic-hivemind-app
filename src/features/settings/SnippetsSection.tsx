// Settings > Appearance, CSS snippets (DOCOS-1H D): the .css files in the snippets folder, a switch for each, Open snippets folder
// and Reload. A switch applies at once and is kept in the settings file; it does not need Save.
import { invoke } from "@tauri-apps/api/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { inTauri } from "../../lib/native";
import { listSnippets, reloadSnippets, setSnippetEnabled, useEnabledSnippets, type Snippet } from "../../lib/snippets";
import { toast } from "../../ui/toast";

export function SnippetsSection() {
  const enabled = useEnabledSnippets();
  const [files, setFiles] = useState<Snippet[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Only the newest request is shown, and none after the block is gone.
  const asked = useRef(0);
  const load = useCallback(() => {
    const mine = ++asked.current;
    listSnippets().then((list) => { if (mine === asked.current) { setFiles(list); setError(null); } }, (e) => { if (mine === asked.current) setError(String(e)); });
  }, []);
  useEffect(() => {
    load();
    window.addEventListener("focus", load);
    return () => { window.removeEventListener("focus", load); asked.current++; };
  }, [load]);

  // A snippet that is on but whose file is gone stays in the list, so it can be switched off.
  const names = [...new Set([...(files ?? []).map((f) => f.name), ...enabled])].sort((a, b) => a.localeCompare(b));
  const found = new Set((files ?? []).map((f) => f.name));

  return (
    <section aria-labelledby="snippets-title">
      <h3 id="snippets-title">CSS snippets</h3>
      {error && <p className="error">{error}</p>}
      {files !== null && names.length === 0 && <p className="muted small">No snippets yet. Put .css files in the snippets folder (Open snippets folder), then press Reload.</p>}
      {names.map((name) => (
        <label className="check" key={name}>
          <input type="checkbox" checked={enabled.includes(name)} onChange={(e) => setSnippetEnabled(name, e.target.checked)} /> {name}
          {!found.has(name) && files !== null && <span className="muted small"> (file not found)</span>}
        </label>
      ))}
      <div className="actions">
        <button type="button" disabled={!inTauri()} onClick={() => { invoke("snippets_open_folder").catch((e) => toast(String(e), "error")); }}>Open snippets folder</button>
        <button type="button" onClick={() => { reloadSnippets(); load(); }}>Reload</button>
      </div>
      <p className="muted small">Each .css file in the snippets folder is a snippet. Switched-on snippets apply to every window and win over the app's own styles. They change at once and are kept in the settings file; they do not need Save. If a snippet hides this page, use Turn off CSS snippets in the tray menu or the command palette. Remote fonts and images do not load (the app only allows its own files and data: URLs).</p>
    </section>
  );
}
