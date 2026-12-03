// A pop-out window (DOCOS-1G): the workspace of tabs moved out of the main window, and nothing else. It starts with no tabs
// (they arrive through `tab-transfer`), never connects to Living Memory itself (the main window's connection arrives through
// `window_boot` and `bridge-connected`), and folds its tabs back into the main window when it closes.
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useRef, useState } from "react";
import { onDraftLost, flushAllDrafts, setLmStore } from "../documents/store";
import { flushWindowDrafts } from "../documents/flush";
import { startDocumentSync } from "../documents/sync";
import { useDocumentEvents } from "../documents/useDocumentEvents";
import { useKeepDrafts } from "../documents/useKeepDrafts";
import { PdfDialogHost } from "../features/pdf/PdfDialog";
import { PrintHost } from "../features/notes/printPage";
import { InsertTemplate, TemplatePrompts } from "../features/notes/TemplateDialogs";
import { useConnection } from "../lib/connection";
import { setBridgeGeneration } from "../lib/lm";
import { foldBack, listenTransfers, receiveTransfer, whenNothingMoves } from "../lib/transfer";
import { startWindowMirror, windowBoot, windowLabel, type Boot, type Linked } from "../lib/windows";
import { useWindowTitle } from "../shell/title";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { toast, Toasts } from "../ui/toast";
import { ZoomBadge } from "../ui/ZoomBadge";
import { activeTab, hasTabs, tabLabel, useWorkspace } from "../workspace/store";
import { Workspace } from "../workspace/Workspace";
import { answerProbes } from "./quit";

/** The connection made by the main window, set up for this window's stores. */
function useLink(boot: Linked | null | undefined): Linked | null {
  const client = useQueryClient();
  const [linked, setLinked] = useState<Linked | null>(null);
  const first = useRef(true);
  useEffect(() => { if (boot) setLinked(boot); }, [boot]);
  // The main window connected (or reconnected): follow it.
  useEffect(() => {
    const stop = listen<Linked>("bridge-connected", (e) => setLinked(e.payload));
    return () => { stop.then((unlisten) => unlisten()); };
  }, []);
  useEffect(() => {
    if (!linked) return;
    useConnection.getState().set(linked.version);
    setBridgeGeneration(linked.generation);
    setLmStore(linked.root);
    // A later connection may be another store: what was read from the first is stale.
    if (first.current) first.current = false; else client.resetQueries();
  }, [linked, client]);
  return linked;
}

/** Closing the window: every tab goes back to the main window with its edits, Word and PDF sessions included. */
function useCloseToMain() {
  const [keepDrafts, draftDialog] = useKeepDrafts();
  const closing = useRef(false);
  const leave = () => {
    closing.current = true;
    const stay = () => { closing.current = false; };
    void keepDrafts(() => {
      void (async () => {
        // A move under way finishes first: it decides which tabs are still here.
        await whenNothingMoves();
        const ids = useWorkspace.getState().panes.flatMap((p) => p.tabs.map((t) => t.id));
        // A failed fold says why (a toast) and the window stays open: its tabs are not lost.
        if (ids.length && !(await foldBack(ids)).ok) { stay(); return; }
        await getCurrentWindow().destroy();
      })().catch(stay);
    }, stay);
  };
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => {
    const stop = getCurrentWindow().onCloseRequested((e) => {
      e.preventDefault();
      if (closing.current) return;
      leaveRef.current();
    });
    return () => { stop.then((unlisten) => unlisten()); };
  }, []);
  return draftDialog;
}

/** A pop-out with nothing left in it has no reason to stay open, once the drafts of what was closed in it are written. When one
 *  cannot be kept the window stays, and says so. */
function useCloseWhenEmpty() {
  const open = useWorkspace(hasTabs);
  const had = useRef(false);
  useEffect(() => {
    if (open) { had.current = true; return; }
    if (!had.current) return;
    let live = true;
    void flushWindowDrafts().catch((e) => [String(e)]).then((failed) => {
      if (!live) return;
      if (failed.length) toast(`This window stays open: unsaved edits could not be kept as a draft (${failed.join("; ")})`, "error");
      else void getCurrentWindow().destroy().catch(() => undefined);
    });
    return () => { live = false; };
  }, [open]);
}

/** Start up: listen for moves first, and only then ask Rust what is waiting, so a move put in between is neither missed nor taken
 *  twice (`receiveTransfer` takes each id once). */
function useBoot(): { boot: Boot | null; error: unknown } {
  const [state, setState] = useState<{ boot: Boot | null; error: unknown }>({ boot: null, error: null });
  useEffect(() => {
    let stopped = false;
    let stop: (() => void) | undefined;
    void (async () => {
      try {
        stop = await listenTransfers();
        if (stopped) { stop(); return; }
        const boot = await windowBoot();
        if (stopped) return;
        boot.pending.forEach((id) => void receiveTransfer(id));
        setState({ boot, error: null });
      } catch (error) { if (!stopped) setState({ boot: null, error }); }
    })();
    return () => { stopped = true; stop?.(); };
  }, []);
  return state;
}

export default function PopoutApp() {
  const { boot, error } = useBoot();
  const linked = useLink(boot?.linked);
  const active = useWorkspace(activeTab);
  const unsaved = useWorkspace((s) => !!active && !!s.dirty[active.id]);
  useWindowTitle(active ? [tabLabel(active)] : [], unsaved);
  const closeDialog = useCloseToMain();
  useCloseWhenEmpty();
  useDocumentEvents(!!linked);
  useEffect(() => startDocumentSync(), []);
  useEffect(() => startWindowMirror(), []);
  useEffect(() => answerProbes(), []);
  useEffect(() => onDraftLost((line) => toast(`Unsaved edits could not be kept as a draft: ${line}`, "error")), []);
  return (
    <>
      <ErrorBoundary label="This window" onError={() => void flushAllDrafts()} hint="Your unsaved edits are kept as drafts. Closing this window sends its tabs back to the main window."
        retry={{ label: "Reload window", run: () => window.location.reload() }}>
        {linked ? <div className="popout"><div className="notes-area narrow"><Workspace chrome="popout" /></div></div>
          : <main className="center muted"><p>{error ? `Could not start ${windowLabel()}: ${String(error)}` : "Waiting for Hivemind…"}</p></main>}
        <PrintHost />
        <InsertTemplate />
        <TemplatePrompts />
      </ErrorBoundary>
      <Toasts />
      <ZoomBadge />
      <PdfDialogHost />
      {closeDialog}
    </>
  );
}
