//! Tauri commands of Notes Studio's folder notebooks. The webview names a notebook by id and a page by a relative
//! path; every command resolves both here, so it can never reach a file outside a folder the user picked.
//!
//! A file opened from outside any notebook (NS-1B) is named as notebook `@<grant id>` with its file name as the path.
//! It reaches exactly the file the user chose: read, save, reveal and `asset_base` take it, every other command refuses.
use crate::files::guard::Protected;
use crate::files::{self, contain, watch, FileFormat, Loaded, SaveOutcome, Stamp};
use crate::history;
use crate::notebooks::{self, sidecar, Notebook, Tree};
use crate::{blocking, AppState};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Emitter, Manager, State};

/// The prefix of a loose file's notebook id.
pub const LOOSE: &str = "@";

fn loose_id(notebook: &str) -> Option<&str> {
    notebook.strip_prefix(LOOSE)
}

/// How the webview names a file: a page of a notebook, or a loose file (`@<grant>` and its file name).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct OpenRef {
    pub notebook: String,
    pub path: String,
}

/// The protected places now: the store, managed and marked vaults, and Hivemind's own folders.
pub(crate) fn protected(state: &AppState) -> Protected {
    Protected::new(store_root(state).as_deref())
}

/// The loose file granted as `id`, named `name`, still the file the user chose (no link put in its place). The second
/// value says why it may not be written: it lies in a protected place, so it opens read-only (phase 1B, S2).
fn loose(state: &AppState, id: &str, name: &str) -> Result<(PathBuf, Option<String>), String> {
    loose_in(&state.grants, &protected(state), id, name)
}

pub(crate) fn loose_in(grants: &crate::opens::Grants, protected: &Protected, id: &str, name: &str) -> Result<(PathBuf, Option<String>), String> {
    let grant = grants.get(id).ok_or_else(|| "Hivemind no longer has this file in its recent list; open it again".to_string())?;
    let full = PathBuf::from(&grant.path);
    if full.file_name().map(|n| n.to_string_lossy().to_lowercase()) != Some(name.to_lowercase()) {
        return Err(format!("{name} is not the file Hivemind opened"));
    }
    // Its folder is checked first, before anything there is read or put back: still the folder the user chose, with no
    // link put in its place (Codex review of 52051c8, P1). The file itself must not be a link either. A file that is
    // missing passes, so a save reports it gone and offers Save as.
    let folder = full.parent().ok_or_else(|| format!("{} has no folder", grant.path))?;
    let linked = std::fs::symlink_metadata(&full).is_ok_and(|m| m.file_type().is_symlink());
    if linked || !contain::unmoved(folder) {
        return Err(format!("{} was replaced by a link; open the file again", grant.path));
    }
    let locked = protected.check(&full).err().or_else(|| files::guard::reserved(&full));
    // An interrupted save is put back only where Hivemind may write.
    if locked.is_none() && std::fs::symlink_metadata(&full).is_err() {
        files::recover(&full);
    }
    Ok((full, locked))
}

/// The file a notebook page or loose file names, for commands that read or write it as history does. The second value says
/// why a loose file may not be written (it lies in a protected place), as `loose` does.
pub(crate) fn resolve_file(state: &AppState, notebook: &str, path: &str, for_write: bool) -> Result<(PathBuf, Option<String>), String> {
    if let Some(id) = loose_id(notebook) {
        return loose(state, id, path);
    }
    let (root, protected) = root_of(state, notebook)?;
    Ok((inside(&root, &protected, path, for_write)?, None))
}

/// How the webview names a file the user chose outside the notebook tree (the open dialog, Explorer, a drop, Save as):
/// a page of the registered notebook it lies in, so its tabs and drafts are the page's (phase 1B, U9), or else a loose
/// file, which also puts it first in the recent list.
pub(crate) fn ref_for(state: &AppState, path: &Path, now: &str) -> Result<OpenRef, String> {
    let opened = ref_in(&state.notebooks, &state.grants, path, now)?;
    // A new recent file may push the oldest off the list.
    crate::opens::prune_assets(state);
    Ok(opened)
}

fn ref_in(notebooks: &notebooks::Registry, grants: &crate::opens::Grants, path: &Path, now: &str) -> Result<OpenRef, String> {
    let real = std::fs::canonicalize(path).map_err(|e| format!("Could not open {}: {e}", path.display()))?;
    if real.is_dir() {
        return Err(format!("{} is a folder", path.display()));
    }
    for notebook in notebooks.list() {
        if let Some(rel) = contain::resolved_rel(Path::new(&notebook.path), &real)
            && visible(&rel).is_ok()
            && unmoved(&notebook).is_ok()
        {
            return Ok(OpenRef { notebook: notebook.id, path: rel });
        }
    }
    let grant = grants.add(&real, now)?;
    // The name the grant was made with: after a case-only rename the file keeps its grant, and so its tab and draft.
    let name = Path::new(&grant.path).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok(OpenRef { notebook: format!("{LOOSE}{}", grant.id), path: name })
}

/// The notebook folder for `id`, checked against the current store and vaults (the store may have changed since
/// the notebook was registered). The folder must still be the one the user picked: a registered folder that was moved
/// and replaced by a link resolves elsewhere and is refused (Codex review of 32fd236, P4).
pub(crate) fn root_of(state: &AppState, id: &str) -> Result<(PathBuf, Protected), String> {
    if loose_id(id).is_some() {
        return Err("This file is not in a notebook".into());
    }
    let root = unmoved(&state.notebooks.get(id)?)?;
    let protected = Protected::new(store_root(state).as_deref());
    protected.check_root(&root)?;
    Ok((root, protected))
}

/// The notebook's folder, still the one that was registered. The registered path is canonical, so no folder on it was
/// a link then; one that is a link now (a junction put in its place, perhaps to a sibling spelled with other case) is
/// refused. With no link on the path, the canonical path differs from the registered one only by a case-only rename,
/// which keeps the notebook (Codex re-reviews of c496e1c and b82e9ab, P4).
fn unmoved(notebook: &Notebook) -> Result<PathBuf, String> {
    let root = PathBuf::from(&notebook.path);
    let real = std::fs::canonicalize(&root).map_err(|e| format!("The notebook folder {} is missing ({e})", root.display()))?;
    let linked = root.ancestors().any(|p| std::fs::symlink_metadata(p).is_ok_and(|m| m.file_type().is_symlink()));
    if linked || crate::folders::plain(&real).to_lowercase() != notebook.path.to_lowercase() {
        return Err(format!(
            "The folder of \"{}\" now leads to {}; it was moved or replaced by a link. Remove the notebook and add its folder again",
            notebook.title,
            crate::folders::plain(&real)
        ));
    }
    Ok(root)
}

/// `rel` inside the notebook, outside every protected place, and not hidden once links inside the notebook are
/// followed (a link to `.obsidian` is as hidden as `.obsidian`; Codex review of 32fd236, P2).
pub(crate) fn inside(root: &Path, protected: &Protected, rel: &str, for_write: bool) -> Result<PathBuf, String> {
    visible(rel)?;
    let full = contain::resolve_inside(root, rel, for_write)?;
    protected.check(&full)?;
    if contain::resolved_rel(root, &full).is_some_and(|real| real.split('/').any(|p| p.starts_with('.'))) {
        return Err(format!("\"{rel}\" leads to a hidden file or folder, which Hivemind does not open or change"));
    }
    Ok(full)
}

/// A path any file command may name: no part may be hidden, which keeps `.git`, `.obsidian` and `.hivemind` out of
/// reach (the sidecar is read and written by `notebook_meta_get` and `notebook_meta_set` only).
fn visible(rel: &str) -> Result<(), String> {
    let parts = contain::check_rel(rel)?;
    if parts.iter().any(|p| p.starts_with('.')) {
        return Err(format!("\"{rel}\" is a hidden file or folder, which Hivemind does not open or change"));
    }
    Ok(())
}

fn store_root(state: &AppState) -> Option<PathBuf> {
    if let Some(root) = state.store_root.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Some(root);
    }
    state.bridge.launch().root.or_else(|| dirs::home_dir().map(|h| h.join("LivingMemory")))
}

/// The registered notebooks as the watcher and the index name them. A notebook whose folder fails the check the editor
/// makes (`root_of`: moved, or replaced by a link or junction while Hivemind was closed, or now in a protected place) is
/// left out, so it is neither watched nor indexed, and the index's `sync` drops the rows it held. Its tree tells the user
/// to add the folder again (Codex review of 7320d7f, PATH-1).
pub fn roots(state: &AppState) -> Vec<watch::Root> {
    trusted(state.notebooks.list(), &Protected::new(store_root(state).as_deref()))
}

fn trusted(notebooks: Vec<Notebook>, protected: &Protected) -> Vec<watch::Root> {
    notebooks
        .into_iter()
        .filter(|nb| unmoved(nb).and_then(|root| protected.check_root(&root)).is_ok())
        .map(|nb| watch::Root { id: nb.id, path: PathBuf::from(nb.path) })
        .collect()
}

/// Tell the search index that `rels` of the notebook `notebook` (at `root`) changed. The watcher drops Hivemind's own
/// writes, so every command that writes a notebook file calls this itself.
pub(crate) fn touched(index: &crate::notes_index::Index, notebook: &str, root: &Path, rels: Vec<String>) {
    index.touch(watch::Root { id: notebook.to_string(), path: root.to_path_buf() }, rels);
}

/// The notebook a file the user saved with Save as landed in, for the index (a loose file is not indexed).
pub(crate) fn indexed(state: &AppState, opened: &OpenRef) {
    if loose_id(&opened.notebook).is_none()
        && let Ok(nb) = state.notebooks.get(&opened.notebook)
    {
        touched(&state.index, &nb.id, Path::new(&nb.path), vec![opened.path.clone()]);
    }
}

/// Watch every registered notebook again (after the list changed, and at startup), and bring the search index in line
/// with the list: notebooks added are indexed, notebooks removed are dropped from it.
pub fn rewatch(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else { return };
    let roots = roots(&state);
    state.index.sync(roots.clone());
    // The store is known before the first connect (the launch settings name it), so meaning search can start at once. This
    // comes after `sync`, which tells the index where the notebooks are for the pass that reads their pages.
    state.index.set_store(store_root(&state));
    let mut slot = state.notebook_watcher.lock().unwrap_or_else(|e| e.into_inner());
    *slot = None;
    if roots.is_empty() {
        return;
    }
    let emitter = app.clone();
    let (index, known) = (state.index.clone(), roots.clone());
    match watch::watch(roots, move |changed| {
        if let Some(root) = known.iter().find(|r| r.id == changed.notebook) {
            index.touch(root.clone(), changed.paths.clone());
        }
        let _ = emitter.emit("files-changed", changed);
    }) {
        Ok((debouncer, failed)) => {
            if !failed.is_empty() {
                log::warn!("notebook watcher: {} folder(s) are not watched", failed.len());
            }
            *slot = Some(debouncer);
        }
        Err(_) => log::error!("notebook watcher: could not start"),
    }
}

#[tauri::command]
pub fn notebooks_list(state: State<'_, AppState>) -> Vec<Notebook> {
    state.notebooks.list()
}

