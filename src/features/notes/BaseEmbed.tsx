// A base drawn inside a page (OBS-2 stage I): `![[x.base]]` and `![[x.base#View]]` in Reading and Live, and a `base` fence that holds
// the YAML itself. The base's definition is read-only here (no view editing; Open base opens the file), and the table, cards or
// list are the Base tab's own, so a cell edit or a card move writes the page as it does there. The file is read again when it changes
// (an open tab's unsaved text counts) and the answer is read again when the index changes (`BaseBody` runs it under `INDEX_KEY`).
// A base that lists the page embedding it only links to that page: nothing in a base's answer is drawn as an embed, so no loop.
import { useEffect, useMemo, useState } from "react";
import { keyOf, useDocuments } from "../../documents/store";
import { readDoc } from "../../documents/io";
import { watchPage } from "../../documents/watch";
import { classify } from "../../lib/errors";
import { openPage } from "./actions";
import { parseBase } from "./bases";
import { BaseBody } from "./BaseView";
import { findFile } from "./pictures";

const none = () => undefined;

/** The base `name` names: the page's folder first, then the notebook's root, then any folder (as a page link resolves). */
export function baseFile(name: string, files: string[], folder: string): string | null {
  const plain = name.replace(/\\/g, "/").replace(/^\/+/, "");
  if (folder && !/(^|\/)\.\.?(\/|$)/.test(plain)) {
    const want = `${folder}/${plain}`.toLowerCase();
    const own = files.find((f) => f.toLowerCase() === want);
    if (own) return own;
  }
  return findFile(name, files, folder);
}

/** The file and view `Books.base#List` names. */
export function splitBaseTarget(target: string): { file: string; view: string } {
  const at = target.indexOf("#");
  return { file: (at < 0 ? target : target.slice(0, at)).trim(), view: at < 0 ? "" : target.slice(at + 1).trim() };
}

/** `files` and `folder` are the page's notebook files and folder (from the notebook's root); `notebook` is absent for a loose file.
 *  Give `target` for an embed, or `yaml` for a fence. `eager` is a copy drawn to export: no Open button. */
export function BaseEmbed({ notebook, files, folder, target, yaml, eager }: { notebook?: string; files: string[]; folder: string; target?: string; yaml?: string; eager?: boolean }) {
  const { file, view } = splitBaseTarget(target ?? "");
  const path = notebook && target !== undefined ? baseFile(file, files, folder) : null;
  const [read, setRead] = useState<{ path: string; text?: string; error?: string } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!notebook || !path) return;
    const ref = { notebook, path };
    let live = true;
    const stop = watchPage(ref, () => setTick((n) => n + 1));
    (async () => {
      try {
        // A base open in a tab shows as it is there, unsaved edits included.
        const open = useDocuments.getState().docs[keyOf(ref)];
        const text = open && open.status !== "loading" && open.status !== "error" ? open.text : (await readDoc(ref)).text;
        if (live) setRead({ path, text });
      } catch (e) {
        if (live) setRead({ path, error: classify(e).message });
      }
    })();
    return () => { live = false; stop(); };
  }, [notebook, path, tick]);
  const text = yaml ?? (read?.path === path ? read?.text : undefined);
  const parsed = useMemo(() => (text === undefined ? null : parseBase(text)), [text]);
  const onOpen = notebook && path && !eager ? () => openPage({ notebook, path }) : undefined;
  const open = onOpen && <button type="button" className="link" onClick={onOpen}>Open base</button>;
  const frame = (body: React.ReactNode) => <div className="base-embed">{body}</div>;

  if (!notebook) return frame(<p className="muted pad">A base is drawn from a notebook, and this page is not in one.</p>);
  if (target !== undefined && !path) return frame(<p className="error pad">No base named {file} is in this notebook.</p>);
  if (yaml === undefined && read?.path === path && read?.error) return frame(<p className="error pad">{read.error} {open}</p>);
  if (!parsed) return frame(<p className="muted pad">Loading the base…</p>);
  if (!parsed.ok) return frame(<p className="error pad">This base cannot be shown: {parsed.error}. {open}</p>);
  const views = parsed.base.views;
  let index = 0;
  if (view) {
    index = views.findIndex((v) => v.name.trim().toLowerCase() === view.toLowerCase());
    if (index < 0) {
      return frame(<p className="error pad">{file} has no view named {view}. {views.length ? `Its views: ${views.map((v) => v.name).join(", ")}.` : "It has no views."} {open}</p>);
    }
  }
  return frame(<BaseBody docKey={`embed:${path ?? "fence"}`} text={text!} base={parsed.base} notebook={notebook} readOnly onChange={none} onSource={onOpen ?? none} fixed={index} onOpen={onOpen} />);
}
