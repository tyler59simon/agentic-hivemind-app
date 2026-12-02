// Full `.docx` document tab: a read-only Layout Preview and Binary History. Word documents are not edited here.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Ellipsis } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { classify } from "../../lib/errors";
import { fileManager } from "../../lib/platform";
import { fileName, folderOf, notebooksQuery, pageTitle, revealFile } from "../../lib/notebooks";
import { isLoose } from "../../lib/opens";
import { Menu } from "../../ui/Menu";
import { toast } from "../../ui/toast";
import { useWorkspace, type Mode, type Tab } from "../../workspace/store";
import { HexView } from "../bigfile/HexView";
import { DocumentHeader, HISTORY_MODE } from "../editor/DocumentHeader";
import { BinaryHistory } from "../history/BinaryHistory";
import { rawDocx } from "../../lib/docx";
import { saveBinaryCopy, trashPath } from "../notes/actions";
import { DeleteConfirm } from "../notes/DeleteConfirm";
import { docxKey, openDocx, restoreDocxSnapshot, useDocxStore } from "./store";

const DocxPreview = lazy(() => import("./DocxPreview"));

const DOCX_MODES: { id: Mode; label: string }[] = [
  { id: "preview", label: "Preview" },
  HISTORY_MODE,
];

export function DocxTab({ tab }: { tab: Tab }) {
  const ref = tab.file!;
  const key = docxKey(ref);
  const session = useDocxStore((s) => s.sessions[key]);
  const updateTab = useWorkspace((s) => s.updateTab);
  const notebooks = useQuery(notebooksQuery());
  const client = useQueryClient();
  const [confirmDelete, setConfirmDelete] = useState(false);

  const loose = isLoose(ref);
  const notebook = notebooks.data?.find((n) => n.id === ref.notebook);
  const mode: Mode = tab.mode === "hex" ? "hex" : tab.mode === "history" ? tab.mode : "preview";

  useEffect(() => { void openDocx(ref); }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { updateTab(tab.id, { title: pageTitle(ref.path) }); }, [ref.path, tab.id, updateTab]);

  if (mode === "hex") {
    return (
      <div className="note-page file-page viewer-page">
        <header className="note-header">
          <div className="note-top">
            <span className="eyebrow">{loose ? "Opened file" : [notebook?.title, folderOf(ref.path)].filter(Boolean).join(" · ") || "notebook"}</span>
            <h1>{fileName(ref.path)}</h1>
            <span className="fill" />
            <button type="button" onClick={() => updateTab(tab.id, { mode: "preview" })}>Back to Preview</button>
          </div>
        </header>
        <HexView key={key} file={ref} />
      </div>
    );
  }

  if (!session || session.status === "loading") {
    return <div className="center muted">Opening {fileName(ref.path)}…</div>;
  }

  if (session.status === "error") {
    return (
      <div className="center">
        <div className="card">
          <p className="error">{session.error}</p>
          <div className="actions">
            <button type="button" onClick={() => void openDocx(ref, true)}>Try again</button>
            <button type="button" onClick={() => revealFile(ref.notebook, ref.path, true).catch((e) => toast(classify(e).message, "error"))}>Open with default app</button>
            <button type="button" onClick={() => updateTab(tab.id, { mode: "hex" })}>Hex view</button>
          </div>
        </div>
      </div>
    );
  }

  const where = loose ? "Opened file" : [notebook?.title, folderOf(ref.path)].filter(Boolean).join(" · ");

  return (
    <div className="note-page file-page">
      <DocumentHeader
        modes={DOCX_MODES}
        mode={mode}
        label="Word document view"
        onMode={(v) => updateTab(tab.id, { mode: v })}
        top={
          <>
            <span className="eyebrow">{where || "notebook"}</span>
            <h1>{fileName(ref.path)}</h1>
            <span className="fill" />
            <Menu label="Document actions" align="right" button={<Ellipsis size="1.3em" aria-hidden />} className="icon-menu">
              {(close) => {
                const item = (label: string, act: () => void, cls = "") => (
                  <li><button role="menuitem" className={cls} onClick={() => { close(); act(); }}>{label}</button></li>
                );
                return (
                  <>
                    {item("Save a copy as…", () => {
                      void rawDocx(ref.notebook, ref.path)
                        .then((buf) => saveBinaryCopy(new Uint8Array(buf), fileName(ref.path), true))
                        .then((saved) => { if (saved) toast(`Saved copy as ${fileName(saved.path)}`); })
                        .catch((e) => toast(classify(e).message, "error"));
                    })}
                    {item(`Show in ${fileManager()}`, () => revealFile(ref.notebook, ref.path).catch((e) => toast(classify(e).message, "error")))}
                    {item("Open with default app", () => revealFile(ref.notebook, ref.path, true).catch((e) => toast(classify(e).message, "error")))}
                    {item("Hex view", () => updateTab(tab.id, { mode: "hex" }))}
                    {!loose && item("Delete…", () => setConfirmDelete(true), "danger-text")}
                  </>
                );
              }}
            </Menu>
          </>
        }
      />

      {session.readOnly && (
        <div className="banner note-banner">Read-only: {session.readOnly}.</div>
      )}
      {session.error && <div className="banner error note-banner">{session.error}</div>}
      {mode === "history" ? (
        <BinaryHistory
          file={ref}
          stampSha={session.stamp?.sha256}
          canRestore={session.status === "clean"}
          onRestore={(id) => restoreDocxSnapshot(key, id)}
        />
      ) : (
        <div className="note file-editor">
          <Suspense fallback={<div className="center muted">Loading layout preview…</div>}>
            <DocxPreview tab={tab} file={ref} version={session.version} />
          </Suspense>
        </div>
      )}

      {confirmDelete && (
        <DeleteConfirm
          notebook={ref.notebook}
          path={ref.path}
          section={false}
          onAnswer={(yes) => {
            setConfirmDelete(false);
            if (yes) trashPath(client, ref.notebook, ref.path).catch((e) => toast(classify(e).message, "error"));
          }}
        />
      )}
    </div>
  );
}