/// Ask for a folder with the native dialog and register it. None when the user cancelled.
#[tauri::command]
pub async fn notebook_add(app: AppHandle) -> Result<Option<Notebook>, String> {
    use tauri_plugin_dialog::DialogExt;
    let handle = app.clone();
    let added = blocking(move || {
        let Some(picked) = handle.dialog().file().blocking_pick_folder() else { return Ok(None) };
        let picked = picked.into_path().map_err(|e| e.to_string())?;
        let state = handle.state::<AppState>();
        let store = store_root(&state);
        state.notebooks.add(&picked, store.as_deref(), &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)).map(Some)
    })
    .await?;
    if added.is_some() {
        rewatch(&app);
    }
    Ok(added)
}

#[tauri::command]
pub fn notebook_remove(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    state.notebooks.remove(&id)?;
    // Its pictures stop loading at once (phase 1B, S3).
    crate::opens::prune_assets(&state);
    rewatch(&app);
    Ok(())
}

/// Keep Hivemind's copy of what Living Memory now holds for a folder notebook (NS-2C). The webview calls it after
/// `doc folder set` succeeded, with the values Living Memory replied with: from a Living Memory with `docs.folder_policy` 4
/// the folder's level (`private`, `searchable` or `injectable`) in `visibility`.
#[tauri::command]
pub fn notebook_reach_record(state: State<'_, AppState>, id: String, domain: String, visibility: String, private: bool) -> Result<Notebook, String> {
    state.notebooks.set_reach(&id, &domain, &visibility, private)
}

#[tauri::command]
pub fn notebook_rename(state: State<'_, AppState>, id: String, title: String) -> Result<Notebook, String> {
    state.notebooks.rename(&id, &title)
}

#[tauri::command]
pub async fn notebook_tree(state: State<'_, AppState>, id: String) -> Result<Tree, String> {
    let (root, _) = root_of(&state, &id)?;
    blocking(move || {
        if !root.is_dir() {
            return Err(format!("The notebook folder {} is missing", root.display()));
        }
        Ok(notebooks::walk(&root))
    })
    .await
}

fn meta_fallback(state: &AppState, id: &str) -> PathBuf {
    state.notebook_meta_dir.join(format!("{id}.json"))
}

#[tauri::command]
pub async fn notebook_meta_get(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let (root, _) = root_of(&state, &id)?;
    let fallback = meta_fallback(&state, &id);
    blocking(move || Ok(sidecar::read(&root, &fallback))).await
}

/// The notebook's own agent reach, for Living Memory's registry: `visibility` and `private` as the sidecar holds them, and
/// `unreadable` when the sidecar is there but is not a JSON object (counted as private; `sidecar::reach`).
#[tauri::command]
pub async fn notebook_sidecar_reach(state: State<'_, AppState>, id: String) -> Result<Value, String> {
    let (root, _) = root_of(&state, &id)?;
    let fallback = meta_fallback(&state, &id);
    blocking(move || Ok(sidecar::reach(&root, &fallback))).await
}

#[tauri::command]
pub async fn notebook_meta_set(state: State<'_, AppState>, id: String, patch: Value) -> Result<Value, String> {
    let (root, _) = root_of(&state, &id)?;
    let fallback = meta_fallback(&state, &id);
    blocking(move || sidecar::write(&root, &fallback, &patch).map(|(merged, _)| merged)).await
}

/// Set one property type of a notebook (OBS-2 Stage G): the sidecar's other types are merged under its write lock.
#[tauri::command]
pub async fn notebook_property_type_set(state: State<'_, AppState>, id: String, name: String, kind: String) -> Result<Value, String> {
    if !["text", "multitext", "number", "checkbox", "date", "datetime"].contains(&kind.as_str()) {
        return Err(format!("\"{kind}\" is not a type a property can be set to"));
    }
    let (root, _) = root_of(&state, &id)?;
    let fallback = meta_fallback(&state, &id);
    blocking(move || sidecar::set_property_type(&root, &fallback, &name, &kind).map(|(merged, _)| merged)).await
}

/// The files of an Obsidian vault's `.obsidian` folder that Hivemind reads: the daily notes and templates settings (NS-7A)
/// `app.json` for the attachment and link settings (NS-9A) and `types.json` for property types (OBS-2 Stage G). Hivemind reads nothing else there (`inside` and `visible`
/// keep every other hidden part out of reach) and never writes there.
const OBSIDIAN_FILES: &[&str] = &["daily-notes.json", "templates.json", "app.json", "periodic-notes.json", "calendar.json", "templater.json", "types.json"];
/// The path under `.obsidian` that a name stands for. `periodic-notes.json` is the Periodic Notes plugin's settings file and
/// `calendar.json` the Calendar plugin's and `templater.json` the Templater plugin's, the only files read below `plugins` (OBS-2 Stages E and F); every other name is a file of `.obsidian` itself.
fn obsidian_rel(name: &str) -> String {
    match name {
        "periodic-notes.json" => ".obsidian/plugins/periodic-notes/data.json".to_string(),
        "calendar.json" => ".obsidian/plugins/calendar/data.json".to_string(),
        "templater.json" => ".obsidian/plugins/templater-obsidian/data.json".to_string(),
        _ => format!(".obsidian/{name}"),
    }
}
const OBSIDIAN_MAX: u64 = 64 * 1024;

/// `.obsidian/<name>` at the notebook's root as JSON, or None when there is no such file. Only the files named in
/// `OBSIDIAN_FILES` are read, each at most 64 KB, and nothing that goes through a link: the path is resolved as for a
/// write, which refuses a link or junction on any part of it.
fn read_obsidian_setting(root: &Path, name: &str) -> Result<Option<Value>, String> {
    if !OBSIDIAN_FILES.contains(&name) {
        return Err(format!("Hivemind reads only .obsidian/daily-notes.json, .obsidian/templates.json, .obsidian/app.json, .obsidian/types.json and the Periodic Notes settings, not \"{name}\""));
    }
    let rel = obsidian_rel(name);
    let full = contain::resolve_inside(root, &rel, true)?;
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("Could not read {rel}: {e}")),
    };
    if !meta.is_file() {
        return Err(format!("{rel} is not a file"));
    }
    if meta.len() > OBSIDIAN_MAX {
        return Err(format!("{rel} is larger than 64 KB"));
    }
    let bytes = std::fs::read(&full).map_err(|e| format!("Could not read {rel}: {e}"))?;
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes)).map(Some).map_err(|_| format!("{rel} is not valid JSON"))
}

/// One of the Obsidian settings files of a folder notebook (NS-7A, read-only): `daily-notes.json`, `templates.json` or
/// `app.json`.
#[tauri::command]
pub async fn obsidian_setting(state: State<'_, AppState>, notebook: String, name: String) -> Result<Option<Value>, String> {
    let (root, _) = root_of(&state, &notebook)?;
    blocking(move || read_obsidian_setting(&root, &name)).await
}

/// What a folder notebook takes from an Obsidian vault (NS-9A). A notebook is a vault when `<root>/.obsidian` is a real
/// folder. The values are Obsidian's own, with its defaults where `app.json` is silent or damaged.
#[derive(Serialize, Default, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VaultInfo {
    pub vault: bool,
    /// `/` (the root), `./`, `./sub` or a folder, as `attach::folder_for` reads them.
    pub attachment_folder_path: String,
    /// `shortest`, `relative` or `absolute`.
    pub new_link_format: String,
    pub use_markdown_links: bool,
    pub always_update_links: bool,
    /// Whether `daily-notes.json` and `templates.json` were found and read.
    pub daily_notes: bool,
    pub templates: bool,
}

/// A link or junction named `.obsidian` is not a vault folder (and `read_obsidian_setting` would refuse it as well).
fn is_vault(root: &Path) -> bool {
    std::fs::symlink_metadata(root.join(".obsidian")).is_ok_and(|m| m.file_type().is_dir() && !m.file_type().is_symlink())
}

fn vault_info(root: &Path) -> VaultInfo {
    if !is_vault(root) {
        return VaultInfo::default();
    }
    let app = read_obsidian_setting(root, "app.json").ok().flatten();
    let text = |key: &str| app.as_ref().and_then(|v| v.get(key)).and_then(Value::as_str);
    let flag = |key: &str| app.as_ref().and_then(|v| v.get(key)).and_then(Value::as_bool).unwrap_or(false);
    let found = |name: &str| matches!(read_obsidian_setting(root, name), Ok(Some(_)));
    VaultInfo {
        vault: true,
        attachment_folder_path: text("attachmentFolderPath").map(str::trim).filter(|s| !s.is_empty()).unwrap_or("/").to_string(),
        new_link_format: match text("newLinkFormat") {
            Some(f @ ("relative" | "absolute")) => f,
            _ => "shortest",
        }
        .to_string(),
        use_markdown_links: flag("useMarkdownLinks"),
        always_update_links: flag("alwaysUpdateLinks"),
        daily_notes: found("daily-notes.json"),
        templates: found("templates.json"),
    }
}

/// The vault settings of a folder notebook, read now (NS-9A, read-only).
#[tauri::command]
pub async fn notebook_vault_info(state: State<'_, AppState>, notebook: String) -> Result<VaultInfo, String> {
    let (root, _) = root_of(&state, &notebook)?;
    blocking(move || Ok(vault_info(&root))).await
}

/// The attachments setting for `attach::folder_for`: the notebook's own, else a vault's `attachmentFolderPath`, else None
/// (the default folder).
fn attachment_setting(root: &Path, meta: &Value) -> Option<String> {
    if let Some(own) = meta.get("attachments").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
        return Some(own.to_string());
    }
    let vault = vault_info(root);
    vault.vault.then_some(vault.attachment_folder_path)
}

/// The most text one append takes.
const APPEND_MAX: usize = 256 * 1024;

/// Add `text` (a line, or a few) to the page `path` of a folder notebook, under `heading` or at the end of the page,
/// making the page when it is missing (NS-7A; Quick capture's Today and Inbox targets).
#[tauri::command]
pub async fn notebook_append(state: State<'_, AppState>, notebook: String, path: String, heading: Option<String>, text: String) -> Result<crate::append::Appended, String> {
    if text.len() > APPEND_MAX {
        return Err("That is too much text to add to a page at once".into());
    }
    let (root, protected) = root_of(&state, &notebook)?;
    let (index, history) = (state.index.clone(), state.history_dir.clone());
    blocking(move || {
        let done = crate::append::append_page(&root, &protected, &history, &path, heading.as_deref(), &text, &mut |_| {})?;
        touched(&index, &notebook, &root, vec![path]);
        Ok(done)
    })
    .await
}

/// Read a page or loose file, as detected or (NS-6A) as `encoding`, one of `files::encoding::EDITABLE`. `file_read` and
/// `file_reopen` both come here, so a reopen reaches exactly the files a read does.
async fn read_for(state: &AppState, notebook: String, path: String, encoding: Option<String>) -> Result<Loaded, String> {
    if let Some(id) = loose_id(&notebook) {
        let (full, locked) = loose(state, id, &path)?;
        return blocking(move || read_loose(&full, locked, encoding.as_deref())).await;
    }
    let (root, protected) = root_of(state, &notebook)?;
    blocking(move || read_page(&root, &protected, &path, encoding.as_deref())).await
}

/// A loose file as `file_read` gives it: one in a protected place is shown, never recovered or converted.
fn read_loose(full: &Path, locked: Option<String>, encoding: Option<&str>) -> Result<Loaded, String> {
    let mut loaded = match (locked.is_some(), encoding) {
        (true, None) => files::read_view(full)?,
        (true, Some(e)) => files::read_view_as(full, e)?,
        (false, None) => files::read(full)?,
        (false, Some(e)) => files::read_as(full, e)?,
    };
    if locked.is_some() {
        loaded.convertible = false;
        loaded.choose_eol = false;
        if loaded.read_only.is_none() {
            loaded.read_only = locked;
        }
    }
    Ok(loaded)
}

