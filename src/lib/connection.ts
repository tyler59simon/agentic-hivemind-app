import { create } from "zustand";
import type { Capabilities } from "./lm";

/** What the connected Living Memory supports (from `version`), so features can degrade gracefully. */
export const useConnection = create<{ commands: string[]; api: number; capabilities?: Capabilities; set: (v: { commands: string[]; api: number; capabilities?: Capabilities }) => void }>((set) => ({
  commands: [],
  api: 0,
  set: (v) => set(v),
}));

/** Project command centers need an LM that has the `projects` command (API 2+). */
export const useProjectsEnabled = () => useConnection((s) => s.api >= 2 && s.commands.includes("projects"));

/** The systems registry needs an LM that has the `systems` command. */
export const useSystemsEnabled = () => useConnection((s) => s.commands.includes("systems"));

/** A system's `project` field needs the `systems.project` capability (the systems command alone is not enough). */
export const useSystemProjectEnabled = () => useConnection((s) => (s.capabilities?.systems?.project ?? 0) >= 1 && s.commands.includes("systems"));

/** Custom note types need an LM that has the `types` command. */
export const useNoteTypesEnabled = () => useConnection((s) => s.commands.includes("types"));

/** Note views need an LM that has the `views` command. */
export const useViewsEnabled = () => useConnection((s) => s.commands.includes("views"));

/** Saving query views needs `views` version 2: before it, the registry holds note views only. */
export const useQueryViewsEnabled = () => useConnection((s) => (s.capabilities?.views?.version ?? 0) >= 2 && s.commands.includes("views"));

/** The domain wiki needs an LM that has the `wiki` command. */
export const useWikiEnabled = () => useConnection((s) => s.commands.includes("wiki"));

/** Folder notebook pages through Living Memory need the `docs` capability and the `doc` command. */
const docsOn = (s: { commands: string[]; capabilities?: Capabilities }) => (s.capabilities?.docs?.version ?? 0) >= 1 && s.commands.includes("doc");
export const useDocsEnabled = () => useConnection(docsOn);

/** Agent reach for folder notebooks needs `doc folder` (`docs.folder_policy`, NS-2B). */
// Version 2: `doc folder set` keeps the fields it is not given. Hivemind registers a folder and changes one field at a
// time that way, which version 1 (`true`) refuses (Codex re-review of 75ce884, R2-C2).
const folderPolicyOn = (s: { commands: string[]; capabilities?: Capabilities }) => docsOn(s) && Number(s.capabilities?.docs?.folder_policy ?? 0) >= 2;
export const useFolderPolicyEnabled = () => useConnection(folderPolicyOn);
export const folderPolicyEnabled = () => folderPolicyOn(useConnection.getState());

/** Merging an agent's proposal writes and settles it in one operation (`proposals accept --edited`). Without it the write and
 *  the settling would be two steps, so Agent edits offers only Accept and Reject (Codex review of 32fee20, D3). */
export const useAcceptEditedEnabled = () => useConnection((s) => docsOn(s) && !!s.capabilities?.docs?.accept_edited);

/** Folder notebook pages can be read and proposed to (`doc read --file`, `doc propose --file`), and their proposals settle through
 *  `proposals`: Notes > Agent edits then reads, merges and accepts them (CON-9). */
const folderProposalsOn = (s: { commands: string[]; capabilities?: Capabilities }) => docsOn(s) && Number(s.capabilities?.docs?.folder_proposals ?? 0) >= 1;
export const useFolderProposalsEnabled = () => useConnection(folderProposalsOn);

/** Living Memory's document folder names (DOCF-1, `docs.version` 2): `folder_id` (a `df-` id) in its JSON and
 *  `proposals list --folder-id`. Before it: `notebook` (an `nb-` id) and `--notebook`. */
const documentFoldersOn = (s: { commands: string[]; capabilities?: Capabilities }) => docsOn(s) && (s.capabilities?.docs?.version ?? 0) >= 2;
export const documentFoldersEnabled = () => documentFoldersOn(useConnection.getState());

/** Every file of a folder is a page (`docs.files` 1): agents read any file and propose edits to text files; binary, PDF, Word,
 *  `.hmdoc` and `.canvas` files are read-only. Before it, only `.md` and `.markdown` files were pages. */
