// The events that keep open pages and notes current: files changed on disk, staged proposals, notes written by other programs, and
// the store's own files. The main window and every pop-out mount this (the pages they show are theirs), through `listen` with
// no target: Rust sends these to every window.
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { useEffect } from "react";
import { onBookmarksChanged, type BookmarksChanged } from "../lib/bookmarks";
import { invalidateWiki } from "../features/wiki/useWiki";
import type { FilesChanged } from "../lib/notebooks";
import { refreshStore } from "../lib/refresh";
import { onDocsChanged, onFilesChanged, onPageAppended, type DocsChanged } from "./sync";

export function useDocumentEvents(enabled = true) {
  const client = useQueryClient();
  useEffect(() => {
    if (!enabled) return;
    const stops = [
      listen("notes-changed", () => refreshStore(client)),
      listen("store-changed", () => {
        client.invalidateQueries({ queryKey: ["projects"] });
        client.invalidateQueries({ queryKey: ["systems"] });
        client.invalidateQueries({ queryKey: ["taxonomy"] });
        client.invalidateQueries({ queryKey: ["types"] });
        client.invalidateQueries({ queryKey: ["views"] }); // views.json: dashboards added or removed from the CLI
        client.invalidateQueries({ queryKey: ["recap"] });
        client.invalidateQueries({ queryKey: ["maintenance"] });
        invalidateWiki(client); // projects.json and bindings decide the wiki's projects and folders (both editions)
      }),
      listen<{ notebook: string; path: string }>("page-appended", (e) => onPageAppended(client, e.payload)),
      listen<FilesChanged>("files-changed", (e) => onFilesChanged(client, e.payload)),
      listen<BookmarksChanged>("bookmarks-changed", (e) => onBookmarksChanged(client, e.payload)),
      listen("workspaces-changed", () => client.invalidateQueries({ queryKey: ["workspaces"] })),
      listen<DocsChanged>("docs-changed", (e) => onDocsChanged(client, e.payload)),
    ];
    return () => { stops.forEach((stop) => stop.then((unlisten) => unlisten())); };
  }, [enabled, client]);
}