fn read_page(root: &Path, protected: &Protected, path: &str, encoding: Option<&str>) -> Result<Loaded, String> {
    let full = inside(root, protected, path, false)?;
    match encoding {
        Some(e) => files::read_as(&full, e),
        None => files::read(&full),
    }
}

#[tauri::command]
pub async fn file_read(state: State<'_, AppState>, notebook: String, path: String) -> Result<Loaded, String> {
    read_for(&state, notebook, path, None).await
}

/// Read the file again with the encoding the user chose (NS-6A). The webview refuses it while the page has unsaved edits.
#[tauri::command]
pub async fn file_reopen(state: State<'_, AppState>, notebook: String, path: String, encoding: String) -> Result<Loaded, String> {
    read_for(&state, notebook, path, Some(encoding)).await
}

/// A save, and who asked for it: `source` is `you` for the user's own save, or what changed the page for the history
/// (`links`, `tags`, `restore`, `replace`, `ai`, `agent`; see `history::SOURCES`).
pub(crate) struct Change<'a> {
    pub(crate) text: &'a str,
    pub(crate) pre: &'a Stamp,
    pub(crate) format: &'a FileFormat,
    pub(crate) convert: bool,
    pub(crate) source: &'a str,
}

/// Save a file and keep its versions (NS-5). The file as it is now is kept first when this is its first save here, so the
/// version from before Hivemind can be restored, and when the change is not the user's own typing, so it can be undone;
/// when that cannot be kept, such a change is not written. The new version is kept after the write.
pub(crate) fn save_kept(history: &Path, full: &Path, change: &Change) -> Result<SaveOutcome, String> {
    if !history::SOURCES.contains(&change.source) {
        return Err(format!("\"{}\" is not a way Hivemind saves a page", change.source));
    }
    // `snapshot_file` keeps nothing for a file over the limit and says so with Ok(None), the same as for a file whose newest
    // version already holds these bytes, so the size is asked here: a change that is not the user's own typing must not
    // replace text that the history could not give back.
    if change.source != "you" && history::too_large(full) {
        return Err("This file is over 16 MB, so its current text cannot be kept in the history, and nothing was written".into());
    }
    if (!history::has_history(history, full) || change.source != "you")
        && let Err(e) = history::snapshot_file(history, full, Some(&change.pre.sha256), "disk", history::now_ms())
    {
        if change.source != "you" {
            return Err(format!("The version before this change could not be kept, so nothing was written: {e}"));
        }
        log::error!("history: the first version of a page was not kept");
    }
    let outcome = files::save(full, change.text, change.pre, change.format, change.convert)?;
    if let SaveOutcome::Saved(stamp) = &outcome
        && let Ok(bytes) = files::encode(change.text, change.format)
        && files::sha256(&bytes) == stamp.sha256
        && history::snapshot(history, full, &bytes, change.source, history::now_ms()).is_err()
    {
        log::error!("history: a version of a page was not kept after saving it");
    }
    Ok(outcome)
}

/// Save binary bytes (`.docx`, `.pdf`) with version-history snapshot before and after overwriting.
/// Like `save_kept`, a non-`"you"` write (such as History restore) refuses to overwrite the file if the
/// current version cannot be kept in History (e.g. > 16 MB or snapshot write failure).
pub(crate) fn save_bytes_kept(history: &Path, full: &Path, bytes: &[u8], pre: &Stamp, source: &str) -> Result<SaveOutcome, String> {
    if !history::SOURCES.contains(&source) {
        return Err(format!("\"{source}\" is not a way Hivemind saves a file"));
    }
    if source != "you" && history::too_large(full) {
        return Err("This file is over 16 MB, so its current version cannot be kept in History, and nothing was written".into());
    }
    if (!history::has_history(history, full) || source != "you")
        && let Err(e) = history::snapshot_file(history, full, Some(&pre.sha256), "disk", history::now_ms())
    {
        if source != "you" {
            return Err(format!("The current version could not be kept in History, so nothing was written: {e}"));
        }
        log::error!("history: the previous version of a file was not kept");
    }
    let outcome = files::save_bytes(full, bytes, pre)?;
    if matches!(&outcome, SaveOutcome::Saved(_))
        && history::snapshot(history, full, bytes, source, history::now_ms()).is_err()
    {
        log::error!("history: a version of a file was not kept after saving it");
    }
    Ok(outcome)
}

/// `save_kept` for the page `rel` of a notebook: inside it, outside every protected place, and not through a link.
fn save_in(root: &Path, protected: &Protected, history: &Path, rel: &str, change: &Change) -> Result<SaveOutcome, String> {
    save_kept(history, &inside(root, protected, rel, true)?, change)
}

/// `convert`: the user chose Convert to UTF-8 for a page that opened read-only, so its undecodable text may be replaced.
/// `source`: what asks for the save, `you` when left out (NS-5).
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn file_save(
    state: State<'_, AppState>,
    notebook: String,
    path: String,
    text: String,
    pre: Stamp,
    format: FileFormat,
    convert: Option<bool>,
    source: Option<String>,
) -> Result<SaveOutcome, String> {
    let convert = convert.unwrap_or(false);
    let source = source.unwrap_or_else(|| "you".into());
    let history = state.history_dir.clone();
    if let Some(id) = loose_id(&notebook) {
        let (full, locked) = loose(&state, id, &path)?;
        if let Some(why) = locked {
            return Err(why);
        }
        return blocking(move || save_kept(&history, &full, &Change { text: &text, pre: &pre, format: &format, convert, source: &source })).await;
    }
    let (root, protected) = root_of(&state, &notebook)?;
    let index = state.index.clone();
    blocking(move || {
        let outcome = save_in(&root, &protected, &history, &path, &Change { text: &text, pre: &pre, format: &format, convert, source: &source })?;
        if matches!(outcome, SaveOutcome::Saved(_)) {
            touched(&index, &notebook, &root, vec![path]);
        }
        Ok(outcome)
    })
    .await
}

/// Create a file and keep its first version (NS-5).
pub(crate) fn create_kept(history: &Path, full: &Path, text: &str) -> Result<Stamp, String> {
    let stamp = files::create(full, text)?;
    if history::snapshot(history, full, text.as_bytes(), "you", history::now_ms()).is_err() {
        log::error!("history: the first version of a new file was not kept");
    }
    Ok(stamp)
}

#[tauri::command]
pub async fn file_create(state: State<'_, AppState>, notebook: String, path: String, text: String) -> Result<Stamp, String> {
    let (root, protected) = root_of(&state, &notebook)?;
    let index = state.index.clone();
    let history = state.history_dir.clone();
    blocking(move || {
        let stamp = create_kept(&history, &inside(&root, &protected, &path, true)?, &text)?;
        touched(&index, &notebook, &root, vec![path]);
        Ok(stamp)
    })
    .await
}

#[tauri::command]
pub async fn file_mkdir(state: State<'_, AppState>, notebook: String, path: String) -> Result<(), String> {
    let (root, protected) = root_of(&state, &notebook)?;
    blocking(move || {
        let full = inside(&root, &protected, &path, true)?;
        if std::fs::symlink_metadata(&full).is_ok() {
            return Err(format!("\"{path}\" already exists"));
        }
        std::fs::create_dir_all(&full).map_err(|e| format!("Could not create {}: {e}", full.display()))
    })
    .await
}

#[tauri::command]
pub async fn file_rename(state: State<'_, AppState>, notebook: String, from: String, to: String) -> Result<(), String> {
    let (root, protected) = root_of(&state, &notebook)?;
    let drafts_dir = state.drafts_dir.clone();
    let index = state.index.clone();
    let history = state.history_dir.clone();
    blocking(move || {
        rename_kept(&root, &protected, &drafts_dir, &history, &notebook, &from, &to)?;
        touched(&index, &notebook, &root, vec![from, to]);
        Ok(())
    })
    .await
}

/// Move a page or folder with its drafts, and its history (NS-5): the versions of the page, or of every page in a folder,
/// follow it. The move stands if they cannot.
fn rename_kept(root: &Path, protected: &Protected, drafts_dir: &Path, history: &Path, notebook: &str, from: &str, to: &str) -> Result<(), String> {
    let (source, dest, was_dir) = rename_in(root, protected, drafts_dir, notebook, from, to)?;
    if history::moved(history, &source, &dest, was_dir).is_err() {
        log::warn!("history: the versions of a page did not follow it to its new name");
    }
    Ok(())
}

/// Whether `dest` lies inside the folder `folder`, judged on the folders as they are on disk: in a case-insensitive
/// folder `area/Sub` is inside `Area`, in a case-sensitive one `area` can be another folder (Codex final review of
/// a34fafd, W1c).
fn lands_inside(folder: &Path, dest: &Path) -> bool {
    let Ok(folder) = std::fs::canonicalize(folder) else { return false };
    dest.ancestors().skip(1).find_map(|p| std::fs::canonicalize(p).ok()).is_some_and(|real| real.starts_with(&folder))
}

/// Move a page or folder of a notebook, and the drafts of its pages with it. Returns where it moved from and to, and
/// whether it is a folder, for the history to follow.
fn rename_in(root: &Path, protected: &Protected, drafts_dir: &Path, notebook: &str, from: &str, to: &str) -> Result<(PathBuf, PathBuf, bool), String> {
    if to.starts_with(&format!("{from}/")) {
        return Err("A folder cannot move into itself".into());
    }
    // Resolved as a write, so neither end goes through a link (Codex review of 32fd236, P2).
    let source = inside(root, protected, from, true)?;
    let dest = inside(root, protected, to, true)?;
    let was_dir = source.is_dir();
    if was_dir {
        if lands_inside(&source, &dest) {
            return Err("A folder cannot move into itself".into());
        }
        crate::files::guard::check_no_vault_inside(&source)?;
    }
    // The moved drafts would overwrite unsaved edits kept for a page at the destination (Codex re-review of fa08348,
    // F2).
    if crate::drafts::any_under(drafts_dir, notebook, to) {
        return Err(format!("{to} has unsaved edits kept as a draft; open it and save or discard them first"));
    }
    // The drafts are copied to their new keys first, and the old ones go only once the files moved (Codex final review
    // of a34fafd, W1b).
    let moves = crate::drafts::moving(drafts_dir, notebook, from, to);
    crate::drafts::copy_moved(drafts_dir, &moves)?;
    if let Err(e) = files::rename(&source, &dest) {
        crate::drafts::undo_moved(drafts_dir, &moves);
        return Err(e);
    }
    crate::drafts::finish_moved(drafts_dir, &moves);
    Ok((source, dest, was_dir))
}

/// Move a page or folder to the notebook's trash. With `pre`, a page is only trashed while it still holds those bytes.
#[tauri::command]
pub async fn file_delete(state: State<'_, AppState>, notebook: String, path: String, pre: Option<Stamp>) -> Result<String, String> {
    let (root, protected) = root_of(&state, &notebook)?;
    let index = state.index.clone();
    blocking(move || {
        let full = inside(&root, &protected, &path, true)?;
        if full.is_dir() {
            crate::files::guard::check_no_vault_inside(&full)?;
        }
        let moved = files::trash(&root, &path, &chrono::Local::now().format("%Y%m%d-%H%M%S").to_string(), pre.as_ref())?;
        touched(&index, &notebook, &root, vec![path]);
        Ok(contain::relative(&root, &moved).unwrap_or_default())
    })
    .await
}