const anyFileOn = (s: { commands: string[]; capabilities?: Capabilities }) => docsOn(s) && Number(s.capabilities?.docs?.files ?? 0) >= 1;
export const anyFilePagesEnabled = () => anyFileOn(useConnection.getState());

/** Which documents `doc read` returns text for (`docs.extract`): Word always when present, PDF only with pypdf installed. */
const extractOf = (s: { commands: string[]; capabilities?: Capabilities }) => {
  const extract = docsOn(s) ? s.capabilities?.docs?.extract : undefined;
  return { docx: !!extract?.docx, pdf: !!extract?.pdf };
};
export const textExtraction = () => extractOf(useConnection.getState());

/** The registry alone decides a folder's reach (`docs.folder_policy` 3): Living Memory no longer reads Hivemind's
 *  `.hivemind/notebook.json`, so Hivemind copies each notebook's own privacy into the registry (features/notes/reconcile.ts),
 *  and `doc folder set` takes `--title`. */
const registryOnlyOn = (s: { commands: string[]; capabilities?: Capabilities }) => folderPolicyOn(s) && Number(s.capabilities?.docs?.folder_policy ?? 0) >= 3;
export const registryOnlyPolicy = () => registryOnlyOn(useConnection.getState());

/** A folder has one of three levels (`docs.folder_policy` 4, PRIV-1): private, searchable or injectable. Private merges the
 *  old hidden level and the private flag, and `doc folder set --visibility private` sets it. Before it, visibility (hidden,
 *  searchable, injectable) and the private flag are set apart. */
const levelsOn = (s: { commands: string[]; capabilities?: Capabilities }) => registryOnlyOn(s) && Number(s.capabilities?.docs?.folder_policy ?? 0) >= 4;
export const useLevelsEnabled = () => useConnection(levelsOn);
export const levelsEnabled = () => levelsOn(useConnection.getState());

/** The agent-written wiki edition needs the `wiki_agent` capability and the `wiki` command. */
export const useAgentWikiEnabled = () => useConnection((s) => (s.capabilities?.wiki_agent?.version ?? 0) >= 1 && s.commands.includes("wiki"));

/** Brands in Settings and a project export of the structured wiki need the `brand` capability. */
export const useBrandEnabled = () => useConnection((s) => (s.capabilities?.brand ?? 0) >= 1);

/** The `history` capability level: 2 adds `log` summaries, 3 adds summary and actor to `history` rows. */
export const useHistoryLevel = () => useConnection((s) => s.capabilities?.history ?? 0);

/** Home's "since you were last here" needs history level 2 and the `recap` command. */
export const useRecapEnabled = () => useConnection((s) => (s.capabilities?.history ?? 0) >= 2 && s.commands.includes("recap"));

/** The Maintenance page needs the `maintenance` capability and command. */
export const useMaintenanceEnabled = () => useConnection((s) => (s.capabilities?.maintenance?.version ?? 0) >= 1 && s.commands.includes("maintenance"));

/** Restoring an archived note needs the `restore` capability and command. */
export const useRestoreEnabled = () => useConnection((s) => (s.capabilities?.restore ?? 0) >= 1 && s.commands.includes("restore"));

/** Pinning a note needs the `pin` capability. */
export const usePinEnabled = () => useConnection((s) => (s.capabilities?.pin ?? 0) >= 1);

/** Making a note a rule needs the `rule` capability. */
export const useRuleEnabled = () => useConnection((s) => (s.capabilities?.rule ?? 0) >= 1);

/** Whether `open` supports `--pages none` (CON-2: `items.fields >= 2`). */
export const useOpenPagesFlag = () => useConnection((s) => (s.capabilities?.items?.fields ?? 0) >= 2);

/** Hivemind makes every write a direct command (delete, merge and retag too, `direct_writes` 2), sends the revision it read
 *  with each write to an existing note (`revisions` 1) and settles proposals through `proposals`. */
export const needsLmUpdate = (v: { capabilities?: Capabilities }) =>
  (v.capabilities?.direct_writes ?? 0) < 2 || (v.capabilities?.revisions ?? 0) < 1 || (v.capabilities?.proposals ?? 0) < 1;