/// Show a page or folder in Explorer, or open a file with the program Windows associates with it.
#[tauri::command]
pub async fn file_reveal(app: AppHandle, notebook: String, path: Option<String>, open: bool) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let state = app.state::<AppState>();
    let full = match (loose_id(&notebook), path.as_deref()) {
        (Some(id), Some(name)) => loose(&state, id, name)?.0,
        (Some(_), None) => return Err("This file is not in a notebook".into()),
        (None, path) => {
            let (root, protected) = root_of(&state, &notebook)?;
            match path {
                Some(rel) => inside(&root, &protected, rel, false)?,
                None => root,
            }
        }
    };
    if open {
        if let Some(why) = refuse_to_run(&full) {
            return Err(why);
        }
        app.opener().open_path(full.display().to_string(), None::<&str>).map_err(|e| e.to_string())
    } else {
        app.opener().reveal_item_in_dir(&full).map_err(|e| e.to_string())
    }
}

/// The URL prefix pictures beside a page load from (`hmfile`, phase 1B): the notebook's root for a notebook page, the
/// file's folder for a loose file. The webview adds the picture's path relative to that folder.
#[tauri::command]
pub fn asset_base(state: State<'_, AppState>, notebook: String, path: String) -> Result<String, String> {
    let root = match loose_id(&notebook) {
        Some(id) => loose(&state, id, &path)?.0.parent().map(Path::to_path_buf).ok_or("This file has no folder")?,
        None => root_of(&state, &notebook)?.0,
    };
    Ok(crate::assets::base_url(&state.assets.grant(&root)))
}

/// A picture pasted into a page (NS-3A). The bytes are the raw request body; the notebook, the page and the picture's name
/// come as percent-encoded headers. Returns the attachment's path from the notebook's root.
#[tauri::command]
pub async fn file_attach_bytes(state: State<'_, AppState>, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let header = |key: &str| {
        let value = request.headers().get(key).and_then(|v| v.to_str().ok());
        value.and_then(crate::assets::decode).ok_or_else(|| format!("The picture came without its {key}"))
    };
    let (notebook, page, name) = (header("notebook")?, header("page")?, header("name")?);
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("The picture came without its bytes".into()) };
    crate::attach::check_size(bytes.len() as u64)?;
    attach_picture(&state, notebook, page, name, bytes.clone()).await
}

/// A picture dropped on a page (NS-3A): the file at `index` of the drop `token`, attached like a pasted one.
#[tauri::command]
pub async fn file_attach_dropped(state: State<'_, AppState>, token: String, index: usize, notebook: String, page: String) -> Result<String, String> {
    let file = state.dropped_files.file(&token, index)?;
    let name = file.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    crate::attach::clean_name(&name)?;
    let shown = name.clone();
    let bytes = blocking(move || {
        let name = shown;
        let meta = std::fs::symlink_metadata(&file).map_err(|e| format!("{name} cannot be read: {e}"))?;
        if !meta.is_file() {
            return Err(format!("{name} is not a file Hivemind attaches"));
        }
        crate::attach::check_size(meta.len())?;
        let bytes = std::fs::read(&file).map_err(|e| format!("{name} cannot be read: {e}"))?;
        crate::attach::check_size(bytes.len() as u64)?;
        Ok(bytes)
    })
    .await?;
    attach_picture(&state, notebook, page, name, bytes).await
}

/// Save a picture as a new file in a folder notebook's attachments folder (`attach::folder_for`), never replacing a file. A
/// loose file takes none.
pub(crate) async fn attach_picture(state: &AppState, notebook: String, page: String, name: String, bytes: Vec<u8>) -> Result<String, String> {
    let name = crate::attach::clean_name(&name)?;
    let (root, protected) = root_of(state, &notebook)?;
    visible(&page)?;
    let fallback = meta_fallback(state, &notebook);
    let index = state.index.clone();
    blocking(move || {
        let meta = sidecar::read(&root, &fallback);
        let rel = crate::attach::folder_for(attachment_setting(&root, &meta).as_deref(), &page)?;
        let dir = if rel.is_empty() { root.clone() } else { inside(&root, &protected, &rel, true)? };
        std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create the attachments folder {rel}: {e}"))?;
        // Checked again once it exists: a link put in its place meanwhile is refused before anything is written.
        if !rel.is_empty() {
            inside(&root, &protected, &rel, true)?;
        }
        let used = crate::attach::write_unique(&dir, &name, &bytes)?;
        let made = if rel.is_empty() { used } else { format!("{rel}/{used}") };
        touched(&index, &notebook, &root, vec![made.clone()]);
        Ok(made)
    })
    .await
}

/// How long a dropped folder can still be added as a notebook.
const DROP_PATIENCE: std::time::Duration = std::time::Duration::from_secs(120);

/// Add a folder the user dropped on the window as a notebook, after they confirmed it. Only folders Rust saw dropped in
/// the last two minutes are accepted, by the token it gave the webview (`folder-dropped`).
#[tauri::command]
pub async fn notebook_add_dropped(app: AppHandle, token: String) -> Result<Notebook, String> {
    let handle = app.clone();
    let added = blocking(move || {
        let state = handle.state::<AppState>();
        let folder = take_dropped(&state.dropped_folders, &token)?;
        let store = store_root(&state);
        state.notebooks.add(&folder, store.as_deref(), &chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
    })
    .await?;
    rewatch(&app);
    Ok(added)
}

/// The folder dropped under `token`, if it was dropped in the last two minutes and is still the folder that was dropped:
/// a junction put in its place while the user read the question would register another folder (Codex review of
/// 52051c8, P2).
fn take_dropped(dropped: &std::sync::Mutex<Vec<(String, PathBuf, std::time::Instant)>>, token: &str) -> Result<PathBuf, String> {
    let mut dropped = dropped.lock().unwrap_or_else(|e| e.into_inner());
    dropped.retain(|(_, _, at)| at.elapsed() < DROP_PATIENCE);
    let at = dropped.iter().position(|(t, ..)| t == token).ok_or("That folder was dropped too long ago; drop it again")?;
    let folder = dropped.remove(at).1;
    if !contain::unmoved(&folder) {
        return Err(format!("{} changed after it was dropped; drop it again", folder.display()));
    }
    Ok(folder)
}

/// Kinds of file that run code when Windows opens them. Opening one from a notebook would run whatever a synced or
/// downloaded folder put there, so Hivemind shows it in Explorer instead (Claude's review of 32fd236, C1).
const RUNS_CODE: &[&str] = &[
    "exe", "com", "scr", "pif", "cpl", "msi", "msp", "msix", "msixbundle", "appx", "appxbundle", "appinstaller", "application", "appref-ms", "bat", "cmd",
    "ps1", "psm1", "psd1", "ps1xml", "psc1", "vbs", "vbe", "js", "jse", "wsf", "wsh", "ws", "hta", "jar", "lnk", "url", "website", "reg", "inf", "scf",
    "msc", "gadget", "chm", "settingcontent-ms", "library-ms", "search-ms", "searchconnector-ms", "diagcab", "xll", "iqy", "slk", "py", "pyw", "sh",
];

/// Kinds macOS runs or installs when it opens them (MACOS-1C). Bundles (`.app`, `.pkg`, `.workflow`, `.action`) are
/// folders, which `open` launches as well.
const RUNS_CODE_MAC: &[&str] = &[
    "app", "pkg", "mpkg", "dmg", "command", "tool", "workflow", "action", "scpt", "scptd", "applescript", "terminal", "webloc", "inetloc",
    "zsh", "bash", "csh", "ksh", "fish", "pl", "rb", "osax", "prefpane", "kext", "plugin", "bundle", "framework",
];

/// Why Hivemind will not open `path` with its associated program, or None.
fn refuse_to_run(path: &Path) -> Option<String> {
    let ext = path.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
    let mac = cfg!(target_os = "macos");
    if !runs_code(&ext, path.is_dir(), executable(path), mac) && !(!path.is_dir() && dangerous_to_windows(&ext)) && !(mac && finder_alias(path)) {
        return None;
    }
    let show = if cfg!(target_os = "macos") { "Show in Finder" } else { "Show in Explorer" };
    Some(format!("{} is a program or script, so Hivemind does not open it; use {show}", path.file_name().unwrap_or_default().to_string_lossy()))
}

/// Whether opening a file or folder with this extension would run code: a Windows program or script, on macOS (`mac`)
/// also a macOS one or a bundle folder, or a file marked executable (Unix).
fn runs_code(ext: &str, is_dir: bool, executable: bool, mac: bool) -> bool {
    if is_dir {
        return mac && RUNS_CODE_MAC.contains(&ext);
    }
    executable || RUNS_CODE.contains(&ext) || (mac && RUNS_CODE_MAC.contains(&ext))
}

/// Whether `path` is a Finder alias: a bookmark file (`book....mark`) that `open` follows to its original, which may be a
/// program.
fn finder_alias(path: &Path) -> bool {
    use std::io::Read;
    let mut head = [0u8; 16];
    std::fs::File::open(path).and_then(|mut f| f.read_exact(&mut head)).is_ok() && &head[..4] == b"book" && &head[8..12] == b"mark"
}

/// Whether a Unix file has an execute bit set; false on Windows and for folders.
fn executable(path: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(path) {
            return meta.is_file() && meta.permissions().mode() & 0o111 != 0;
        }
    }
    let _ = path;
    false
}

/// What Windows itself counts as dangerous to open (the list behind its download warnings).
#[cfg(windows)]
fn dangerous_to_windows(ext: &str) -> bool {
    if ext.is_empty() {
        return false;
    }
    let wide: Vec<u16> = format!(".{ext}").encode_utf16().chain(std::iter::once(0)).collect();
    // SAFETY: a NUL-terminated wide string that lives until the call returns.
    unsafe { windows_sys::Win32::UI::Shell::AssocIsDangerous(wide.as_ptr()) != 0 }
}

#[cfg(not(windows))]
fn dangerous_to_windows(_ext: &str) -> bool {
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> PathBuf {
        let dir = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("hm-studio-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn a_file_inside_a_notebook_opens_as_its_page_and_any_other_gets_a_grant() {
        let base = temp_dir();
        std::fs::create_dir_all(base.join("nb/Sub")).unwrap();
        std::fs::create_dir_all(base.join("nb/.git")).unwrap();
        std::fs::create_dir_all(base.join("other")).unwrap();
        for f in ["nb/Sub/Page.md", "nb/.git/config", "other/run.log"] {
            std::fs::write(base.join(f), "x").unwrap();
        }
        let registry = notebooks::Registry::new(base.join("app/notebooks.json"));
        let notebook = registry.add(&base.join("nb"), None, "t").unwrap();
        let grants = crate::opens::Grants::new(base.join("app/open-files.json"));
        assert_eq!(ref_in(&registry, &grants, &base.join("nb/Sub/Page.md"), "t").unwrap(), OpenRef { notebook: notebook.id.clone(), path: "Sub/Page.md".into() });
        let log = ref_in(&registry, &grants, &base.join("other/run.log"), "t").unwrap();
        assert!(log.notebook.starts_with(LOOSE) && log.path == "run.log");
        assert_eq!(grants.get(&log.notebook[1..]).unwrap().path, crate::folders::plain(&base.join("other/run.log")));
        // A hidden file of a notebook is not a page; the user chose it, so it opens as a loose file.
        assert!(ref_in(&registry, &grants, &base.join("nb/.git/config"), "t").unwrap().notebook.starts_with(LOOSE));
        assert!(ref_in(&registry, &grants, &base.join("nb/Sub"), "t").is_err(), "a folder is not opened");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn nothing_is_put_back_through_a_moved_folder_and_a_dropped_folder_must_stay_put() {   // Codex review of 52051c8, P1 and P2
        let junction = |link: &Path, target: &Path| {
            let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(link).arg(target).output().unwrap();
            assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        };
        let base = temp_dir();
        std::fs::create_dir_all(base.join("docs")).unwrap();
        std::fs::write(base.join("docs/a.txt"), "a").unwrap();
        let grants = crate::opens::Grants::new(base.join("open-files.json"));
        let grant = grants.add(&base.join("docs/a.txt"), "t").unwrap();
        // The folder replaced by a junction to one holding an interrupted save of the same name.
        std::fs::create_dir_all(base.join("elsewhere")).unwrap();
        let aside = files::atomic::beside(&base.join("elsewhere/a.txt"), "old-").unwrap();
        std::fs::write(&aside, "theirs").unwrap();
        std::fs::rename(base.join("docs"), base.join("docs-old")).unwrap();
        junction(&base.join("docs"), &base.join("elsewhere"));
        assert!(loose_in(&grants, &Protected::new(None), &grant.id, "a.txt").unwrap_err().contains("link"));
        assert!(aside.exists() && !base.join("elsewhere/a.txt").exists(), "nothing was put back in the other folder");
        std::fs::remove_dir(base.join("docs")).unwrap();
        // A dropped folder that became a junction before the user confirmed.
        let list = std::sync::Mutex::new(vec![("t1".to_string(), PathBuf::from(crate::folders::plain(&base.join("docs-old"))), std::time::Instant::now())]);
        std::fs::rename(base.join("docs-old"), base.join("docs-moved")).unwrap();
        junction(&base.join("docs-old"), &base.join("elsewhere"));
        assert!(take_dropped(&list, "t1").unwrap_err().contains("changed"));
        std::fs::remove_dir(base.join("docs-old")).unwrap();
        let list = std::sync::Mutex::new(vec![("t2".to_string(), PathBuf::from(crate::folders::plain(&base.join("docs-moved"))), std::time::Instant::now())]);
        assert!(take_dropped(&list, "t2").is_ok());
        assert!(take_dropped(&list, "t2").is_err(), "a token is taken once");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_loose_file_in_a_reserved_folder_is_read_only() {   // Codex re-review of fa08348, P1
        let base = temp_dir();
        std::fs::create_dir_all(base.join(".git")).unwrap();
        std::fs::write(base.join(".git/config"), "[core]\n").unwrap();
        let grants = crate::opens::Grants::new(base.join("open-files.json"));
        let grant = grants.add(&base.join(".git").join("config"), "t").unwrap();
        let (_, locked) = loose_in(&grants, &Protected::new(None), &grant.id, "config").unwrap();
        assert!(locked.unwrap().contains(".git folder"));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_page_reopens_in_every_editable_encoding_and_keeps_its_stamp() {   // NS-6A
        let base = temp_dir();
        std::fs::create_dir_all(base.join("nb")).unwrap();
        let (root, open) = (base.join("nb"), Protected::new(None));
        let samples = [
            ("UTF-8", "Caf\u{e9} cr\u{e8}me\r\nl\u{e0}\r\n"),
            ("UTF-16LE", "Caf\u{e9}\r\nl\u{e0}\r\n"),
            ("UTF-16BE", "Caf\u{e9}\r\nl\u{e0}\r\n"),
            ("windows-1252", "Caf\u{e9} \u{20ac}\r\nl\u{e0}\r\n"),
            ("ISO-8859-2", "Za\u{17c}\u{f3}\u{142}\u{107}\r\nx\r\n"),
            ("windows-1250", "P\u{159}\u{ed}li\u{161} \u{17e}lu\u{165}ou\u{10d}k\u{fd}\r\nx\r\n"),
            ("windows-1251", "\u{421}\u{44a}\u{435}\u{448}\u{44c}\r\nx\r\n"),
            ("KOI8-R", "\u{421}\u{44a}\u{435}\u{448}\u{44c}\r\nx\r\n"),
            ("windows-1253", "\u{3be}\u{3b5}\u{3c3}\r\nx\r\n"),
            ("Shift_JIS", "\u{3044}\u{308d}\u{306f}\r\nx\r\n"),
            ("EUC-JP", "\u{3044}\u{308d}\u{306f}\r\nx\r\n"),
            ("GBK", "\u{6211}\u{80fd}\u{541e}\r\nx\r\n"),
            ("Big5", "\u{6211}\u{80fd}\u{541e}\r\nx\r\n"),
            ("EUC-KR", "\u{b2e4}\u{b78c}\u{c950}\r\nx\r\n"),
        ];
        assert_eq!(samples.len(), files::encoding::EDITABLE.len(), "every editable encoding has a case here");
        for (name, text) in samples {
            let bytes = files::encoding::encode(text, name, false).unwrap();
            std::fs::write(root.join("a.txt"), &bytes).unwrap();
            let detected = read_page(&root, &open, "a.txt", None).unwrap();
            let again = read_page(&root, &open, "a.txt", Some(name)).unwrap();
            assert_eq!(again.read_only, None, "{name}");
            assert_eq!(again.text, text.replace("\r\n", "\n"), "{name}");
            assert_eq!((again.format.encoding.as_str(), again.format.eol, again.format.bom), (files::encoding::editable(name).unwrap().name(), files::Eol::Crlf, false), "{name}");
            // The bytes are the same, so a page opened with the detected encoding keeps its save precondition.
            assert_eq!(again.stamp.sha256, detected.stamp.sha256, "{name}");
            // And saving it with no edits writes the same bytes.
            assert_eq!(files::encode(&again.text, &again.format).unwrap(), bytes, "{name}");
        }
        // Another encoding gives other text, and an unlisted one is refused.
        std::fs::write(root.join("a.txt"), files::encoding::encode("caf\u{e9}\n", "windows-1252", false).unwrap()).unwrap();
        assert_eq!(read_page(&root, &open, "a.txt", Some("windows-1251")).unwrap().text, "caf\u{439}\n");
        assert!(read_page(&root, &open, "a.txt", Some("ISO-2022-JP")).unwrap_err().contains("cannot reopen"));
        // A byte order mark of the chosen encoding is kept in the format.
        std::fs::write(root.join("b.txt"), files::encoding::encode("x\n", "UTF-16LE", true).unwrap()).unwrap();
        let bom = read_page(&root, &open, "b.txt", Some("UTF-16LE")).unwrap();
        assert!(bom.format.bom && bom.text == "x\n");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_reopen_reaches_only_the_files_a_read_reaches() {   // NS-6A
        let base = temp_dir();
        std::fs::create_dir_all(base.join("nb/.hivemind")).unwrap();
        std::fs::create_dir_all(base.join("outside")).unwrap();
        std::fs::write(base.join("nb/ok.txt"), "caf\u{e9}").unwrap();
        std::fs::write(base.join("nb/.hivemind/notebook.json"), "{}").unwrap();
        std::fs::write(base.join("outside/secret.txt"), "secret").unwrap();
        let (root, open) = (base.join("nb"), Protected::new(None));
        assert!(read_page(&root, &open, "ok.txt", Some("windows-1252")).is_ok());
        for refused in ["../outside/secret.txt", ".hivemind/notebook.json", "C:/Windows/win.ini", "ok.txt/../../outside/secret.txt", "con.txt", "a\\b.txt"] {
            assert!(read_page(&root, &open, refused, Some("windows-1252")).is_err(), "{refused} must be refused");
            assert!(read_page(&root, &open, refused, None).is_err(), "{refused} is refused by a plain read too");
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_loose_file_reopens_through_its_grant_and_a_protected_one_stays_read_only() {   // NS-6A
        let base = temp_dir();
        std::fs::create_dir_all(base.join(".git")).unwrap();
        std::fs::write(base.join("note.txt"), files::encoding::encode("caf\u{e9}\n", "windows-1252", false).unwrap()).unwrap();
        std::fs::write(base.join(".git/config"), "[core]\n").unwrap();
        let grants = crate::opens::Grants::new(base.join("open-files.json"));
        let open = Protected::new(None);
        let grant = grants.add(&base.join("note.txt"), "t").unwrap();
        let (full, locked) = loose_in(&grants, &open, &grant.id, "note.txt").unwrap();
        let loaded = read_loose(&full, locked, Some("windows-1252")).unwrap();
        assert_eq!((loaded.text.as_str(), loaded.read_only.clone()), ("caf\u{e9}\n", None));
        // A grant names exactly its file: another name is refused before anything is read.
        assert!(loose_in(&grants, &open, &grant.id, "other.txt").is_err());
        assert!(loose_in(&grants, &open, "0000000000000000", "note.txt").is_err());
        // A loose file in a reserved folder reopens, but only to look at it.
        let locked_grant = grants.add(&base.join(".git").join("config"), "t").unwrap();
        let (full, locked) = loose_in(&grants, &open, &locked_grant.id, "config").unwrap();
        let shown = read_loose(&full, locked, Some("UTF-8")).unwrap();
        assert!(shown.read_only.unwrap().contains(".git folder") && !shown.convertible && !shown.choose_eol);
        std::fs::remove_dir_all(&base).unwrap();
    }

    fn page_draft(path: &str) -> serde_json::Value {
        serde_json::json!({ "key": crate::drafts::file_key("nb-1", path), "kind": "file", "target": { "notebook": "nb-1", "path": path }, "mine": path })
    }

    #[test]
    fn a_rename_moves_drafts_with_the_page_and_never_onto_a_kept_draft() {   // Codex final review of a34fafd, T1 and W1b
        let base = temp_dir();
        let (root, drafts) = (base.join("nb"), base.join("drafts"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("A.md"), "a").unwrap();
        let open = Protected::new(None);
        crate::drafts::put(&drafts, &crate::drafts::file_key("nb-1", "A.md"), &page_draft("A.md")).unwrap();
        // B.md is gone from disk, but its unsaved edits are kept as a draft.
        crate::drafts::put(&drafts, &crate::drafts::file_key("nb-1", "B.md"), &page_draft("B.md")).unwrap();
        assert!(rename_in(&root, &open, &drafts, "nb-1", "A.md", "B.md").unwrap_err().contains("draft"));
        assert!(root.join("A.md").is_file() && !root.join("B.md").exists());
        assert_eq!(crate::drafts::get(&drafts, &crate::drafts::file_key("nb-1", "B.md")).unwrap().unwrap()["mine"], "B.md");
        // Drafts that cannot follow keep the page where it is.
        crate::drafts::delete(&drafts, &crate::drafts::file_key("nb-1", "B.md")).unwrap();
        let blocker = drafts.join(format!("{}.json", crate::drafts::file_key("nb-1", "C.md")));
        std::fs::create_dir_all(&blocker).unwrap();
        assert!(rename_in(&root, &open, &drafts, "nb-1", "A.md", "C.md").unwrap_err().contains("nothing moved"));
        assert!(root.join("A.md").is_file() && !root.join("C.md").exists());
        std::fs::remove_dir(&blocker).unwrap();
        // A move that works takes the draft along.
        rename_in(&root, &open, &drafts, "nb-1", "A.md", "B.md").unwrap();
        assert!(root.join("B.md").is_file());
        assert_eq!(crate::drafts::get(&drafts, &crate::drafts::file_key("nb-1", "A.md")).unwrap(), None);
        assert_eq!(crate::drafts::get(&drafts, &crate::drafts::file_key("nb-1", "B.md")).unwrap().unwrap()["target"]["path"], "B.md");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_folder_moves_into_a_sibling_whose_name_differs_only_in_case_where_that_is_another_folder() {   // Codex final review of a34fafd, W1c
        let base = temp_dir();
        let (root, drafts, open) = (base.join("nb"), base.join("drafts"), Protected::new(None));
        std::fs::create_dir_all(root.join("Area")).unwrap();
        std::fs::write(root.join("Area/x.md"), "x").unwrap();
        // In a case-insensitive folder, area/Sub is inside Area.
        assert!(rename_in(&root, &open, &drafts, "nb-1", "Area", "area/Sub/Area").unwrap_err().contains("into itself"));
        // fsutil sets case sensitivity only on an empty folder, and exits 0 when it could not.
        let root = base.join("cs");
        std::fs::create_dir_all(&root).unwrap();
        std::process::Command::new("fsutil").args(["file", "setCaseSensitiveInfo"]).arg(&root).arg("enable").output().unwrap();
        std::fs::create_dir_all(root.join("Area")).unwrap();
        std::fs::write(root.join("Area/x.md"), "x").unwrap();
        std::fs::create_dir_all(root.join("area")).unwrap();
        assert_eq!(std::fs::read_dir(&root).unwrap().count(), 2, "fsutil could not make a case-sensitive folder");
        rename_in(&root, &open, &drafts, "nb-1", "Area", "area/Area").unwrap();
        assert!(root.join("area/Area/x.md").is_file());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_case_only_rename_keeps_a_loose_files_grant_and_tab() {   // Codex re-review of fa08348, N5
        let base = temp_dir();
        std::fs::write(base.join("note.txt"), "x").unwrap();
        let registry = notebooks::Registry::new(base.join("app/notebooks.json"));
        let grants = crate::opens::Grants::new(base.join("app/open-files.json"));
        let first = ref_in(&registry, &grants, &base.join("note.txt"), "t").unwrap();
        std::fs::rename(base.join("note.txt"), base.join("Note.txt")).unwrap();
        let again = ref_in(&registry, &grants, &base.join("Note.txt"), "t").unwrap();
        assert_eq!(again, first, "the same grant and name, so the same tab and draft");
        assert_eq!(grants.list().len(), 1);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn two_files_differing_only_in_case_get_their_own_grants() {   // Codex review of 52051c8, W1
        let base = temp_dir();
        let made = std::process::Command::new("fsutil").args(["file", "setCaseSensitiveInfo"]).arg(&base).arg("enable").output().unwrap();
        assert!(made.status.success(), "fsutil could not make a case-sensitive folder: {}", String::from_utf8_lossy(&made.stdout));
        std::fs::write(base.join("A.txt"), "same").unwrap();
        std::fs::write(base.join("a.txt"), "same").unwrap();
        let registry = notebooks::Registry::new(base.join("app/notebooks.json"));
        let grants = crate::opens::Grants::new(base.join("app/open-files.json"));
        let upper = ref_in(&registry, &grants, &base.join("A.txt"), "t").unwrap();
        let lower = ref_in(&registry, &grants, &base.join("a.txt"), "t").unwrap();
        assert_ne!(upper.notebook, lower.notebook);
        assert_eq!(grants.list().len(), 2);
        // Reopening the same file gives the same grant.
        assert_eq!(ref_in(&registry, &grants, &base.join("A.txt"), "t").unwrap(), upper);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_loose_file_reaches_only_its_own_file_and_one_in_a_protected_place_is_read_only() {
        let base = temp_dir();
        std::fs::create_dir_all(base.join("docs")).unwrap();
        std::fs::write(base.join("docs/a.txt"), "a").unwrap();
        let grants = crate::opens::Grants::new(base.join("open-files.json"));
        let grant = grants.add(&base.join("docs/a.txt"), "t").unwrap();
        let open = Protected::new(None);
        let (full, locked) = loose_in(&grants, &open, &grant.id, "A.TXT").unwrap();
        assert_eq!(full, PathBuf::from(crate::folders::plain(&base.join("docs/a.txt"))));
        assert_eq!(locked, None);
        assert!(loose_in(&grants, &open, &grant.id, "b.txt").is_err(), "another name in the same folder");
        assert!(loose_in(&grants, &open, "0000000000000000", "a.txt").is_err(), "an unknown grant");
        // Deleted: still its own path, so a save answers Gone instead of failing.
        std::fs::remove_file(base.join("docs/a.txt")).unwrap();
        let (gone, _) = loose_in(&grants, &open, &grant.id, "a.txt").unwrap();
        let pre = Stamp { sha256: String::new(), size: 1, mtime_ms: 0 };
        let format = FileFormat { encoding: "UTF-8".into(), bom: false, eol: files::Eol::Lf, confidence: Default::default() };
        assert!(matches!(files::save(&gone, "a", &pre, &format, false).unwrap(), SaveOutcome::Gone));
        std::fs::write(base.join("docs/a.txt"), "a").unwrap();
        // Inside the store: readable, never writable.
        let store = Protected::new(Some(&base.join("docs")));
        assert!(loose_in(&grants, &store, &grant.id, "a.txt").unwrap().1.unwrap().contains("Living Memory store"));
        // Its folder replaced by a junction to another folder holding the same name.
        std::fs::create_dir_all(base.join("elsewhere")).unwrap();
        std::fs::write(base.join("elsewhere/a.txt"), "other").unwrap();
        std::fs::rename(base.join("docs"), base.join("docs-old")).unwrap();
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(base.join("docs")).arg(base.join("elsewhere")).output().unwrap();
        assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        assert!(loose_in(&grants, &open, &grant.id, "a.txt").unwrap_err().contains("link"));
        std::fs::remove_dir(base.join("docs")).unwrap();
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_notebook_folder_is_found_by_its_own_spelling_and_survives_a_case_only_rename() {
        let scratch = || {
            let dir = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("hm-studio-{}", uuid::Uuid::new_v4()));
            std::fs::create_dir_all(&dir).unwrap();
            dir
        };
        let register = |dir: &Path| Notebook { id: "nb-00000001".into(), path: crate::folders::plain(&std::fs::canonicalize(dir).unwrap()), title: "Notes".into(), ..Default::default() };
        // A case-sensitive parent with two spellings: the registered one is found, and once it is gone the other
        // spelling is not taken for it.
        let sensitive = scratch();
        let made = std::process::Command::new("fsutil").args(["file", "setCaseSensitiveInfo"]).arg(&sensitive).arg("enable").output().unwrap();
        assert!(made.status.success(), "fsutil could not make a case-sensitive folder: {}", String::from_utf8_lossy(&made.stdout));
        std::fs::create_dir(sensitive.join("Notes")).unwrap();
        std::fs::create_dir(sensitive.join("notes")).unwrap();
        let notebook = register(&sensitive.join("Notes"));
        assert_eq!(unmoved(&notebook).unwrap(), PathBuf::from(&notebook.path));
        std::fs::remove_dir(sensitive.join("Notes")).unwrap();
        assert!(unmoved(&notebook).is_err(), "the other spelling is another folder");
        // A junction put in its place that leads to the other spelling is refused too.
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(sensitive.join("Notes")).arg(sensitive.join("notes")).output().unwrap();
        assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        assert!(unmoved(&notebook).unwrap_err().contains("link"));
        // An ordinary folder renamed by case only is the same notebook.
        let ordinary = scratch();
        std::fs::create_dir(ordinary.join("Notes")).unwrap();
        let notebook = register(&ordinary.join("Notes"));
        std::fs::rename(ordinary.join("Notes"), ordinary.join("NOTES")).unwrap();
        assert!(unmoved(&notebook).is_ok());
        std::fs::remove_dir_all(&sensitive).unwrap();
        std::fs::remove_dir_all(&ordinary).unwrap();
    }

    /// PATH-1: a registered folder replaced by a junction while Hivemind was closed is neither indexed nor watched at
    /// startup, and the rows it had are dropped; a folder that is still the one registered is indexed as before.
    #[cfg(windows)]
    #[test]
    fn a_notebook_folder_replaced_by_a_junction_while_closed_is_not_indexed() {
        use crate::notes_index::{query, Index};
        let base = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("hm-studio-{}", uuid::Uuid::new_v4()));
        let (good, swapped, outside) = (base.join("good"), base.join("swapped"), base.join("outside"));
        for (folder, page, text) in [(&good, "Good.md", "# Good\nshared words"), (&swapped, "Mine.md", "# Mine\nshared words"), (&outside, "Secret.md", "# Secret\nshared words")] {
            std::fs::create_dir_all(folder).unwrap();
            std::fs::write(folder.join(page), text).unwrap();
        }
        let register = |id: &str, dir: &Path| Notebook { id: id.into(), path: crate::folders::plain(&std::fs::canonicalize(dir).unwrap()), title: id.into(), ..Default::default() };
        let notebooks = vec![register("nb-good", &good), register("nb-swapped", &swapped)];
        let protected = Protected::new(None);
        let index = Index::start(&base.join("data"), std::sync::Arc::new(|_| {}));
        let listed = |index: &Index| -> Vec<String> {
            index.flush();
            index.read(|c| query::pages(c, None)).unwrap().into_iter().map(|p| format!("{}:{}", p.notebook, p.path)).collect()
        };
        // The app ran before: both folders were indexed.
        index.sync(trusted(notebooks.clone(), &protected));
        assert_eq!(listed(&index), ["nb-good:Good.md", "nb-swapped:Mine.md"]);
        // While it was closed, the second folder was moved away and a junction to another folder put in its place.
        std::fs::rename(&swapped, base.join("swapped-old")).unwrap();
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(&swapped).arg(&outside).output().unwrap();
        assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        let roots = trusted(notebooks.clone(), &protected);
        assert_eq!(roots.iter().map(|r| r.id.as_str()).collect::<Vec<_>>(), ["nb-good"]);
        // The startup sync: the replaced folder's rows go and the junction's target is not read.
        index.sync(roots);
        assert_eq!(listed(&index), ["nb-good:Good.md"]);
        std::fs::remove_dir(&swapped).unwrap();
        drop(index);
        for _ in 0..100 {
            if std::fs::remove_dir_all(&base).is_ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        panic!("could not remove {}", base.display());
    }

    #[test]
    fn hidden_parts_are_never_named() {
        assert!(visible("Projects/Page.md").is_ok());
        for bad in [".obsidian/app.json", ".git/config", ".hivemind/notebook.json", "a/.hidden/b.md", "../x.md", ""] {
            assert!(visible(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_obsidian_settings_read_reaches_only_the_named_files() {   // NS-7A, NS-9A
        let base = temp_dir();
        let root = base.join("vault");
        std::fs::create_dir_all(root.join(".obsidian")).unwrap();
        std::fs::write(root.join(".obsidian/daily-notes.json"), "\u{feff}{\"folder\":\"Daily\",\"format\":\"YYYY/MM/DD\",\"template\":\"Templates/Day\"}").unwrap();
        std::fs::write(root.join(".obsidian/templates.json"), "{\"folder\":\"Templates\"}").unwrap();
        std::fs::write(root.join(".obsidian/app.json"), "\u{feff}{\"attachmentFolderPath\":\"assets\"}").unwrap();
        std::fs::write(root.join(".obsidian/workspace.json"), "{}").unwrap();
        assert_eq!(read_obsidian_setting(&root, "periodic-notes.json").unwrap(), None);
        std::fs::create_dir_all(root.join(".obsidian/plugins/periodic-notes")).unwrap();
        std::fs::write(root.join(".obsidian/plugins/periodic-notes/data.json"), "{\"weekly\":{\"format\":\"gggg-[W]ww\",\"enabled\":true}}").unwrap();
        assert_eq!(read_obsidian_setting(&root, "periodic-notes.json").unwrap().unwrap()["weekly"]["format"], "gggg-[W]ww");
        assert_eq!(read_obsidian_setting(&root, "calendar.json").unwrap(), None);
        std::fs::create_dir_all(root.join(".obsidian/plugins/calendar")).unwrap();
        std::fs::write(root.join(".obsidian/plugins/calendar/data.json"), "{\"weekStart\":\"monday\"}").unwrap();
        assert_eq!(read_obsidian_setting(&root, "calendar.json").unwrap().unwrap()["weekStart"], "monday");
        assert_eq!(read_obsidian_setting(&root, "types.json").unwrap(), None);
        std::fs::write(root.join(".obsidian/types.json"), "{\"types\":{\"year\":\"number\"}}").unwrap();
        assert_eq!(read_obsidian_setting(&root, "types.json").unwrap().unwrap()["types"]["year"], "number");
        assert_eq!(read_obsidian_setting(&root, "templater.json").unwrap(), None);
        std::fs::create_dir_all(root.join(".obsidian/plugins/templater-obsidian")).unwrap();
        std::fs::write(root.join(".obsidian/plugins/templater-obsidian/data.json"), "{\"folder_templates\":[{\"folder\":\"Projects\",\"template\":\"Templates/Project.md\"}]}").unwrap();
        assert_eq!(read_obsidian_setting(&root, "templater.json").unwrap().unwrap()["folder_templates"][0]["folder"], "Projects");
        assert_eq!(read_obsidian_setting(&root, "daily-notes.json").unwrap().unwrap()["format"], "YYYY/MM/DD");
        assert_eq!(read_obsidian_setting(&root, "templates.json").unwrap().unwrap()["folder"], "Templates");
        assert_eq!(read_obsidian_setting(&root, "app.json").unwrap().unwrap()["attachmentFolderPath"], "assets");
        // Anything else under .obsidian, or elsewhere, is refused whatever it is called.
        for refused in ["workspace.json", "App.json", "app.json.bak", "core-plugins.json", "../daily-notes.json", "x/../daily-notes.json", "daily-notes.json.bak", "Daily-Notes.json", "daily-notes.json ", "", ".obsidian/templates.json", "plugins/x/data.json"] {
            let why = read_obsidian_setting(&root, refused).unwrap_err();
            assert!(why.contains("reads only"), "{refused}: {why}");
        }
        // A missing file is no setting, a damaged or oversize one is an error.
        std::fs::remove_file(root.join(".obsidian/templates.json")).unwrap();
        assert_eq!(read_obsidian_setting(&root, "templates.json").unwrap(), None);
        std::fs::write(root.join(".obsidian/templates.json"), "{not json").unwrap();
        assert!(read_obsidian_setting(&root, "templates.json").unwrap_err().contains("not valid JSON"));
        std::fs::write(root.join(".obsidian/templates.json"), format!("{{\"folder\":\"{}\"}}", "a".repeat(OBSIDIAN_MAX as usize))).unwrap();
        assert!(read_obsidian_setting(&root, "templates.json").unwrap_err().contains("larger than"));
        // No .obsidian folder at all.
        std::fs::create_dir_all(base.join("plain")).unwrap();
        assert_eq!(read_obsidian_setting(&base.join("plain"), "daily-notes.json").unwrap(), None);
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// NS-7A: a `.obsidian` folder that is a junction to another folder, or a file that is a link, is never followed.
    #[cfg(windows)]
    #[test]
    fn the_obsidian_settings_read_never_follows_a_link_out() {
        let base = temp_dir();
        let (root, outside) = (base.join("vault"), base.join("outside"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("daily-notes.json"), "{\"folder\":\"Elsewhere\"}").unwrap();
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(root.join(".obsidian")).arg(&outside).output().unwrap();
        assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        let why = read_obsidian_setting(&root, "daily-notes.json").unwrap_err();
        assert!(why.contains("link or junction"), "{why}");
        std::fs::remove_dir(root.join(".obsidian")).unwrap();
        // A real .obsidian folder whose file is a link to a file outside (a symbolic link needs a privilege, so it is skipped
        // where the user may not make one).
        std::fs::create_dir_all(root.join(".obsidian")).unwrap();
        if std::os::windows::fs::symlink_file(outside.join("daily-notes.json"), root.join(".obsidian/daily-notes.json")).is_ok() {
            assert!(read_obsidian_setting(&root, "daily-notes.json").is_err());
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// NS-9A: a notebook is a vault when `.obsidian` is a real folder; its values are Obsidian's, with its defaults.
    #[test]
    fn a_vault_is_found_by_its_obsidian_folder_and_read_with_obsidians_defaults() {
        let base = temp_dir();
        let (plain, vault) = (base.join("plain"), base.join("vault"));
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::create_dir_all(vault.join(".obsidian")).unwrap();
        assert_eq!(vault_info(&plain), VaultInfo::default());
        assert!(!vault_info(&plain).vault);
        // A vault with no app.json: the root for attachments, wiki links, shortest paths.
        assert_eq!(vault_info(&vault), bare_defaults());
        std::fs::write(
            vault.join(".obsidian/app.json"),
            "\u{feff}{\"attachmentFolderPath\":\"./assets\",\"newLinkFormat\":\"relative\",\"useMarkdownLinks\":true,\"alwaysUpdateLinks\":true,\"other\":1}",
        )
        .unwrap();
        std::fs::write(vault.join(".obsidian/daily-notes.json"), "{}").unwrap();
        let info = vault_info(&vault);
        assert_eq!(info, VaultInfo {
            vault: true, attachment_folder_path: "./assets".into(), new_link_format: "relative".into(), use_markdown_links: true, always_update_links: true,
            daily_notes: true, templates: false,
        });
        // Empty, unknown and mistyped values fall back to the defaults, and a damaged file is no settings at all.
        std::fs::write(vault.join(".obsidian/app.json"), "{\"attachmentFolderPath\":\"\",\"newLinkFormat\":\"nearest\",\"useMarkdownLinks\":\"yes\"}").unwrap();
        assert_eq!(vault_info(&vault), VaultInfo { daily_notes: true, ..bare_defaults() });
        std::fs::write(vault.join(".obsidian/app.json"), "{not json").unwrap();
        assert_eq!(vault_info(&vault), VaultInfo { daily_notes: true, ..bare_defaults() });
        std::fs::remove_dir_all(&base).unwrap();
    }

    fn bare_defaults() -> VaultInfo {
        VaultInfo { vault: true, attachment_folder_path: "/".into(), new_link_format: "shortest".into(), ..Default::default() }
    }

    /// NS-9A: a `.obsidian` that is a junction (or a file) does not make a vault, and its app.json is not read.
    #[cfg(windows)]
    #[test]
    fn a_junctioned_obsidian_folder_is_not_a_vault() {
        let base = temp_dir();
        let (root, outside) = (base.join("nb"), base.join("outside"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("app.json"), "{\"attachmentFolderPath\":\"elsewhere\"}").unwrap();
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(root.join(".obsidian")).arg(&outside).output().unwrap();
        assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        assert!(!is_vault(&root));
        assert_eq!(vault_info(&root), VaultInfo::default());
        assert_eq!(attachment_setting(&root, &serde_json::json!({})), None);
        std::fs::remove_dir(root.join(".obsidian")).unwrap();
        std::fs::write(root.join(".obsidian"), "a file").unwrap();
        assert!(!is_vault(&root));
        std::fs::remove_dir_all(&base).unwrap();
    }

    /// NS-9A: the attachments folder is the notebook's own setting, else the vault's, else the default.
    #[test]
    fn the_attachments_folder_is_the_sidecars_then_the_vaults_then_the_default() {
        let base = temp_dir();
        let (plain, vault) = (base.join("plain"), base.join("vault"));
        std::fs::create_dir_all(&plain).unwrap();
        std::fs::create_dir_all(vault.join(".obsidian")).unwrap();
        let folder = |root: &Path, meta: Value, page: &str| crate::attach::folder_for(attachment_setting(root, &meta).as_deref(), page);
        let none = serde_json::json!({});
        let sidecar = serde_json::json!({ "attachments": "Pics" });
        // Not a vault: unchanged.
        assert_eq!(folder(&plain, none.clone(), "A/Page.md").unwrap(), "attachments");
        assert_eq!(folder(&plain, sidecar.clone(), "A/Page.md").unwrap(), "Pics");
        // A vault with no app.json, or no key, or an empty one: the root, as in Obsidian.
        assert_eq!(folder(&vault, none.clone(), "A/Page.md").unwrap(), "");
        std::fs::write(vault.join(".obsidian/app.json"), "{}").unwrap();
        assert_eq!(folder(&vault, none.clone(), "A/Page.md").unwrap(), "");
        std::fs::write(vault.join(".obsidian/app.json"), "{\"attachmentFolderPath\":\"\"}").unwrap();
        assert_eq!(folder(&vault, none.clone(), "A/Page.md").unwrap(), "");
        // The vault's values: a folder, the page's own folder, a folder inside it.
        for (value, page, want) in [("assets", "A/Page.md", "assets"), ("/", "A/Page.md", ""), ("./", "A/Page.md", "A"), ("./img", "A/B/Page.md", "A/B/img")] {
            std::fs::write(vault.join(".obsidian/app.json"), format!("{{\"attachmentFolderPath\":\"{value}\"}}")).unwrap();
            assert_eq!(folder(&vault, none.clone(), page).unwrap(), want, "{value}");
            // A sidecar value still wins, and a blank one is no value.
            assert_eq!(folder(&vault, sidecar.clone(), page).unwrap(), "Pics", "{value}");
            assert_eq!(folder(&vault, serde_json::json!({ "attachments": "  " }), page).unwrap(), want, "{value}");
        }
        // `..` never counts, from a vault either.
        std::fs::write(vault.join(".obsidian/app.json"), "{\"attachmentFolderPath\":\"../outside\"}").unwrap();
        assert!(folder(&vault, none, "Page.md").is_err());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn a_link_to_a_hidden_folder_is_hidden_too() {
        let root = std::fs::canonicalize(std::env::temp_dir()).unwrap().join(format!("hm-studio-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(root.join(".obsidian")).unwrap();
        std::fs::write(root.join(".obsidian/app.json"), "{}").unwrap();
        let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(root.join("cfg")).arg(root.join(".obsidian")).output().unwrap();
        assert!(made.status.success(), "mklink /J needs no admin rights: {}", String::from_utf8_lossy(&made.stderr));
        let protected = Protected::new(None);
        assert!(inside(&root, &protected, "cfg/app.json", false).unwrap_err().contains("hidden"), "read through the link");
        assert!(inside(&root, &protected, "cfg/app.json", true).is_err(), "write through the link");
        std::fs::write(root.join("Page.md"), "x").unwrap();
        assert!(inside(&root, &Protected::new(None), "Page.md", true).is_ok());
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn programs_and_scripts_are_not_opened() {
        for name in ["setup.exe", "run.CMD", "x.ps1", "Shortcut.lnk", "page.url", "tool.msi", "a.hta"] {
            assert!(refuse_to_run(Path::new(name)).is_some(), "{name}");
        }
        for name in ["report.pdf", "photo.png", "sheet.xlsx", "notes.docx", "README"] {
            assert!(refuse_to_run(Path::new(name)).is_none(), "{name}");
        }
    }

    #[test]
    fn macos_programs_bundles_and_executables_are_not_opened() {
        for ext in ["command", "app", "pkg", "dmg", "scpt", "webloc", "zsh"] {
            assert!(runs_code(ext, false, false, true), "{ext}");
        }
        assert!(runs_code("app", true, false, true), "an .app bundle is a folder");
        assert!(runs_code("", false, true, true), "a file marked executable");
        assert!(!runs_code("", true, false, true), "a plain folder");
        assert!(!runs_code("photos", true, false, true));
        assert!(!runs_code("pdf", false, false, true));
        // Codex F9 (772b27c): on Windows a folder named vendor.app is a folder, and a .pkg file is not a program.
        assert!(!runs_code("app", true, false, false));
        assert!(!runs_code("pkg", false, false, false));
        assert!(runs_code("exe", false, false, false));
    }

    #[test]
    fn a_finder_alias_is_recognised_by_its_header() {
        let dir = temp_dir();
        let alias = dir.join("Tool alias");
        std::fs::write(&alias, b"book\0\0\0\0mark\0\0\0\0rest").unwrap();
        let page = dir.join("bookmarks.md");
        std::fs::write(&page, b"bookmarks of mine").unwrap();
        assert!(finder_alias(&alias));
        assert!(!finder_alias(&page));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// A notebook folder with `Page.md` holding `text`, and a history folder beside it.
    fn kept_rig(text: &str) -> (PathBuf, PathBuf, PathBuf) {
        let base = temp_dir();
        let (root, hist) = (base.join("nb"), base.join("history"));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("Page.md"), text).unwrap();
        (base, root, hist)
    }

    /// Save `text` over `Page.md` as it is on disk now.
    fn save_page(root: &Path, hist: &Path, text: &str, source: &str) -> SaveOutcome {
        let loaded = files::read(&root.join("Page.md")).unwrap();
        save_in(root, &Protected::new(None), hist, "Page.md", &Change { text, pre: &loaded.stamp, format: &loaded.format, convert: false, source }).unwrap()
    }

    fn versions(hist: &Path, root: &Path) -> Vec<(String, String)> {
        let full = root.join("Page.md");
        history::list(hist, &full).into_iter().map(|e| (e.source, String::from_utf8(history::read(hist, &full, e.id).unwrap()).unwrap())).collect()
    }

    #[test]
    fn a_save_keeps_a_version_and_the_first_save_also_keeps_the_file_as_it_was() {
        let (base, root, hist) = kept_rig("original\n");
        assert!(matches!(save_page(&root, &hist, "edited\n", "you"), SaveOutcome::Saved(_)));
        assert_eq!(versions(&hist, &root), [("you".into(), "edited\n".into()), ("disk".into(), "original\n".into())]);
        save_page(&root, &hist, "edited again\n", "you");
        assert_eq!(versions(&hist, &root).len(), 3, "the disk version is kept once, at the first save");
        // A save that changes nothing adds no version.
        save_page(&root, &hist, "edited again\n", "you");
        assert_eq!(versions(&hist, &root).len(), 3);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_change_that_is_not_typing_keeps_the_file_as_it_is_before_it_writes() {
        let (base, root, hist) = kept_rig("original\n");
        save_page(&root, &hist, "mine\n", "you");
        // Another program edits the file; the link rewrite then changes it from that version.
        std::fs::write(root.join("Page.md"), "outside\n").unwrap();
        assert!(matches!(save_page(&root, &hist, "outside, links fixed\n", "links"), SaveOutcome::Saved(_)));
        let found = versions(&hist, &root);
        assert_eq!(found.iter().map(|(s, t)| (s.as_str(), t.as_str())).collect::<Vec<_>>(),
            [("links", "outside, links fixed\n"), ("disk", "outside\n"), ("you", "mine\n"), ("disk", "original\n")]);
        // A change made from a version that is no longer on disk goes stale and keeps nothing.
        let old = files::read(&root.join("Page.md")).unwrap();
        std::fs::write(root.join("Page.md"), "changed again\n").unwrap();
        let outcome = save_in(&root, &Protected::new(None), &hist, "Page.md", &Change { text: "x", pre: &old.stamp, format: &old.format, convert: false, source: "ai" }).unwrap();
        assert!(matches!(outcome, SaveOutcome::Stale { .. }));
        assert_eq!(versions(&hist, &root).len(), 4);
        // A way of saving Hivemind does not know is refused before anything is written.
        let now = files::read(&root.join("Page.md")).unwrap();
        let refused = save_in(&root, &Protected::new(None), &hist, "Page.md", &Change { text: "x", pre: &now.stamp, format: &now.format, convert: false, source: "magic" });
        assert!(refused.unwrap_err().contains("magic"));
        assert_eq!(std::fs::read_to_string(root.join("Page.md")).unwrap(), "changed again\n");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_restore_is_a_new_version_written_through_the_guard_and_history_keeps_every_old_version() {
        let (base, root, hist) = kept_rig("one\n");
        save_page(&root, &hist, "two\n", "you");
        save_page(&root, &hist, "three\n", "you");
        let full = root.join("Page.md");
        let oldest = history::list(&hist, &full).last().unwrap().clone();
        let (text, _, read_only, binary) = files::decode(&history::read(&hist, &full, oldest.id).unwrap());
        assert!((text.as_str(), read_only, binary) == ("one\n", None, false));
        save_page(&root, &hist, &text, "restore");
        assert_eq!(std::fs::read_to_string(&full).unwrap(), "one\n");
        let found = versions(&hist, &root);
        assert_eq!(found[0], ("restore".to_string(), "one\n".to_string()), "a new version, newest first");
        assert_eq!(found.len(), 4, "nothing was rewritten or removed: disk, you, you, restore");
        // The same write into a protected place is refused, and keeps nothing.
        let store = base.join("store");
        std::fs::create_dir_all(&store).unwrap();
        std::fs::write(store.join("Page.md"), "store\n").unwrap();
        let loaded = files::read(&store.join("Page.md")).unwrap();
        let guarded = Protected::new(Some(&store));
        let change = Change { text: "one\n", pre: &loaded.stamp, format: &loaded.format, convert: false, source: "restore" };
        assert!(save_in(&store, &guarded, &hist, "Page.md", &change).is_err());
        assert_eq!(std::fs::read_to_string(store.join("Page.md")).unwrap(), "store\n");
        assert!(history::list(&hist, &store.join("Page.md")).is_empty());
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_file_over_sixteen_megabytes_saves_but_keeps_no_version() {
        let (base, root, hist) = kept_rig("small\n");
        let big = format!("{}\n", "a".repeat(history::MAX_SNAPSHOT as usize));
        assert!(matches!(save_page(&root, &hist, &big, "you"), SaveOutcome::Saved(_)));
        assert_eq!(versions(&hist, &root), [("disk".to_string(), "small\n".to_string())], "only the version from before; the big one is not kept");
        assert!(history::too_large(&root.join("Page.md")));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_change_that_is_not_typing_is_refused_before_it_writes_when_the_current_text_cannot_be_kept() {   // DATA-4
        let (base, root, hist) = kept_rig("small\n");
        let first = history::snapshot_file(&hist, &root.join("Page.md"), None, "you", 1).unwrap();
        assert!(first.is_some());
        // An external editor grows the page past what the history keeps.
        let big = format!("{}\n", "a".repeat(history::MAX_SNAPSHOT as usize));
        std::fs::write(root.join("Page.md"), &big).unwrap();
        for source in ["restore", "links", "tags", "replace", "ai", "agent"] {
            let loaded = files::read(&root.join("Page.md")).unwrap();
            let refused = save_in(&root, &Protected::new(None), &hist, "Page.md", &Change { text: "small\n", pre: &loaded.stamp, format: &loaded.format, convert: false, source });
            assert!(refused.unwrap_err().contains("over 16 MB"), "{source}");
            assert_eq!(std::fs::read_to_string(root.join("Page.md")).unwrap(), big, "{source}: nothing was written");
        }
        // The user's own save still goes through, as before.
        assert!(matches!(save_page(&root, &hist, "typed\n", "you"), SaveOutcome::Saved(_)));
        // A page whose newest version already holds its bytes is not a refusal: there is nothing new to keep.
        assert!(matches!(save_page(&root, &hist, "restored\n", "restore"), SaveOutcome::Saved(_)));
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_rename_of_a_page_or_a_folder_carries_its_history() {
        let (base, root, hist) = kept_rig("one\n");
        let (drafts, open) = (base.join("drafts"), Protected::new(None));
        std::fs::create_dir_all(root.join("Area")).unwrap();
        std::fs::write(root.join("Area/Inner.md"), "inner\n").unwrap();
        save_page(&root, &hist, "two\n", "you");
        let inner = files::read(&root.join("Area/Inner.md")).unwrap();
        save_in(&root, &open, &hist, "Area/Inner.md", &Change { text: "inner 2\n", pre: &inner.stamp, format: &inner.format, convert: false, source: "you" }).unwrap();
        // A page.
        rename_kept(&root, &open, &drafts, &hist, "nb-1", "Page.md", "Moved/Renamed.md").unwrap();
        assert_eq!(history::list(&hist, &root.join("Moved/Renamed.md")).len(), 2, "disk and you came along");
        assert!(history::list(&hist, &root.join("Page.md")).is_empty());
        // A folder: the history of each page in it.
        rename_kept(&root, &open, &drafts, &hist, "nb-1", "Area", "Archive/Area").unwrap();
        assert_eq!(history::list(&hist, &root.join("Archive/Area/Inner.md")).len(), 2);
        assert!(history::list(&hist, &root.join("Area/Inner.md")).is_empty());
        // A change of letter case only keeps the history where it is (the key ignores case on Windows).
        rename_kept(&root, &open, &drafts, &hist, "nb-1", "Moved/Renamed.md", "Moved/renamed.md").unwrap();
        if cfg!(windows) {
            assert_eq!(history::list(&hist, &root.join("Moved/renamed.md")).len(), 2);
        }
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_new_file_is_kept_as_its_first_version() {
        let (base, root, hist) = kept_rig("x");
        let full = root.join("Fresh.md");
        create_kept(&hist, &full, "fresh\n").unwrap();
        assert_eq!(history::list(&hist, &full).len(), 1);
        assert_eq!(history::read(&hist, &full, 1).unwrap(), b"fresh\n");
        assert!(create_kept(&hist, &full, "again").is_err(), "an existing file is not replaced, and keeps no new version");
        assert_eq!(history::list(&hist, &full).len(), 1);
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn a_version_that_could_not_be_kept_is_logged_without_the_page_path() {
        crate::diagnostics::capture::install();
        let (base, root, _) = kept_rig("x");
        // A history folder that is a file, so no version can be kept.
        let blocked = base.join("blocked");
        std::fs::write(&blocked, "x").unwrap();
        let full = root.join("SECRET-MARKER-1 private page.md");
        create_kept(&blocked, &full, "fresh\n").unwrap();
        let records = crate::diagnostics::capture::records();
        assert!(records.iter().any(|r| r.contains("history: the first version of a new file was not kept")), "{records:?}");
        assert!(records.iter().all(|r| !r.contains("SECRET-MARKER-1") && !r.contains("private page") && !r.contains("hm-studio")), "{records:?}");
        std::fs::remove_dir_all(&base).unwrap();
    }
}
