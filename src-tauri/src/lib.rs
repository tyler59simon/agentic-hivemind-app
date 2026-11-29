mod agent;
mod appearance;
mod append;
mod automations;
mod architecture;
mod archsuite;
mod bigfile;
mod bridge;
mod capture;
mod conductor;
mod diagnostics;
mod doc_export;
mod docx;
mod export;
mod drafts;
mod executive;
mod assets;
mod attach;
mod files;
mod opens;
mod folders;
mod git;
mod history;
mod instance;
mod jobs;
mod learning;
mod lmdoc;
mod managed;
mod oneshot;
mod notebooks;
mod notes_index;
mod notify;
mod pdf;
mod platform;
mod replace;
mod resources;
mod review;
mod settings;
mod shortcuts;
mod shell_env;
mod skills;
mod skillsync;
mod studio;
mod term;
#[cfg(test)]
mod test_path;
mod uninstall;
mod watcher;
mod wiki_build;
mod worktree;

use bridge::{Bridge, Reply};
use serde::Serialize;
use serde_json::Value;
use settings::Settings;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeResponseBody};
use tauri::{AppHandle, Emitter, Manager, State};

struct AppState {
    bridge: Arc<Bridge>,
    settings_path: PathBuf,
    drafts_dir: PathBuf,
    /// Versions of the user's files, kept at every save (`history.rs`).
    history_dir: PathBuf,
    worktrees_dir: PathBuf,
    terminals_dir: PathBuf,
    snapshots_dir: PathBuf,
    agents: agent::Manager,
    terminals: term::Manager,
    learning: learning::Learning,
    /// Today's spending by the sessions and wiki rebuilds automations start, against `Settings::automation_daily_usd`.
    automation_spend: learning::Ledger,
    skills: skills::Skills,
    automations: Arc<automations::Automations>,
    executive: executive::Store,
    /// Executive conversations being captured now.
    capturing: executive::Claims,
    watcher: Mutex<Option<notify_debouncer_mini::Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>>>,
    /// Watches the skill folders for edits to a linked skill's SKILL.md (`skillsync::watch_targets`).
    skill_watcher: Mutex<Option<notify_debouncer_mini::Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>>>,
    /// Sync triggers waiting for the pass that is running (`kick_skill_sync`).
    skill_sync: skillsync::Queue,
    /// Why the quick-capture hotkey could not be registered, for the settings screen.
    shortcut_error: Mutex<Option<String>>,
    /// Folder notebooks the user registered (Notes Studio).
    notebooks: notebooks::Registry,
    /// Settings of notebooks whose folder Hivemind cannot write.
    notebook_meta_dir: PathBuf,
    notebook_watcher: Mutex<Option<notify_debouncer_mini::Debouncer<notify_debouncer_mini::notify::RecommendedWatcher>>>,
    /// The Living Memory store root from the last connect; a notebook may not be inside it.
    store_root: Mutex<Option<PathBuf>>,
    /// Files from Explorer and drops waiting for the webview (`open_pending`).
    open_queue: Arc<opens::OpenQueue>,
    /// Loose files the user opened, newest first (`open-files.json`).
    grants: opens::Grants,
    /// Folders pages may load pictures from (`hmfile`).
    assets: assets::AssetGrants,
    /// Folders dropped on the window, by token, for "Add as a notebook".
    dropped_folders: Mutex<Vec<(String, PathBuf, std::time::Instant)>>,
    dropped_files: opens::DroppedFiles,
    /// Large page bodies on their way to Living Memory (`lm_body`, NS-2C).
    lm_staging: PathBuf,
    /// The search index of the notebooks' pages (NS-4A).
    index: notes_index::Index,
    /// Files open in the large file viewer (NS-6B).
    bigfiles: bigfile::Viewers,
    /// Replaces in files that Undo all can still take back (NS-6B).
    replace_undos: replace::Undos,
}

#[derive(Serialize)]
struct CaptureStatus {
    shortcut: Option<String>,
    error: Option<String>,
    close_to_tray: bool,
}

#[derive(Serialize)]
struct ConnectInfo {
    version: Value,
    root: String,
    program: String,
    script: String,
    /// The signed-in OS user, for the sidebar footer.
    user: Option<String>,
    /// The bridge generation this connection is for; document requests send it back (R2-D1).
    generation: u64,
}

/// The `term-attention` event; `kind` is null when the attention was cleared.
#[derive(Serialize, Clone)]
struct TermAttention {
    id: String,
    kind: Option<term::signal::Kind>,
}

#[derive(Serialize, Clone)]
struct NotesChanged {
    domains: Vec<String>,
}

#[derive(Serialize, Clone)]
struct StoreChanged {
    files: Vec<String>,
}

async fn blocking<T: Send + 'static>(work: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(work).await.map_err(|e| e.to_string())?
}

/// Run one Living Memory command (argv starts with the command) and return its reply.
#[tauri::command]
/// `generation`, when given, is the bridge generation `connect` reported: the request is refused if the bridge switched
/// stores since (Codex re-review of 75ce884, R2-D1).
async fn lm(state: State<'_, AppState>, argv: Vec<String>, stdin: Option<String>, generation: Option<u64>) -> Result<Reply, String> {
    let bridge = state.bridge.clone();
    blocking(move || bridge.call_at(generation, &argv, stdin.as_deref())).await
}

/// Run a Living Memory command that carries a body: a folder page proposal's merge (`proposals accept --edited`) or a query
/// view's spec. A large body goes through a staging file. `flag` names the file option the body goes through when it is staged:
/// `--body-file` (the default), or `--spec-file` for a query, which always goes through a file (NS-7B, CON-13).
#[tauri::command]
async fn lm_body(state: State<'_, AppState>, argv: Vec<String>, body: String, generation: Option<u64>, flag: Option<String>) -> Result<Reply, String> {
    let (bridge, staging) = (state.bridge.clone(), state.lm_staging.clone());
    blocking(move || match flag {
        None => lmdoc::call_with_body(&bridge, generation, &staging, &argv, &body),
        Some(flag) => lmdoc::call_with_file(&bridge, generation, &staging, &argv, &body, &flag),
    })
    .await
}

/// The store root as the filesystem names it: links resolved, letter case as on disk, and no `\\?\` prefix. One store
/// always gets one name and two stores never share one, so the webview and the drafts can compare roots exactly
/// (Codex review of dd4c1b0, R3-D8). A root that cannot be resolved keeps its text.
fn store_identity(root: &str) -> String {
    let Ok(path) = std::fs::canonicalize(root) else { return root.to_string() };
    let text = path.display().to_string();
    if let Some(unc) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    text.strip_prefix(r"\\?\").map(str::to_string).unwrap_or(text)
}

/// End the Living Memory process on the user's Reconnect; the `connect` that follows starts a new one and checks it again
/// (Codex review of e30902f, C2). A request in progress finishes first (`Bridge::restart`).
#[tauri::command]
async fn bridge_restart(state: State<'_, AppState>) -> Result<(), String> {
    let bridge = state.bridge.clone();
    blocking(move || bridge.restart()).await
}

/// How long `connect` waits for `doctor`, which checks the whole store, before it shows the connection error.
const CONNECT_DOCTOR_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

/// Start (or restart) the bridge, report what it connected to, and watch the store for changes.
#[tauri::command]
async fn connect(app: AppHandle, state: State<'_, AppState>) -> Result<ConnectInfo, String> {
    // Resolved again on every connect: installing Living Memory meanwhile records the Python it should run under (REG-4).
    // Settings Save switches at once; this waits for a request in progress, so a write keeps its receipt (Codex re-review, F01).
    let launch = settings::resolve(&settings::load(&state.settings_path), |k| std::env::var(k).ok());
    if launch != state.bridge.launch() {
        let bridge = state.bridge.clone();
        blocking(move || bridge.reconfigure_when_idle(launch)).await?;
    }
    // Both probes are bound to the generation reported, so a reconfigure in between fails the connect instead of pairing
    // one store's generation with another's root (Codex review of dd4c1b0, R3-D9).
    let generation = state.bridge.generation();
    let bridge = state.bridge.clone();
    // Short limits: a Living Memory that starts and stalls must show the connection error, not hold the workspace (LM-1).
    let limits = bridge.limits();
    let (version, doctor) = blocking(move || {
        let version = bridge.call_within(Some(generation), &["version".into()], None, limits.start)?;
        let doctor = bridge.call_within(Some(generation), &["doctor".into(), "--actor".into(), "viewer".into()], None, CONNECT_DOCTOR_LIMIT)?;
        Ok((version, doctor))
    })
    .await?;
    let reported = doctor.result.get("root").and_then(Value::as_str).ok_or("Living Memory did not report its store root")?.to_string();
    state.bridge.pin_root(generation, PathBuf::from(&reported));
    let root = store_identity(&reported);
    let (notes, store, docs, synced) = (app.clone(), app.clone(), app.clone(), app.clone());
    let debouncer = watcher::watch_all(
        &PathBuf::from(&root),
        move |domains| {
            kick_skill_sync(&synced, skillsync::Scope::Domains(domains.clone()));
            let _ = notes.emit("notes-changed", NotesChanged { domains });
        },
        move |files| {
            let _ = store.emit("store-changed", StoreChanged { files });
        },
        move |changed| {
            for one in changed {
                let _ = docs.emit("docs-changed", one);
            }
        },
    )?;
    *state.watcher.lock().unwrap() = Some(debouncer);
    // An edit to a linked skill's SKILL.md syncs it to its note; a watcher that fails to start costs only that trigger.
    let folders = app.clone();
    *state.skill_watcher.lock().unwrap() = skillsync::watch_targets(state.skills.targets(), move |names| kick_skill_sync(&folders, skillsync::Scope::Names(names)))
        .map_err(|_| log::warn!("skill folder watcher: could not start"))
        .ok();
    kick_skill_sync(&app, skillsync::Scope::All);
    *state.store_root.lock().unwrap() = Some(PathBuf::from(&root));
    // Meaning search reads the model Living Memory installed in this store.
    state.index.set_store(Some(PathBuf::from(&root)));
    let launch = state.bridge.launch();
    let user = std::env::var("USERNAME").or_else(|_| std::env::var("USER")).ok().filter(|name| !name.is_empty());
    Ok(ConnectInfo { version: version.result, root, program: launch.program, script: launch.script.display().to_string(), user, generation })
}

/// Recent commits and pull requests for a project's repos (paths are looked up in Living Memory).
#[tauri::command]
async fn git_activity(state: State<'_, AppState>, slug: String) -> Result<Vec<git::RepoActivity>, String> {
    let bridge = state.bridge.clone();
    blocking(move || git::git_activity(&bridge, &slug)).await
}

/// What a system's Architecture Suite output folder holds (the folder is looked up in Living Memory).
#[tauri::command]
async fn system_architecture(state: State<'_, AppState>, slug: String) -> Result<architecture::Architecture, String> {
    let bridge = state.bridge.clone();
    blocking(move || architecture::for_system(&bridge, &slug)).await
}

/// One diagram from that folder as a data URL; only files the suite's manifest lists are served.
#[tauri::command]
async fn system_diagram(state: State<'_, AppState>, slug: String, path: String) -> Result<String, String> {
    let bridge = state.bridge.clone();
    blocking(move || architecture::diagram_for_system(&bridge, &slug, &path)).await
}

/// The Mermaid source of a diagram in that folder, as text; only `.mmd` files the manifest lists are served.
#[tauri::command]
async fn system_diagram_source(state: State<'_, AppState>, slug: String, path: String) -> Result<String, String> {
    let bridge = state.bridge.clone();
    blocking(move || architecture::source_for_system(&bridge, &slug, &path)).await
}

/// How many commits a system's repository is ahead of its architecture output.
#[tauri::command]
async fn system_staleness(state: State<'_, AppState>, slug: String) -> Result<architecture::Staleness, String> {
    let (bridge, agents) = (state.bridge.clone(), state.agents.clone());
    blocking(move || architecture::staleness(&bridge, &agents.sessions(), &slug)).await
}

/// The stored copies of a system's architecture model, newest first.
#[tauri::command]
async fn system_snapshots(state: State<'_, AppState>, slug: String) -> Result<Vec<architecture::SnapshotInfo>, String> {
    let root = state.snapshots_dir.clone();
    blocking(move || architecture::list_snapshots(&root, &slug)).await
}

/// One stored copy of a system's architecture model; the id must be one the listing gave.
#[tauri::command]
async fn system_snapshot(state: State<'_, AppState>, slug: String, id: String) -> Result<architecture::Snapshot, String> {
    let root = state.snapshots_dir.clone();
    blocking(move || architecture::read_snapshot(&root, &slug, &id)).await
}

/// The coding-agent CLI a session would launch, or why there is none.
#[tauri::command]
async fn agent_available(state: State<'_, AppState>) -> Result<String, String> {
    let path = state.settings_path.clone();
    blocking(move || agent::claude::available(&settings::load(&path))).await
}

/// What the Start screen needs to know about one engine.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
struct EngineInfo {
    engine: agent::Engine,
    label: String,
    path: Option<String>,
    error: Option<String>,
    chat: bool,
    chat_reason: Option<String>,
}

/// Turn the result of looking for an engine's program into what the webview shows.
fn engine_info(engine: agent::Engine, found: Result<term::launch::Cli, String>) -> EngineInfo {
    let (path, error) = match found {
        Ok(cli) => (Some(cli.args.into_iter().next().unwrap_or(cli.program)), None),
        Err(e) => (None, Some(e)),
    };
    EngineInfo {
        engine,
        label: engine.label().to_string(),
        path,
        error,
        chat: true,
        chat_reason: None,
    }
}

/// Which engines can be started, and with which interface: Claude Code first, then Codex.
#[tauri::command]
async fn agent_engines(state: State<'_, AppState>) -> Result<Vec<EngineInfo>, String> {
    let path = state.settings_path.clone();
    blocking(move || {
        let saved = settings::load(&path);
        Ok([agent::Engine::Claude, agent::Engine::Codex].into_iter().map(|e| engine_info(e, term::launch::program(e, &saved))).collect())
    })
    .await
}

/// The models and reasoning efforts an engine offers, and the defaults its own configuration names.
#[tauri::command]
async fn agent_models(state: State<'_, AppState>, engine: agent::Engine) -> Result<agent::models::AgentModels, String> {
    let path = state.settings_path.clone();
    blocking(move || Ok(agent::models::list(engine, &settings::load(&path)))).await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LearningStatus {
    enabled: bool,
    daily_usd: f64,
    spent_today: f64,
    review_usd: f64,
    auto_patch: bool,
    runs: Vec<learning::Run>,
}

/// The post-session reviewer's settings, today's spending and its latest runs.
#[tauri::command]
fn learning_status(state: State<'_, AppState>) -> LearningStatus {
    let saved = settings::load(&state.settings_path);
    let mut runs = state.learning.runs();
    runs.truncate(50);
    LearningStatus {
        enabled: saved.learning_reviewer() && saved.shows(agent::Engine::Claude),
        daily_usd: saved.learning_daily_usd(),
        spent_today: state.learning.spent_today(),
        review_usd: saved.review_call_usd(),
        auto_patch: saved.skills_auto_patch(),
        runs,
    }
}

/// Review a session for knowledge and skills now, in the background; `learning-changed` fires when it is done.
#[tauri::command]
fn learning_review(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    let log = state.agents.session(&id, 0)?;
    if learning::wanted(&log.info, learning::Trigger::Manual, 0).is_none() {
        return Err("Only chat sessions on a project can be reviewed: a terminal keeps no log Hivemind can read.".into());
    }
    std::thread::spawn(move || run_review(&app, &id, learning::Trigger::Manual));
    Ok(())
}

/// One review on this thread. Reads the session's log, then calls the reviewer within the daily cap.
fn run_review(app: &AppHandle, id: &str, trigger: learning::Trigger) {
    let Some(state) = app.try_state::<AppState>() else { return };
    let saved = settings::load(&state.settings_path);
    // The reviewer runs on Claude Code; a user who hid Claude Code has no way to see or turn it off.
    if trigger != learning::Trigger::Manual && (!saved.learning_reviewer() || !saved.shows(agent::Engine::Claude)) {
        return;
    }
    let Ok(log) = state.agents.session(id, 0) else { return };
    let claude = match agent::claude::available(&saved) {
        Ok(path) => path,
        Err(e) => {
            if trigger == learning::Trigger::Manual {
                notify::session(app, id, "Session review", &e);
            }
            return;
        }
    };
    let deps = learning::Deps {
        bridge: &state.bridge, skills: &state.skills, claude, allow_managed: saved.claude_under_managed_policy(), daily_usd: saved.learning_daily_usd(), review_usd: saved.review_call_usd(), auto_patch: saved.skills_auto_patch(),
        cancel: None,
    };
    if let Some(run) = state.learning.review(&deps, &log.info, &log.events, trigger) {
        let _ = app.emit("learning-changed", &run);
        let staged = run.memory.len() + usize::from(run.skill.is_some());
        if staged > 0 {
            notify::session(app, id, &run.title, &format!("Hivemind learned {staged} thing{} from this session; see Review", if staged == 1 { "" } else { "s" }));
        } else if run.state == "failed" && trigger == learning::Trigger::Manual {
            notify::session(app, id, &run.title, run.error.as_deref().unwrap_or("The review failed"));
        }
    }
}

/// Reviews and skill bookkeeping driven by session reports: which skills a turn used, how the work was judged, and a review
/// when the user decides or a long session ends. Reviews run on their own thread so the conductor never waits.
fn learning_reports(app: AppHandle) -> conductor::Handler {
    Box::new(move |report| {
        let Some(state) = app.try_state::<AppState>() else { return };
        let id = report.id().to_string();
        let (trigger, outcome) = match report {
            agent::Lifecycle::TurnEnded { .. } => {
                if let Ok(log) = state.agents.session(&id, 0) {
                    let used = skills::used_in(&log.events, &state.skills.names());
                    if !used.is_empty() {
                        let _ = state.skills.record_uses(&id, &log.info.adapter, &used);
                    }
                }
                (None, None)
            }
            agent::Lifecycle::Reviewed { state: review, .. } => learning::on_review_state(*review),
            agent::Lifecycle::Finished { status, .. } => learning::on_finished(*status),
            agent::Lifecycle::Waiting { .. } => (None, None),
        };
        if let Some(outcome) = outcome {
            let _ = state.skills.record_outcome(&id, outcome);
        }
        if let Some(trigger) = trigger {
            let app = app.clone();
            std::thread::spawn(move || run_review(&app, &id, trigger));
        }
    })
}

#[tauri::command]
fn skills_list(state: State<'_, AppState>) -> Vec<skills::SkillView> {
    state.skills.list(agent::now_ms())
}

#[tauri::command]
fn skill_proposals(state: State<'_, AppState>, all: Option<bool>) -> Vec<skills::Proposal> {
    state.skills.proposals(if all == Some(true) { None } else { Some(skills::ProposalState::Pending) })
}

/// Approve (with the user's edits, when given) or reject a skill proposal.
#[tauri::command]
fn skill_decide(
    app: AppHandle, state: State<'_, AppState>, id: String, approve: bool, description: Option<String>, body: Option<String>, reason: Option<String>,
) -> Result<skills::Proposal, String> {
    let edit = match (description, body) {
        (Some(d), Some(b)) => Some((d, b)),
        (None, None) => None,
        _ => return Err("An edit needs both the description and the text".into()),
    };
    let decided = state.skills.decide(&id, approve, edit, "user", reason.filter(|r| !r.trim().is_empty()))?;
    // A skill approved from a note is linked to it; the first pass writes the approved text to the note.
    if approve && decided.link && decided.kind == skills::Kind::Create {
        kick_skill_sync(&app, skillsync::Scope::Names(vec![decided.name.clone()]));
    }
    Ok(decided)
}

/// What the user can do to an approved skill: archive, restore a version, take an edited copy, publish again.
#[tauri::command]
fn skill_action(state: State<'_, AppState>, name: String, action: String, version: Option<u32>) -> Result<(), String> {
    skills::check_name(&name)?;
    match action.as_str() {
        "archive" => state.skills.archive(&name, "user", None),
        "restore" => state.skills.restore(&name, version.ok_or("Which version?")?, "user").map(|_| ()),
        "import" => state.skills.import(&name, "user").map(|_| ()),
        "publish" => state.skills.publish(&name, "user").map(|_| ()),
        _ => Err(format!("Unknown skill action: {action}")),
    }
}

#[tauri::command]
fn skill_version(state: State<'_, AppState>, name: String, version: u32) -> Result<String, String> {
    state.skills.version_text(&name, version)
}

#[tauri::command]
fn skill_history(state: State<'_, AppState>, name: Option<String>) -> Vec<skills::LedgerEntry> {
    let mut rows = state.skills.history(name.as_deref());
    rows.truncate(200);
    rows
}

/// Propose archiving skills that are stale or whose sessions are mostly rejected.
#[tauri::command]
fn skills_upkeep(state: State<'_, AppState>) -> Vec<skills::Proposal> {
    state.skills.upkeep(agent::now_ms())
}

/// A skill proposal from a runbook note: the note's text becomes the skill's, for the user to edit and approve.
#[tauri::command]
async fn skill_from_note(state: State<'_, AppState>, note: String) -> Result<skills::Proposal, String> {
    let notes = BridgeNotes(state.bridge.clone());
    let read = blocking({
        let note = note.clone();
        move || skillsync::NoteStore::read(&notes, &note)
    })
    .await?
    .ok_or_else(|| format!("There is no note {note}"))?;
    if read.note_type != "runbook" {
        return Err(format!("A skill is made from a runbook note, and this is a {} note", read.note_type));
    }
    if read.truncated {
        return Err("This note is longer than Living Memory returns in one read, so it cannot become a skill".into());
    }
    let (description, text) = skills::from_note(&read.body);
    state.skills.propose(
        skills::NewProposal {
            kind: Some(skills::Kind::Create), name: skills::slug(&read.title), description, body: text,
            reason: format!("Made from the runbook note \"{}\"", read.title), note: Some(format!("{}:{}", read.domain, read.id)),
            link: true, note_revision: Some(read.revision.clone()), note_digest: Some(skillsync::digest(&skillsync::note_to_skill(&read.body))),
            note_domain: Some(read.domain.clone()), note_title: Some(read.title.clone()), ..Default::default()
        },
        "user",
    )
}

/// Living Memory notes as skill sync reads and writes them, through the bridge.
struct BridgeNotes(Arc<Bridge>);

impl skillsync::NoteStore for BridgeNotes {
    fn read(&self, note: &str) -> Result<Option<skillsync::NoteRead>, String> {
        let argv = ["read", note, "--actor", "viewer", "--max-chars", "200000"].map(String::from);
        let reply = self.0.call(&argv, None)?;
        if reply.exit_code != 0 {
            let message = reply.error.get("message").and_then(Value::as_str).unwrap_or_default();
            return if message.starts_with("No note with") { Ok(None) } else { Err(format!("Living Memory could not read {note}: {}", reply.error)) };
        }
        let text = |key: &str| reply.result.get(key).and_then(Value::as_str).unwrap_or_default().to_string();
        Ok(Some(skillsync::NoteRead {
            id: text("id"), domain: text("domain"), title: text("title"), note_type: text("type"), status: text("status"), body: text("body"),
            revision: text("revision"), truncated: reply.result.get("truncated").and_then(Value::as_bool).unwrap_or(false),
        }))
    }

    /// A stale revision is exit code 6 with error code "stale". The summary goes as one `--summary=TEXT` item so a summary
    /// that starts with "-" is never read as a flag. Section texts are separate items: argparse reads a value that contains
    /// a space as a value, but a section text with no space that starts with "-" would be read as a flag.
    fn update(&self, note: &str, update: &skillsync::Update, expected_revision: &str) -> Result<skillsync::Written, String> {
        let mut argv: Vec<String> = vec!["update".into(), note.into()];
        if let Some((domain, _)) = note.split_once(':') {
            argv.extend(["--domain".into(), domain.into()]);
        }
        if !update.summary.is_empty() {
            argv.push(format!("--summary={}", update.summary));
        }
        for (heading, text) in &update.sections {
            argv.extend(["--section".into(), heading.clone(), text.clone()]);
        }
        for heading in &update.drops {
            argv.extend(["--drop-section".into(), heading.clone()]);
        }
        argv.extend(["--expected-revision".into(), expected_revision.into()]);
        let reply = self.0.call(&argv, None)?;
        match (reply.exit_code, reply.error.get("code").and_then(Value::as_str)) {
            (0, _) => Ok(skillsync::Written::Ok),
            (6, _) | (_, Some("stale")) => Ok(skillsync::Written::Stale),
            _ => Err(format!("Living Memory could not update {note}: {}", reply.error)),
        }
    }
}

/// Sync the linked skills in `scope` off the async runtime. One pass runs at a time and one waits: a trigger that arrives
/// meanwhile merges into the waiting scope instead of starting its own.
fn kick_skill_sync(app: &AppHandle, scope: skillsync::Scope) {
    let state = app.state::<AppState>();
    if let Some(scope) = state.skill_sync.submit(scope) {
        let app = app.clone();
        std::thread::spawn(move || {
            run_skill_sync(&app, scope);
        });
    }
}

/// Run `scope` and whatever queued meanwhile, telling the webview when any skill changed. Returns how many changed.
fn run_skill_sync(app: &AppHandle, mut scope: skillsync::Scope) -> usize {
    let state = app.state::<AppState>();
    let mut total = 0;
    loop {
        // A panic in a pass is logged and ends only that pass: the queue must go idle so later triggers run.
        let pass = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| skillsync::sync(&state.skills, &BridgeNotes(state.bridge.clone()), &scope)));
        let changed = pass.unwrap_or_else(|_| {
            log::error!("skill sync panicked; the pass was dropped");
            0
        });
        if changed > 0 {
            let _ = app.emit("skills-changed", ());
        }
        total += changed;
        match state.skill_sync.next() {
            Some(queued) => scope = queued,
            None => return total,
        }
    }
}

/// Sync every linked skill (the webview calls this when the window gets focus). Returns how many skills changed; 0 when a
/// pass was already running, which then covers this request too.
#[tauri::command]
async fn skills_sync(app: AppHandle) -> Result<usize, String> {
    let Some(scope) = app.state::<AppState>().skill_sync.submit(skillsync::Scope::All) else { return Ok(0) };
    blocking(move || Ok(run_skill_sync(&app, scope))).await
}

/// Link an existing skill to a runbook note: in step when the note maps to the skill, else paused as a conflict.
#[tauri::command]
async fn skill_link(app: AppHandle, name: String, note: String) -> Result<skills::SkillView, String> {
    skills::check_name(&name)?;
    blocking(move || {
        let state = app.state::<AppState>();
        skillsync::link(&state.skills, &BridgeNotes(state.bridge.clone()), &name, &note)?;
        state.skills.view(&name, agent::now_ms()).ok_or_else(|| format!("There is no skill named {name}"))
    })
    .await
}

#[tauri::command]
async fn skill_unlink(app: AppHandle, name: String) -> Result<(), String> {
    skills::check_name(&name)?;
    blocking(move || skillsync::unlink(&app.state::<AppState>().skills, &name)).await
}

/// Settle a skill whose sync is paused: `action` is "note" (take the note's text), "skill" (take the skill's), "merge"
/// (take `description` and `body`) or "unlink".
#[tauri::command]
async fn skill_resolve(app: AppHandle, name: String, action: String, description: Option<String>, body: Option<String>) -> Result<skills::SkillView, String> {
    skills::check_name(&name)?;
    blocking(move || {
        let state = app.state::<AppState>();
        skillsync::resolve(&state.skills, &BridgeNotes(state.bridge.clone()), &name, &action, description, body)?;
        state.skills.view(&name, agent::now_ms()).ok_or_else(|| format!("There is no skill named {name}"))
    })
    .await
}

/// The skill copies Hivemind published that are still in the CLIs' skill folders, for the uninstall list (REG-10).
#[tauri::command]
fn uninstall_skills(state: State<'_, AppState>) -> Vec<skills::Published> {
    state.skills.published()
}

/// Remove the published skill copies nobody edited. The library and archived skills are untouched.
#[tauri::command]
fn uninstall_remove_skills(state: State<'_, AppState>) -> skills::RemoveReport {
    state.skills.remove_published("user")
}

/// An automation's repository, checked when it runs: it must still be one of the project's, since it may have left Living
/// Memory after the automation was saved. `entry` reads the project's registry entry.
fn checked_repo(project: &str, repo: &str, entry: impl FnOnce(&str) -> Result<Value, String>) -> Result<String, String> {
    if project.is_empty() || repo.is_empty() {
        return Ok(repo.to_string());
    }
    Ok(agent::scope::project_repo(&entry(project)?, repo)?.display().to_string())
}

/// What automations do, with the app's state.
struct AppDoer(AppHandle);

impl automations::Doer for AppDoer {
    fn run(&self, a: &automations::Automation, vars: &automations::Vars, cancel: &oneshot::Cancel) -> Result<automations::Started, String> {
        use automations::{Action, Started};
        let state = self.0.state::<AppState>();
        let saved = settings::load(&state.settings_path);
        let project = a.project.clone().unwrap_or_default();
        let repo = checked_repo(&project, a.repo.as_deref().unwrap_or_default(), |slug| git::project_entry(&state.bridge, slug))?;
        let origin = format!("automation:{}", a.id);
        match &a.action {
            Action::Role { role, engine, prompt } => {
                let options = agent::StartOptions {
                    briefing: Some(format!("## Automation\nThe automation \"{}\" started this session; nobody is watching it. Finish in one turn.", a.name)),
                    engine: *engine, interface: agent::Interface::Chat, role: Some(*role), unattended: true, origin: Some(origin), budget_usd: a.budget_usd, ..Default::default()
                };
                let task = agent::scope::AgentTask::Work { project, repo, branch: None };
                let info = agent::start_task(&state.agents, &state.bridge, &saved, &state.worktrees_dir, &state.terminals_dir, task, &automations::fill(prompt, vars), options)?;
                Ok(Started::Session(info.id))
            }
            Action::MemoryMaintenance => {
                let reply = state.bridge.call(&["maintenance".into(), "run".into()], None)?;
                if reply.exit_code != 0 {
                    return Err(format!("Living Memory maintenance failed: {}", reply.error));
                }
                let r = &reply.result;
                let word = |k: &str| r.get(k).and_then(Value::as_str).unwrap_or_default().to_string();
                match word("status").as_str() {
                    "failed" => Err(format!("Living Memory maintenance failed ({})", word("reason_code"))),
                    "skipped" => Ok(Started::Done { detail: format!("Living Memory skipped maintenance ({})", word("skip_reason").replace('_', " ")), cost: None }),
                    other => Ok(Started::Done { detail: format!("Living Memory maintenance {other}"), cost: None }),
                }
            }
            Action::ArchitectureCheck { system } => {
                let d = drift_now(&self.0, system)?;
                let _ = self.0.emit("architecture-drift", &d.system);
                let detail = if d.problems.is_empty() { d.text() } else { format!("{}. Could not check: {}", d.text(), d.problems.join("; ")) };
                if d.needs_attention() {
                    // Drift is what the user asked to hear about, whatever the notification level says about failures.
                    notify::notice(&self.0, &a.name, &detail);
                }
                Ok(Started::Done { detail, cost: None })
            }
            Action::ExecutiveBriefing { briefing, days } => {
                if let Some(why) = automations::Doer::paused(self, a) {
                    return Err(why);
                }
                let deps = executive::Deps { cancel: Some(cancel), ..exec_deps(&state, &saved)? };
                let scope = Some(project.as_str()).filter(|p| !p.is_empty());
                let record = executive::brief(&executive::viewer(&state.bridge), &state.executive, &deps, briefing, scope, *days, &origin, today())?;
                let _ = self.0.emit("executive-changed", "briefing");
                let title = record.get("title").and_then(Value::as_str).unwrap_or("Your briefing").to_string();
                Ok(Started::Done { detail: format!("{title} is ready on Home"), cost: record.get("costUsd").and_then(Value::as_f64) })
            }
            Action::WikiRebuild { domain } => {
                if let Some(why) = automations::Doer::paused(self, a) {
                    return Err(why);
                }
                let launch = state.bridge.launch();
                // The build's progress lines carry its cost so far, so a build that fails or is cancelled part way is still charged.
                let spent = Mutex::new(0.0_f64);
                let emit = |name: &str, payload: Value| {
                    if let Some(cost) = (name == wiki_build::PROGRESS_EVENT).then(|| payload.get("cost_usd").and_then(Value::as_f64)).flatten() {
                        let mut spent = spent.lock().unwrap_or_else(|e| e.into_inner());
                        *spent = spent.max(cost);
                    }
                    let _ = self.0.emit(name, payload);
                };
                let claude = || wiki_build::claude_override(&agent::claude::available(&saved)).map(String::from);
                let finished = std::sync::atomic::AtomicBool::new(false);
                let outcome = std::thread::scope(|scope| {
                    // Cancelling the run stops the build process, as the Wiki's own Cancel does. Only one real build runs at a time,
                    // so the running build is this one.
                    scope.spawn(|| {
                        while !finished.load(std::sync::atomic::Ordering::Relaxed) {
                            if cancel.is_set() {
                                wiki_build::cancel();
                                break;
                            }
                            std::thread::sleep(std::time::Duration::from_millis(250));
                        }
                    });
                    // The build gets the budget the fit check counted (WIKI-R3).
                    let budget = rebuild_budget(a.budget_usd, saved.agent_budget_usd());
                    let outcome = wiki_build::run(&emit, &launch, domain, Some(&project), Some(budget), false, false, &claude);
                    finished.store(true, std::sync::atomic::Ordering::Relaxed);
                    outcome
                });
                // The run's budget caps the build. Its cost counts against today's automation budget here, and not in `execute`:
                // a Done cost is not charged there, since a briefing's cost is the learning budget's.
                let spent = *spent.lock().unwrap_or_else(|e| e.into_inner());
                let cost = outcome.as_ref().map_or(spent, |r| wiki_build::summary(r).1.max(spent));
                if cost > 0.0 {
                    automations::Doer::charge(self, cost);
                }
                // A build that failed or was cancelled part way keeps what it spent on its run (Codex review of 99ceaea, B2).
                let outcome = match outcome {
                    Ok(outcome) => outcome,
                    Err(e) if cost > 0.0 => return Ok(Started::Failed { detail: e, cost: Some(cost) }),
                    // A PDF document build held the slot, so this rebuild never ran: skipped, and the next one tries again (PDF1-H8).
                    Err(e) => return wiki_build::skipped_rebuild(&e).map(|detail| Started::Done { detail, cost: None }).ok_or(e),
                };
                let (detail, _) = wiki_build::summary(&outcome);
                // Pages that failed or were left fail the run, so a failure notification fires; it keeps its cost (WIKI-R2).
                if wiki_build::incomplete(&outcome) {
                    return Ok(Started::Failed { detail, cost: Some(cost) });
                }
                Ok(Started::Done { detail, cost: Some(cost) })
            }
            Action::SkillUpkeep => {
                let made = state.skills.upkeep(agent::now_ms());
                Ok(Started::Done { detail: format!("{} archive proposal{} added to Review", made.len(), if made.len() == 1 { "" } else { "s" }), cost: None })
            }
            Action::CommitCapture => {
                // Only Run now gets here while paused; a failed run keeps the last reviewed commit.
                if let Some(why) = automations::Doer::paused(self, a) {
                    return Err(why);
                }
                let mut command = worktree::git_command();
                command.args(["-C", &repo, "log", "--stat", "-p", "--no-color", "--no-ext-diff", "--no-textconv"]);
                // The exact commits of this batch (automations::COMMIT_BATCH at most, parents first, in that order), or the last
                // few commits the first time.
                match (&vars.batch, a.last_seen.as_deref()) {
                    (Some(batch), _) if batch.is_empty() => return Ok(Started::Done { detail: "No new commits".into(), cost: None }),
                    (Some(batch), _) => command.arg("--no-walk=unsorted").args(batch.iter().filter(|sha| git::is_sha(sha))),
                    (None, Some(_)) => return Err("Could not list the commits after the last review; the reviewed commits are kept".into()),
                    (None, None) => command.arg("-5"),
                };
                let log = git::run_with_timeout(command, std::time::Duration::from_secs(30))?;
                if log.trim().is_empty() {
                    return Ok(Started::Done { detail: "No new commits".into(), cost: None });
                }
                let claude = agent::claude::available(&saved)?;
                let deps = learning::Deps {
                    bridge: &state.bridge, skills: &state.skills, claude, allow_managed: saved.claude_under_managed_policy(), daily_usd: saved.learning_daily_usd(), review_usd: saved.review_call_usd(), auto_patch: false,
                    cancel: Some(cancel),
                };
                // One key per batch: two batches of one backlog share HEAD, not their last commit.
                let last = vars.batch.as_ref().and_then(|b| b.last()).or(vars.head.as_ref()).cloned().unwrap_or_default();
                let key = format!("{}-{}", &a.id[..8.min(a.id.len())], &last[..8.min(last.len())]);
                let run = state.learning.review_commits(&deps, &key, &format!("{} commits", a.name), &project, &repo, &log);
                let _ = self.0.emit("learning-changed", &run);
                match run.state.as_str() {
                    "failed" => Err(run.error.unwrap_or_else(|| "The review failed".into())),
                    "nothing" => Ok(Started::Done { detail: "Nothing worth keeping in the new commits".into(), cost: run.cost_usd }),
                    _ => Ok(Started::Done { detail: format!("{} note draft{} in Review", run.memory.len(), if run.memory.len() == 1 { "" } else { "s" }), cost: run.cost_usd }),
                }
            }
        }
    }
    fn head(&self, repo: &str) -> Option<String> {
        git::head_sha(std::path::Path::new(repo)).ok()
    }
    fn next_batch(&self, repo: &str, reviewed: &str, limit: usize) -> Option<(Vec<String>, String)> {
        let tips: Vec<&str> = reviewed.split_whitespace().collect();
        git::next_batch(std::path::Path::new(repo), &tips, limit).ok().map(|(batch, tips)| (batch, tips.join(" ")))
    }
    fn log(&self, repo: &str, since: Option<&str>) -> Result<String, String> {
        let mut command = worktree::git_command();
        command.args(["-C", repo, "log", "--oneline", "--no-color"]);
        match since {
            // `since` holds the reviewed tips, space-separated; only live commit ids reach git.
            Some(s) => {
                let tips = git::live_tips(std::path::Path::new(repo), &s.split_whitespace().collect::<Vec<_>>())?;
                command.args(["--max-count=50", "HEAD", "--not"]).args(tips)
            }
            None => command.arg("--max-count=10"),
        };
        git::run_with_timeout(command, std::time::Duration::from_secs(15))
    }
    fn paused(&self, a: &automations::Automation) -> Option<String> {
        let saved = settings::load(&self.0.state::<AppState>().settings_path);
        match a.action {
            automations::Action::CommitCapture => (!saved.shows(agent::Engine::Claude))
                .then(|| "Paused: Claude Code is hidden in Settings. Show it again to review these commits.".into()),
            automations::Action::ExecutiveBriefing { .. } => (!saved.shows(agent::Engine::Claude))
                .then(|| "Paused: Claude Code is hidden in Settings. Show it again to write briefings.".into()),
            automations::Action::WikiRebuild { .. } => (!saved.shows(agent::Engine::Claude))
                .then(|| "Paused: Claude Code is hidden in Settings. Show it again to rebuild the wiki.".into()),
            _ => None,
        }
    }
    fn budget_left(&self) -> bool {
        let state = self.0.state::<AppState>();
        state.learning.has_budget(settings::load(&state.settings_path).learning_daily_usd())
    }
    fn budget_fits(&self, budget_usd: Option<f64>) -> bool {
        let state = self.0.state::<AppState>();
        let saved = settings::load(&state.settings_path);
        // The budget the session or build gets: the run's own, never above the settings' cap per agent run (run_budget).
        let need = run_budget(budget_usd, saved.agent_budget_usd());
        let cap = saved.automation_daily_usd();
        cap > 0.0 && state.automation_spend.used(agent::now_ms()) + need <= cap + 1e-9
    }
    fn charge(&self, usd: f64) {
        let id = format!("charge-{}", uuid::Uuid::new_v4().simple());
        if let Err(e) = self.0.state::<AppState>().automation_spend.settle(&id, Some(usd), agent::now_ms()) {
            notify::alert(&self.0, "Automations", &format!("Hivemind could not record ${usd:.2} of automation spending ({e}); today's total may be too low"));
        }
    }
    fn stop(&self, started: &automations::Started) {
        let state = self.0.state::<AppState>();
        match started {
            automations::Started::Session(id) => {
                let _ = state.agents.end(id);
            }
            automations::Started::Done { .. } | automations::Started::Failed { .. } => {}
        }
    }
    fn notify(&self, title: &str, text: &str) {
        notify::notice(&self.0, title, text);
    }
    fn warn(&self, title: &str, text: &str) {
        notify::alert(&self.0, title, text);
    }
    fn changed(&self) {
        let _ = self.0.emit("automations-changed", ());
    }
}

/// Sessions whose events never fire event automations: an automation's own, and the task sessions of deleted workflows.
fn fires_no_events(origin: &str) -> bool {
    origin.starts_with("automation:") || origin.starts_with("workflow:")
}

/// An automation run's budget: its own when it has a valid one, never above the settings' cap per agent run
/// (agent::start_task caps a session the same way). The fit check counts this unrounded, so admission never approves less than
/// a run can spend (WIKI-R3; Codex re-review of 55cfab2).
fn run_budget(own: Option<f64>, agent_cap: f64) -> f64 {
    own.filter(|b| b.is_finite() && *b > 0.0).map_or(agent_cap, |b| b.min(agent_cap))
}

/// A wiki rebuild's `--budget`: `run_budget` in whole cents, rounded down, since the flag is written with two decimals and
/// rounding up there would pass more than was admitted or than the cap allows (Codex review of 99ceaea, B1). The epsilon keeps
/// 0.29 from becoming 0.28.
fn rebuild_budget(own: Option<f64>, agent_cap: f64) -> f64 {
    ((run_budget(own, agent_cap) * 100.0 + 1e-9).floor() / 100.0).max(0.0)
}

/// Automations finish on session reports; failed and approved sessions the user started fire event automations. Work that starts sessions runs on its own thread so the conductor never waits on a worktree.
fn orchestration_reports(app: AppHandle) -> conductor::Handler {
    Box::new(move |report| {
        let Some(state) = app.try_state::<AppState>() else { return };
        let report = report.clone();
        let app = app.clone();
        let info = state.agents.info(report.id()).ok();
        std::thread::spawn(move || {
            let state = app.state::<AppState>();
            let doer = AppDoer(app.clone());
            let Some(info) = info else { return };
            let origin = info.origin.clone().unwrap_or_default();
            let ended = match &report {
                agent::Lifecycle::TurnEnded { ok, .. } => Some(*ok),
                agent::Lifecycle::Finished { status, .. } => Some(*status == agent::events::Status::Succeeded),
                _ => None,
            };
            if let (Some(ok), true) = (ended, origin.starts_with("automation:")) {
                let detail = info.summary.clone().or(info.error.clone()).map(|t| agent::events::clip(&t, 300)).unwrap_or_else(|| "Session finished".into());
                state.automations.finished(Some(&info.id), ok, detail, info.cost_usd, &doer);
            }
            // Work an automation started never fires event automations (no loops). A task session of a deleted Workflows run
            // (`workflow:<run>:<task>`, CON-20) cannot be traced to whoever started the run any more, so it fires none either
            // (Codex review of 99ceaea, C2).
            if fires_no_events(&origin) {
                return;
            }
            let (project, repo) = match &info.task {
                agent::scope::AgentTask::Work { project, repo, .. } => (project.clone(), repo.clone()),
                _ => (String::new(), String::new()),
            };
            match &report {
                // A chat session's crash or error ends a turn, not the session; a turn the user stopped is no failure.
                agent::Lifecycle::Finished { status: agent::events::Status::Failed, .. } | agent::Lifecycle::TurnEnded { ok: false, stopped: false, .. } => {
                    let error = info.error.clone().unwrap_or_else(|| "the turn ended with an error".into());
                    let event = format!("A session failed: \"{}\" in {}. Error: {}. Session {}.", info.title, repo, error, &info.id[..8]);
                    state.automations.on_event(&automations::Trigger::SessionFailed, &project, &repo, event, &doer);
                }
                agent::Lifecycle::Reviewed { state: agent::ReviewState::Approved, .. } => {
                    let branch = info.worktree.as_ref().map(|w| w.branch.clone()).unwrap_or_default();
                    let commit = info.review.as_ref().and_then(|r| r.commit.clone()).unwrap_or_default();
                    let event = format!("You approved the session \"{}\" on branch {branch} (commit {}) in {repo}.", info.title, &commit[..7.min(commit.len())]);
                    state.automations.on_event(&automations::Trigger::ReviewApproved, &project, &repo, event, &doer);
                }
                _ => {}
            }
        });
    })
}

/// Work out a system's drift now and keep it as its last drift.
fn drift_now(app: &AppHandle, slug: &str) -> Result<archsuite::Drift, String> {
    let state = app.state::<AppState>();
    let saved = settings::load(&state.settings_path);
    let entry = architecture::system_entry(&state.bridge, slug)?;
    let behind = architecture::staleness(&state.bridge, &state.agents.sessions(), slug).ok().and_then(|s| s.behind);
    let snapshots = architecture::list_snapshots(&state.snapshots_dir, slug).unwrap_or_default().into_iter().take(archsuite::SNAPSHOTS_READ)
        .filter_map(|s| architecture::read_snapshot(&state.snapshots_dir, slug, &s.id).ok().map(|x| (x.taken_at, x.model)))
        .collect();
    let home = dirs::home_dir().ok_or("Could not find your home folder")?;
    let cli = archsuite::locate(saved.architecture_suite_plugin.as_deref(), &home);
    let inputs = archsuite::Inputs { slug, folder: architecture::folder_of(&entry), behind, snapshots, rules: saved.architecture_rules(slug) };
    archsuite::drift(&app.path().app_data_dir().map_err(|e| e.to_string())?, cli, inputs)
}

/// A system's last drift, or a new one when `refresh` (runs the Architecture Suite; seconds).
#[tauri::command]
async fn architecture_drift(app: AppHandle, slug: String, refresh: bool) -> Result<Option<archsuite::Drift>, String> {
    blocking(move || {
        if refresh {
            drift_now(&app, &slug).map(Some)
        } else {
            Ok(archsuite::last_drift(&app.path().app_data_dir().map_err(|e| e.to_string())?, &slug))
        }
    })
    .await
}

/// Set or clear a system's rules file; the file must be an architecture-rules/v1 document.
#[tauri::command]
fn architecture_rules_set(state: State<'_, AppState>, slug: String, path: Option<String>) -> Result<(), String> {
    let path = path.map(|p| p.trim().trim_matches('"').to_string()).filter(|p| !p.is_empty());
    if let Some(p) = &path {
        archsuite::check_rules(std::path::Path::new(p))?;
    }
    settings::update(&state.settings_path, |saved| {
        let mut rules = saved.architecture_rules.take().unwrap_or_default();
        match path {
            Some(p) => rules.insert(slug, p),
            None => rules.remove(&slug),
        };
        saved.architecture_rules = Some(rules);
        Ok(())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutomationView {
    #[serde(flatten)]
    automation: automations::Automation,
    trigger_text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutomationList {
    automations: Vec<AutomationView>,
    templates: Vec<AutomationView>,
    runs: Vec<automations::RunRow>,
}

#[tauri::command]
fn automation_list(state: State<'_, AppState>) -> AutomationList {
    let view = |automation: automations::Automation| AutomationView { trigger_text: automations::trigger_text(&automation.trigger), automation };
    let mut runs = state.automations.all_runs();
    runs.truncate(100);
    AutomationList {
        automations: state.automations.list().into_iter().map(view).collect(),
        templates: automations::templates().into_iter().map(view).collect(),
        runs,
    }
}

#[tauri::command]
async fn automation_put(app: AppHandle, automation: automations::Automation) -> Result<automations::Automation, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let mut automation = automation;
        // Commit capture and role sessions read this repository, so it must be registered for the project (its spelling).
        // Turning one off is always allowed, even when its repository has left Living Memory.
        if let (true, Some(project), Some(repo)) = (automation.enabled, automation.project.as_deref(), automation.repo.as_deref()) {
            let entry = git::project_entry(&state.bridge, project)?;
            automation.repo = Some(agent::scope::project_repo(&entry, repo)?.display().to_string());
        }
        let saved = state.automations.put(automation, agent::now_ms());
        let _ = app.emit("automations-changed", ());
        saved
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutomationSpend {
    daily_usd: f64,
    spent_today: f64,
}

/// Today's automation spending against its daily budget, for Settings > Spend.
#[tauri::command]
fn automation_spend(state: State<'_, AppState>) -> AutomationSpend {
    AutomationSpend { daily_usd: settings::load(&state.settings_path).automation_daily_usd(), spent_today: state.automation_spend.used(agent::now_ms()) }
}

#[tauri::command]
fn automation_delete(app: AppHandle, state: State<'_, AppState>, id: String) -> Result<(), String> {
    let done = state.automations.delete(&id);
    let _ = app.emit("automations-changed", ());
    done
}

/// Run now, start a waiting run, or cancel a run (stopping its session).
#[tauri::command]
async fn automation_act(app: AppHandle, action: String, id: String) -> Result<Option<automations::RunRow>, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let doer = AppDoer(app.clone());
        let row = match action.as_str() {
            "run" => Ok(state.automations.fire(&id, "manual", None, &doer)),
            "approve" => state.automations.approve(&id, &doer).map(Some),
            "cancel" => {
                let row = state.automations.cancel(&id)?;
                if let Some(s) = &row.session {
                    let _ = state.agents.end(s);
                }
                Ok(Some(row))
            }
            _ => Err(format!("Unknown automation action: {action}")),
        };
        let _ = app.emit("automations-changed", ());
        row
    })
    .await
}

/// The roles a chat session can be started in, with their default permission profiles.
#[tauri::command]
fn agent_roles() -> Vec<agent::roles::RoleInfo> {
    agent::roles::list()
}

/// Start an agent session for a task; what it may touch is worked out here, not by the webview.
#[tauri::command]
async fn agent_start(
    state: State<'_, AppState>,
    task: agent::scope::AgentTask,
    prompt: String,
    options: Option<agent::StartOptions>,
) -> Result<agent::SessionInfo, String> {
    let (agents, bridge, path) = (state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    let (worktrees, terminals) = (state.worktrees_dir.clone(), state.terminals_dir.clone());
    blocking(move || agent::start_task(&agents, &bridge, &settings::load(&path), &worktrees, &terminals, task, &prompt, options.unwrap_or_default())).await
}

/// Send a message to an idle interactive session.
#[tauri::command]
async fn agent_send(state: State<'_, AppState>, session_id: String, text: String, options: Option<agent::SendOptions>) -> Result<(), String> {
    let (agents, bridge, path) = (state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    blocking(move || agent::send_task(&agents, &bridge, &settings::load(&path), &session_id, &text, options.unwrap_or_default(), None)).await
}

/// Answer a permission request a session is waiting on.
#[tauri::command]
async fn agent_answer(state: State<'_, AppState>, session_id: String, request_id: String, decision: agent::events::Decision) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.answer(&session_id, &request_id, decision)).await
}

/// Stop the turn a session is working on.
#[tauri::command]
async fn agent_interrupt(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.interrupt(&session_id)).await
}

/// End an interactive session.
#[tauri::command]
async fn agent_end(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.end(&session_id)).await
}

/// The files changed in a session's worktree, with their patches.
#[tauri::command]
async fn agent_files(state: State<'_, AppState>, session_id: String) -> Result<worktree::ChangedFiles, String> {
    let agents = state.agents.clone();
    blocking(move || agents.files(&session_id)).await
}

/// Change the permission mode of an interactive session.
#[tauri::command]
async fn agent_set_policy(state: State<'_, AppState>, session_id: String, policy: agent::scope::PolicyMode) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.set_policy(&session_id, policy)).await
}

/// Give a session a name (trimmed, at most 80 characters; empty clears it).
#[tauri::command]
async fn agent_rename(state: State<'_, AppState>, session_id: String, name: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.amend(&session_id, |info| info.name = agent::clean_name(&name)).map(|_| ())).await
}

/// Remove the worktree of a session that has ended.
#[tauri::command]
async fn agent_remove_worktree(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.remove_worktree(&session_id)).await
}

/// What Hivemind leaves in the user's repositories before an uninstall: session worktrees and `hivemind/*` branches (REG-8, REG-9).
#[tauri::command]
async fn uninstall_inventory(state: State<'_, AppState>) -> Result<uninstall::Inventory, String> {
    let (agents, path) = (state.agents.clone(), state.settings_path.clone());
    blocking(move || uninstall::inventory(&agents.sessions(), &settings::load(&path))).await
}

/// Remove an ended session's worktree, but only when it has no changed files now: the list the user saw may be old.
#[tauri::command]
async fn uninstall_remove_worktree(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || {
        let tree = agents.info(&session_id)?.worktree.ok_or("This session has no worktree")?;
        uninstall::check_clean(&tree)?;
        agents.remove_clean_worktree(&session_id)
    })
    .await
}

/// Delete a `hivemind/*` branch already merged into the repository's default branch.
#[tauri::command]
async fn uninstall_delete_branch(repo: String, branch: String) -> Result<(), String> {
    blocking(move || uninstall::delete_branch(std::path::Path::new(&repo), &branch)).await
}

/// The files a work session changed in its worktree since its review base.
#[tauri::command]
async fn review_files(state: State<'_, AppState>, session_id: String) -> Result<Vec<worktree::FileChange>, String> {
    let (agents, root, bridge, path) = (state.agents.clone(), state.worktrees_dir.clone(), state.bridge.clone(), state.settings_path.clone());
    blocking(move || {
        let (saved, registry) = (settings::load(&path), |slug: &str| git::project_entry(&bridge, slug));
        review::files(&agents, &root, &review::DirectEnv { saved: &saved, registry: &registry }, &session_id)
    })
    .await
}

/// The two versions of one file a work session changed.
#[tauri::command]
async fn review_file(state: State<'_, AppState>, session_id: String, path: String) -> Result<review::FileContents, String> {
    let (agents, root, bridge, settings_path) = (state.agents.clone(), state.worktrees_dir.clone(), state.bridge.clone(), state.settings_path.clone());
    blocking(move || {
        let (saved, registry) = (settings::load(&settings_path), |slug: &str| git::project_entry(&bridge, slug));
        review::file(&agents, &root, &review::DirectEnv { saved: &saved, registry: &registry }, &session_id, &path)
    })
    .await
}

/// Commit the session's edits on its own branch. Never merges, never pushes.
#[tauri::command]
async fn review_approve(state: State<'_, AppState>, session_id: String, message: String) -> Result<String, String> {
    let (agents, root) = (state.agents.clone(), state.worktrees_dir.clone());
    blocking(move || review::approve(&agents, &root, &session_id, &message)).await
}

/// Close a terminal session's program, then commit its edits as `review_approve` does.
#[tauri::command]
async fn review_stop_and_approve(state: State<'_, AppState>, session_id: String, message: String) -> Result<String, String> {
    let (agents, terminals, root) = (state.agents.clone(), state.terminals.clone(), state.worktrees_dir.clone());
    blocking(move || review::stop_and_approve(&agents, &terminals, &root, &session_id, &message)).await
}

/// Write a terminal session's review comments to a file and resume its program with a pointer to it.
#[tauri::command]
async fn review_request_terminal_changes(state: State<'_, AppState>, session_id: String, text: String) -> Result<(), String> {
    let (agents, terminals) = (state.agents.clone(), state.terminals.clone());
    blocking(move || review::request_terminal_changes(&agents, &terminals, &session_id, &text).map(|_| ())).await
}

/// Send the session a message asking for changes.
#[tauri::command]
async fn review_request_changes(state: State<'_, AppState>, session_id: String, text: String) -> Result<(), String> {
    let (agents, bridge, path) = (state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    blocking(move || review::request_changes(&agents, &bridge, &settings::load(&path), &session_id, &text)).await
}

/// Commit the session's edits as a checkpoint and start a read-only Codex reviewer on them. Returns the reviewer's session.
#[tauri::command]
async fn review_ask_codex(state: State<'_, AppState>, session_id: String) -> Result<agent::SessionInfo, String> {
    let (agents, bridge, path) = (state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    let (worktrees, terminals) = (state.worktrees_dir.clone(), state.terminals_dir.clone());
    blocking(move || {
        let saved = settings::load(&path);
        // Before the checkpoint: a missing Codex CLI should leave the session's edits as they are.
        term::launch::program(agent::Engine::Codex, &saved)?;
        review::ask_codex(&agents, &worktrees, &saved, &session_id, |task, prompt, options| {
            agent::start_task(&agents, &bridge, &saved, &worktrees, &terminals, task, prompt, options)
        })
    })
    .await
}

/// Take a session's edits out of the review queue and leave them where they are.
#[tauri::command]
async fn review_dismiss(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || review::dismiss(&agents, &session_id)).await
}

/// Throw the session's edits away: reset its worktree to its review base and remove untracked files.
#[tauri::command]
async fn review_discard(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let (agents, root) = (state.agents.clone(), state.worktrees_dir.clone());
    blocking(move || review::discard(&agents, &root, &session_id)).await
}

/// The full text of one tool result of a session, read back from its raw log.
#[tauri::command]
async fn review_tool_output(state: State<'_, AppState>, session_id: String, tool_use_id: String) -> Result<agent::ToolOutput, String> {
    let agents = state.agents.clone();
    blocking(move || agents.tool_output(&session_id, &tool_use_id)).await
}

/// Look at every session's worktree again, so edits made outside a turn are noticed.
#[tauri::command]
async fn review_refresh(state: State<'_, AppState>) -> Result<usize, String> {
    let (agents, root) = (state.agents.clone(), state.worktrees_dir.clone());
    blocking(move || Ok(review::refresh(&agents, &root))).await
}

/// The local branches of one of a project's repositories (the repository must be registered for the project).
#[tauri::command]
async fn repo_branches(state: State<'_, AppState>, project: String, repo: String) -> Result<git::Branches, String> {
    let bridge = state.bridge.clone();
    blocking(move || {
        let entry = git::project_entry(&bridge, &project)?;
        git::branches(&agent::scope::project_repo(&entry, &repo)?)
    })
    .await
}

#[tauri::command]
async fn agent_cancel(state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let agents = state.agents.clone();
    blocking(move || agents.cancel(&session_id)).await
}

/// Every agent session, newest first.
#[tauri::command]
fn agent_sessions(state: State<'_, AppState>) -> Result<Vec<agent::SessionInfo>, String> {
    Ok(state.agents.sessions())
}

/// One session and its events from `from_seq` on, rebuilt from its stored log.
#[tauri::command]
async fn agent_session(state: State<'_, AppState>, session_id: String, from_seq: u64) -> Result<agent::SessionLog, String> {
    let agents = state.agents.clone();
    blocking(move || agents.session(&session_id, from_seq)).await
}

/// A terminal session's conversation from its CLI's own file; empty until the file exists.
#[tauri::command]
async fn agent_transcript(state: State<'_, AppState>, session_id: String) -> Result<Vec<agent::events::SeqEvent>, String> {
    let terminals = state.terminals.clone();
    blocking(move || terminals.transcript(&session_id)).await
}

/// A terminal session's tokens, cost and plan limits from its CLI's own file.
#[tauri::command]
async fn agent_usage(state: State<'_, AppState>, session_id: String) -> Result<term::usage::Usage, String> {
    let terminals = state.terminals.clone();
    blocking(move || terminals.usage(&session_id)).await
}

/// The conversations a CLI saved for a project checkout or a picked folder, newest 50, including ones started outside
/// Hivemind. The folder comes from the registry or the picker's list, never from a path the webview wrote.
#[tauri::command]
async fn cli_history(state: State<'_, AppState>, engine: agent::Engine, target: term::ShellTarget) -> Result<Vec<term::history::Conversation>, String> {
    let (terminals, agents, bridge, path) = (state.terminals.clone(), state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    blocking(move || {
        let cwd = history_folder(&target, &agents, &bridge, &settings::load(&path))?;
        Ok(terminals.history(engine, &cwd))
    })
    .await
}

fn history_folder(target: &term::ShellTarget, agents: &agent::Manager, bridge: &bridge::Bridge, saved: &settings::Settings) -> Result<PathBuf, String> {
    term::shell_cwd(target, agents, saved, |project, repo| agent::scope::project_repo(&git::project_entry(bridge, project)?, repo))
}

/// Make a Hivemind terminal session of a conversation a CLI saved, in the same folder. It opens in Resume mode.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // one webview argument per setting of the Start screen
async fn agent_import(
    state: State<'_, AppState>,
    engine: agent::Engine,
    cli_id: String,
    target: term::ShellTarget,
    access: Option<agent::access::Access>,
    model: Option<String>,
    effort: Option<String>,
    confirmed_risky: Option<bool>,
) -> Result<agent::SessionInfo, String> {
    let (terminals, agents, bridge, path) = (state.terminals.clone(), state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    let (worktrees, terminal_dir) = (state.worktrees_dir.clone(), state.terminals_dir.clone());
    blocking(move || {
        agent::import_task(&cli_id, &target)?;
        let saved = settings::load(&path);
        let cwd = history_folder(&target, &agents, &bridge, &saved)?;
        let title = terminals
            .history(engine, &cwd)
            .into_iter()
            .find(|conversation| conversation.id == cli_id)
            .map(|conversation| conversation.title)
            .ok_or("That conversation is not saved for this folder")?;
        let options = agent::StartOptions { engine, access, model, effort, confirmed_risky: confirmed_risky.unwrap_or(false), ..Default::default() };
        agent::import_session(&agents, &bridge, &saved, &worktrees, &terminal_dir, &cli_id, &title, &target, options)
    })
    .await
}

/// Whether a CLI is signed in, from its own status command. Never reads or returns credentials.
#[tauri::command]
async fn agent_auth_status(state: State<'_, AppState>, engine: agent::Engine) -> Result<term::auth::AuthStatus, String> {
    let path = state.settings_path.clone();
    blocking(move || Ok(term::auth::status(engine, &settings::load(&path)))).await
}

fn raw(output: Channel<InvokeResponseBody>) -> term::Output {
    Arc::new(move |bytes| output.send(InvokeResponseBody::Raw(bytes)).is_ok())
}

/// Attach to a session's terminal, show its saved history, and start its program when asked.
#[tauri::command]
async fn term_open(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
    start: Option<term::StartMode>,
    replay: bool,
    output: Channel<InvokeResponseBody>,
) -> Result<term::TermInfo, String> {
    let terminals = state.terminals.clone();
    blocking(move || terminals.open(&session_id, cols, rows, start, replay, raw(output))).await
}

/// Open the CLI's own sign-in in a terminal of its own.
#[tauri::command]
async fn term_login(state: State<'_, AppState>, engine: agent::Engine, cols: u16, rows: u16, output: Channel<InvokeResponseBody>) -> Result<term::TermInfo, String> {
    let terminals = state.terminals.clone();
    blocking(move || terminals.login(engine, cols, rows, raw(output))).await
}

/// Open a PowerShell tab in a session's folder, a project's checkout or a picked folder.
#[tauri::command]
async fn term_shell(state: State<'_, AppState>, target: term::ShellTarget, cols: u16, rows: u16, output: Channel<InvokeResponseBody>) -> Result<term::TermInfo, String> {
    let (terminals, agents, bridge, path) = (state.terminals.clone(), state.agents.clone(), state.bridge.clone(), state.settings_path.clone());
    blocking(move || {
        let cwd = term::shell_cwd(&target, &agents, &settings::load(&path), |project, repo| {
            agent::scope::project_repo(&git::project_entry(&bridge, project)?, repo)
        })?;
        terminals.shell(cwd, cols, rows, raw(output))
    })
    .await
}

#[tauri::command]
async fn term_write(state: State<'_, AppState>, id: String, data: String) -> Result<(), String> {
    let terminals = state.terminals.clone();
    blocking(move || terminals.write(&id, data.as_bytes())).await
}

#[tauri::command]
async fn term_resize(state: State<'_, AppState>, id: String, cols: u16, rows: u16) -> Result<(), String> {
    let terminals = state.terminals.clone();
    blocking(move || terminals.resize(&id, cols, rows)).await
}

/// Close a terminal; this can wait up to 3 seconds for the program to leave.
#[tauri::command]
async fn term_close(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let terminals = state.terminals.clone();
    blocking(move || {
        terminals.close(&id);
        Ok(())
    })
    .await
}

/// The terminals with a running program.
#[tauri::command]
fn term_list(state: State<'_, AppState>) -> Vec<term::TermInfo> {
    state.terminals.list()
}

/// The user looked at a terminal: clear its attention.
#[tauri::command]
fn term_seen(state: State<'_, AppState>, id: String) {
    notify::forget(&id);
    state.terminals.seen(&id);
}

/// The window was just hidden to the tray: tell the user once (the page keeps the flag).
#[tauri::command]
fn notify_tray(app: AppHandle) {
    notify::tray(&app);
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Settings {
    settings::load(&state.settings_path)
}

/// The zoom of every window, 1.0 for 100%.
#[tauri::command]
fn ui_zoom(state: State<'_, AppState>) -> f64 {
    settings::load(&state.settings_path).ui_zoom()
}

/// Zoom every window and keep it for the next start; returns the zoom kept (clamped to 50% to 200%).
#[tauri::command]
fn ui_zoom_set(app: AppHandle, state: State<'_, AppState>, zoom: f64) -> Result<f64, String> {
    appearance::set(&app, &state.settings_path, zoom)
}

/// The theme, document background, document text size and default note mode (DESK-11), each null when not set.
#[tauri::command]
fn appearance_get(state: State<'_, AppState>) -> appearance::Appearance {
    appearance::get(&settings::load(&state.settings_path))
}

/// Check and keep one appearance value (for example key "theme", value "emerald") and tell every window with `appearance`.
#[tauri::command]
fn appearance_set(app: AppHandle, state: State<'_, AppState>, key: String, value: serde_json::Value) -> Result<(), String> {
    appearance::set_value(&app, &state.settings_path, &key, &value, false).map(|_| ())
}

/// Like `appearance_set`, but only when the key has no value yet: a window moving its old localStorage copy into the settings
/// file uses it, so two windows or a late move never replace a choice. Returns whether it wrote.
#[tauri::command]
fn appearance_init(app: AppHandle, state: State<'_, AppState>, key: String, value: serde_json::Value) -> Result<bool, String> {
    appearance::set_value(&app, &state.settings_path, &key, &value, true)
}

/// The keyboard shortcuts the user changed (DESK-KEYS), by shortcut id.
#[tauri::command]
fn shortcuts_get(state: State<'_, AppState>) -> std::collections::BTreeMap<String, String> {
    shortcuts::get(&settings::load(&state.settings_path))
}

/// Keep one changed shortcut (null goes back to the default) and tell every window with `shortcuts`. Returns all of them.
#[tauri::command]
fn shortcuts_set(app: AppHandle, state: State<'_, AppState>, id: String, combo: Option<String>) -> Result<std::collections::BTreeMap<String, String>, String> {
    shortcuts::set(&app, &state.settings_path, &id, combo.as_deref())
}

/// Go back to every default shortcut and tell every window.
#[tauri::command]
fn shortcuts_reset(app: AppHandle, state: State<'_, AppState>) -> Result<std::collections::BTreeMap<String, String>, String> {
    shortcuts::reset(&app, &state.settings_path)
}

/// What a Settings form save keeps: the folder list changes only through the native picker, the rules files only through
/// architecture_rules_set, the zoom only through ui_zoom_set, the appearance only through appearance_set and the shortcuts
/// only through shortcuts_set, so a form opened earlier never undoes them.
fn settings_to_save(previous: &Settings, value: Settings) -> Result<Settings, String> {
    let mut value = folders::keep(previous, value);
    value.architecture_rules = previous.architecture_rules.clone();
    value.ui_zoom = previous.ui_zoom;
    value.theme = previous.theme.clone();
    value.document_background = previous.document_background.clone();
    value.document_size = previous.document_size;
    value.document_zoom = previous.document_zoom.clone();
    value.default_mode = previous.default_mode.clone();
    value.spellcheck = previous.spellcheck;
    value.ui_font = previous.ui_font.clone();
    value.doc_font = previous.doc_font.clone();
    value.mono_font = previous.mono_font.clone();
    value.doc_line_height = previous.doc_line_height;
    value.doc_width = previous.doc_width.clone();
    value.density = previous.density.clone();
    value.shortcuts = previous.shortcuts.clone();
    if !value.shows(agent::Engine::Claude) && !value.shows(agent::Engine::Codex) {
        return Err("Keep at least one engine shown.".into());
    }
    for (project, commands) in value.allowed_commands.iter().flatten() {
        for command in commands {
            agent::scope::check_command(command).map_err(|e| format!("{project}: {e}"))?;
        }
    }
    Ok(value)
}

#[tauri::command]
fn save_settings(app: AppHandle, state: State<'_, AppState>, value: Settings) -> Result<(), String> {
    let (previous, value) = settings::update(&state.settings_path, |saved| {
        let previous = saved.clone();
        let value = settings_to_save(&previous, value)?;
        *saved = value.clone();
        Ok((previous, value))
    })?;
    *state.shortcut_error.lock().unwrap() = capture::apply_shortcut(&app, value.capture_shortcut().as_deref()).err();
    // Only a change of interpreter, script or store needs a new Living Memory process.
    if (&previous.python, &previous.script, &previous.root) != (&value.python, &value.script, &value.root) {
        *state.watcher.lock().unwrap() = None;
        // Never waits for a request in progress, so a stuck Living Memory cannot block this save (LM-1).
        state.bridge.reconfigure(settings::resolve(&value, |k| std::env::var(k).ok()));
    }
    Ok(())
}

/// Ask the user for a folder with the native dialog and remember it. None when the dialog was cancelled.
#[tauri::command]
async fn folder_pick(app: AppHandle, state: State<'_, AppState>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let path = state.settings_path.clone();
    // A blocking dialog must not run on the main thread.
    blocking(move || match app.dialog().file().blocking_pick_folder() {
        None => Ok(None),
        Some(picked) => folders::add(&path, &picked.into_path().map_err(|e| e.to_string())?).map(Some),
    })
    .await
}

/// The themes the exported page can start in (the app's own: `src/lib/theme.ts`).
const WIKI_THEMES: [&str; 3] = ["purple", "emerald", "emerald-light"];

/// The `wiki` argv that writes the page to `path`, starting in `theme` when one is given (the page sends it only when the connected
/// Living Memory has `--theme`; an older one rejects the flag). It runs as the main actor: a viewer may not write files.
/// `agent` exports the agent-written edition; `project` narrows either edition to one project; `archived` only applies to the structured one.
fn wiki_export_argv(domain: &str, path: &str, archived: bool, agent: bool, project: Option<&str>, theme: Option<&str>) -> Result<Vec<String>, String> {
    if let Some(theme) = theme.filter(|t| !WIKI_THEMES.contains(t)) {
        return Err(format!("Unknown theme {theme:?}"));
    }
    let mut argv: Vec<String> = ["wiki", "--domain", domain, "--out", path].map(String::from).into();
    if agent {
        argv.push("--agent".into());
    } else if archived {
        argv.push("--archived".into());
    }
    if let Some(project) = project {
        argv.extend(["--project".into(), project.into()]);
    }
    if let Some(theme) = theme {
        argv.extend(["--theme".into(), theme.into()]);
    }
    Ok(argv)
}

/// The save dialog's suggested name: the domain (and project) with anything but letters, digits, `-`, `_` and `.` replaced.
fn wiki_file_name(domain: &str, agent: bool, project: Option<&str>) -> String {
    let safe = |s: &str| -> String { s.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect() };
    let project = project.map(|p| format!("-{}", safe(p))).unwrap_or_default();
    format!("{}{project}-{}wiki.html", safe(domain), if agent { "agent-" } else { "" })
}

/// Export a domain's wiki as one HTML file. A native save dialog picks the path (so the webview never supplies one), Living Memory
/// writes the file, and it opens in the default browser. None when the dialog was cancelled.
#[tauri::command]
async fn wiki_export(app: AppHandle, state: State<'_, AppState>, domain: String, archived: bool, agent: bool, project: Option<String>, theme: Option<String>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    use tauri_plugin_opener::OpenerExt;
    let bridge = state.bridge.clone();
    blocking(move || {
        // Refuse an unknown theme before asking where to save.
        wiki_export_argv(&domain, "", archived, agent, project.as_deref(), theme.as_deref())?;
        let Some(picked) = app.dialog().file().add_filter("HTML page", &["html"]).set_file_name(wiki_file_name(&domain, agent, project.as_deref())).blocking_save_file() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
        let reply = bridge.call(&wiki_export_argv(&domain, &path, archived, agent, project.as_deref(), theme.as_deref())?, None)?;
        if reply.exit_code != 0 {
            let message = reply.error.get("message").and_then(Value::as_str).map(String::from);
            return Err(message.unwrap_or_else(|| format!("Living Memory exited with code {}", reply.exit_code)));
        }
        app.opener().open_path(&path, None::<&str>).map_err(|e| format!("Saved {path}, but could not open it: {e}"))?;
        Ok(Some(path))
    })
    .await
}

/// The Living Memory call that stores `logo` (a file path) as a brand: a project's when `owner` is a slug, else the store default.
/// A project edit keeps its name when `name` is empty (a missing `name` there means none); the default brand needs a name.
fn brand_logo_call(owner: Option<&str>, name: Option<&str>, logo: &str) -> Result<(Vec<String>, Option<String>), String> {
    let name = name.map(str::trim).filter(|n| !n.is_empty());
    match owner {
        Some(slug) => {
            let mut brand = serde_json::json!({ "logo": logo });
            if let Some(name) = name {
                brand["name"] = name.into();
            }
            Ok((vec!["project".into(), "update".into()], Some(serde_json::json!({ "slug": slug, "brand": brand }).to_string())))
        }
        None => {
            let name = name.ok_or("The default brand needs a name before it can have a logo")?;
            Ok((["config", "set", "brand"].map(String::from).into_iter().chain([serde_json::json!({ "name": name, "logo": logo }).to_string()]).collect(), None))
        }
    }
}

/// Pick a logo image with a native dialog (so the webview never supplies a path) and store it as a brand through Living Memory,
/// which checks and copies the file. `owner` is a project slug, None the default brand. None when the dialog was cancelled;
/// otherwise Living Memory's receipt.
#[tauri::command]
async fn brand_logo(app: AppHandle, state: State<'_, AppState>, owner: Option<String>, name: Option<String>) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    let bridge = state.bridge.clone();
    blocking(move || {
        // Refuse a default brand without a name before asking for a file.
        brand_logo_call(owner.as_deref(), name.as_deref(), "")?;
        let Some(picked) = app.dialog().file().add_filter("Image", &["png", "jpg", "jpeg", "gif", "webp", "svg"]).blocking_pick_file() else {
            return Ok(None);
        };
        let path = picked.into_path().map_err(|e| e.to_string())?.to_string_lossy().into_owned();
        let (argv, stdin) = brand_logo_call(owner.as_deref(), name.as_deref(), &path)?;
        let reply = bridge.call(&argv, stdin.as_deref())?;
        if reply.exit_code != 0 {
            let message = reply.error.get("message").and_then(Value::as_str).map(String::from);
            return Err(message.unwrap_or_else(|| format!("Living Memory exited with code {}", reply.exit_code)));
        }
        Ok(Some(reply.result))
    })
    .await
}

/// Build the agent-written wiki (or dry-run it: the calls and budget it would use, spending nothing). It runs as its own Living
/// Memory process, not through the bridge, so a build of minutes blocks nothing. A real build reports `wiki-build-progress` events
/// and `wiki-build-done`; one real build runs at a time (a dry run does not count). It is refused while Claude Code is hidden in
/// Settings, a dry run too. `LIVING_MEMORY_CLAUDE` is set to the Claude Code program Hivemind uses for its own sessions, when that
/// is an absolute path to an executable. Returns Living Memory's result object.
#[tauri::command]
async fn wiki_agent_build(app: AppHandle, state: State<'_, AppState>, domain: String, project: Option<String>, restructure: bool, dry_run: bool) -> Result<Value, String> {
    let launch = state.bridge.launch();
    let settings_path = state.settings_path.clone();
    blocking(move || {
        let saved = settings::load(&settings_path);
        wiki_build::check_shown(&saved)?;
        let emit = |name: &str, payload: Value| {
            let _ = app.emit(name, payload);
        };
        // Looked up inside `run`, once the build holds its slot (`claude --version` can take seconds), and not at all for a dry run.
        let claude = || wiki_build::claude_override(&agent::claude::available(&saved)).map(String::from);
        // A manual build passes no budget, so Living Memory's own default applies.
        wiki_build::run(&emit, &launch, &domain, project.as_deref(), None, restructure, dry_run, &claude)
    })
    .await
}

/// The wiki build running now (`{ domain, scope }`), or null.
#[tauri::command]
fn wiki_agent_running() -> Option<Value> {
    wiki_build::active()
}

/// Stop the running wiki build. The pages it already wrote are kept.
#[tauri::command]
fn wiki_agent_cancel() {
    wiki_build::cancel();
}

/// Take a folder out of the remembered list.
#[tauri::command]
async fn folder_forget(state: State<'_, AppState>, path: String) -> Result<(), String> {
    let settings_path = state.settings_path.clone();
    blocking(move || folders::forget(&settings_path, &path)).await
}

#[tauri::command]
fn capture_status(state: State<'_, AppState>) -> CaptureStatus {
    let saved = settings::load(&state.settings_path);
    CaptureStatus {
        shortcut: saved.capture_shortcut(),
        error: state.shortcut_error.lock().unwrap().clone(),
        close_to_tray: saved.close_to_tray.unwrap_or(true),
    }
}

#[tauri::command]
fn show_main(app: AppHandle) {
    capture::show_main(&app);
}

/// Exit the app; `RunEvent::Exit` stops the programs it started.
#[tauri::command]
fn app_quit(app: AppHandle) {
    app.exit(0);
}

/// The page answered a tray Quit and asks the user itself, so a second tray Quit does not exit without asking.
#[tauri::command]
fn quit_ack() {
    capture::quit_ack();
}

#[tauri::command]
fn draft_put(state: State<'_, AppState>, key: String, value: Value) -> Result<(), String> {
    drafts::put(&state.drafts_dir, &key, &value)
}

#[tauri::command]
fn draft_get(state: State<'_, AppState>, key: String) -> Result<Option<Value>, String> {
    drafts::get(&state.drafts_dir, &key)
}

#[tauri::command]
fn draft_delete(state: State<'_, AppState>, key: String) -> Result<(), String> {
    drafts::delete(&state.drafts_dir, &key)
}

#[tauri::command]
fn draft_list(state: State<'_, AppState>) -> Vec<Value> {
    drafts::list(&state.drafts_dir)
}

// ---- Executive workspace: operational records, grounded drafting, briefings, capture and the executive chat. ----

fn today() -> chrono::NaiveDate {
    chrono::Local::now().date_naive()
}

/// What an executive call needs: Claude Code (the calls run on it) and the daily cap the reviewer shares.
fn exec_deps<'a>(state: &'a AppState, saved: &Settings) -> Result<executive::Deps<'a>, String> {
    if !saved.shows(agent::Engine::Claude) {
        return Err("Briefings and capture run on Claude Code, which is hidden in Settings. Show it again to use them.".into());
    }
    Ok(executive::Deps {
        claude: agent::claude::available(saved)?,
        allow_managed: saved.claude_under_managed_policy(),
        ledger: state.learning.ledger(),
        cap: saved.learning_daily_usd(),
        call_usd: saved.executive_calls_usd(),
        cancel: None,
    })
}

#[tauri::command]
fn exec_list(state: State<'_, AppState>, kind: String) -> Result<Vec<Value>, String> {
    state.executive.list(&kind)
}

#[tauri::command]
fn exec_put(app: AppHandle, state: State<'_, AppState>, kind: String, record: Value) -> Result<Value, String> {
    let saved = state.executive.put(&kind, record, agent::now_ms())?;
    let _ = app.emit("executive-changed", &kind);
    Ok(saved)
}

#[tauri::command]
fn exec_delete(app: AppHandle, state: State<'_, AppState>, kind: String, id: String) -> Result<(), String> {
    state.executive.delete(&kind, &id)?;
    let _ = app.emit("executive-changed", &kind);
    Ok(())
}

#[tauri::command]
async fn exec_brief(app: AppHandle, kind: String, project: Option<String>, days: Option<u32>) -> Result<Value, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let saved = settings::load(&state.settings_path);
        let deps = exec_deps(&state, &saved)?;
        let record = executive::brief(&executive::viewer(&state.bridge), &state.executive, &deps, &kind, project.as_deref(), days.unwrap_or(7), "manual", today())?;
        let _ = app.emit("executive-changed", "briefing");
        Ok(record)
    })
    .await
}

/// Extract decisions, commitments, risks and the rest from pasted text into a capture batch. None: nothing worth keeping.
#[tauri::command]
async fn exec_extract(app: AppHandle, text: String, project: Option<String>, label: Option<String>) -> Result<Option<Value>, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let saved = settings::load(&state.settings_path);
        let label = label.filter(|l| !l.trim().is_empty()).unwrap_or_else(|| format!("Quick capture, {}", today()));
        let source = executive::Source { kind: "paste".into(), label, session: None, upto: None };
        let staged = executive::extract(&executive::viewer(&state.bridge), &state.executive, &exec_deps(&state, &saved)?, &text, project.as_deref(), source, today())?;
        let _ = app.emit("executive-changed", "capture");
        Ok(staged)
    })
    .await
}

/// Start the executive chat about `project` (or all projects).
#[tauri::command]
async fn exec_agent_start(app: AppHandle, project: Option<String>, prompt: String, options: agent::StartOptions) -> Result<agent::SessionInfo, String> {
    blocking(move || {
        let state = app.state::<AppState>();
        let saved = settings::load(&state.settings_path);
        let lm = executive::viewer(&state.bridge);
        let briefing = executive::agent_briefing(&lm, &state.executive, project.as_deref(), today())?;
        let domains: Vec<String> = executive::bound_domains(&lm, project.as_deref())?.into_iter().collect();
        agent::start_executive(&state.agents, &state.bridge, &saved, &state.executive.agent_dir(), project, &domains, briefing, &prompt, options)
    })
    .await
}

/// Extract what an executive conversation decided, committed to or learned into capture batches. Each capture takes the
/// finished turns after the last batch from this conversation (when it ends, and whenever the user asks); asked for with
/// nothing new, it takes the whole conversation again. Returns the first batch staged. A failed extraction moves no
/// cursor past its turns, so the next capture retries them.
fn capture_session(app: &AppHandle, id: &str, manual: bool) -> Result<Option<Value>, String> {
    let state = app.state::<AppState>();
    // A manual capture while one runs is refused; the session-end capture waits its turn and then reads the log again.
    let _claim = if manual {
        state.capturing.claim(id).ok_or("This conversation is already being captured")?
    } else {
        state.capturing.wait(id)
    };
    let saved = settings::load(&state.settings_path);
    let mut covered = executive::captured_upto(&state.executive.list("capture")?, id).max(state.executive.capture_cursor(id));
    let (mut again, mut first) = (manual, None);
    // One transcript the extractor reads whole at a time, oldest first; the cursor moves only past what was sent.
    loop {
        let log = state.agents.session(id, 0)?;
        let agent::scope::AgentTask::Executive { project } = &log.info.task else { return Err("Only executive conversations are captured here".into()) };
        let busy = matches!(log.info.status, agent::events::Status::Running | agent::events::Status::Waiting);
        let Some((window, later)) = executive::session_window(covered, &log.events, again, busy) else { break };
        again = false;
        let title = if later { format!("{} (continued after an earlier capture)", log.info.title) } else { log.info.title.clone() };
        let part = &window[..executive::transcript_fits(&title, window)];
        let upto = part.last().map(|e| e.seq);
        let source = executive::Source { kind: "agent-session".into(), label: log.info.title.clone(), session: Some(id.to_string()), upto };
        let text = executive::transcript(&title, part);
        let staged = executive::extract(&executive::viewer(&state.bridge), &state.executive, &exec_deps(&state, &saved)?, &text, project.as_deref(), source, today())?;
        let _ = app.emit("executive-changed", "capture");
        first = first.or(staged);
        // Saved even when the part yielded nothing, so it is not paid for again; an error above leaves it unchanged.
        if let Some(upto) = upto {
            state.executive.set_capture_cursor(id, upto)?;
        }
        covered = upto;
    }
    Ok(first)
}

#[tauri::command]
async fn exec_session_capture(app: AppHandle, id: String) -> Result<Option<Value>, String> {
    blocking(move || capture_session(&app, &id, true)).await
}

/// When an executive conversation ends, what it decided and committed to goes to the capture inbox for review.
fn executive_reports(app: AppHandle) -> conductor::Handler {
    Box::new(move |report| {
        let agent::Lifecycle::Finished { id, .. } = report else { return };
        let Some(state) = app.try_state::<AppState>() else { return };
        if !state.agents.session(id, u64::MAX).is_ok_and(|log| matches!(log.info.task, agent::scope::AgentTask::Executive { .. })) {
            return;
        }
        let (app, id) = (app.clone(), id.clone());
        std::thread::spawn(move || {
            match capture_session(&app, &id, false) {
                Ok(Some(_)) => notify::session(&app, &id, "Executive assistant", "What this conversation decided is ready to review in Inbox"),
                Ok(None) => {}
                Err(e) => notify::session(&app, &id, "Executive assistant", &format!("Could not capture what this conversation decided ({e}). Capture it again from the conversation.")),
            }
        });
    })
}

const EXPORT_KINDS: [(&str, &str); 2] = [("md", "Markdown"), ("txt", "Plain text")];

/// Save a draft or a briefing where the user picks. `format` is md or txt; the content is written as given.
#[tauri::command]
async fn exec_export(app: AppHandle, name: String, format: String, content: String) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (ext, label) = EXPORT_KINDS.into_iter().find(|(e, _)| *e == format).ok_or_else(|| format!("Unknown export format: {format}"))?;
    blocking(move || {
        let stem: String = name.chars().map(|c| if c.is_alphanumeric() || c == ' ' || c == '-' { c } else { '-' }).collect();
        let stem: String = stem.trim().chars().take(80).collect();
        let file = format!("{}.{ext}", if stem.is_empty() { "draft" } else { &stem });
        let Some(picked) = app.dialog().file().add_filter(label, &[ext]).set_file_name(file).blocking_save_file() else { return Ok(None) };
        let path = picked.into_path().map_err(|e| e.to_string())?;
        std::fs::write(&path, content).map_err(|e| e.to_string())?;
        Ok(Some(path.display().to_string()))
    })
    .await
}

/// Toasts for chat sessions: waiting for an approval, a finished turn, a finished background session. A terminal session
/// has its own, from the terminal's signals.
fn session_notices(app: AppHandle) -> conductor::Handler {
    Box::new(move |report| {
        let Some(text) = notify::session_text(report) else { return };
        let Some(state) = app.try_state::<AppState>() else { return };
        let Ok(info) = state.agents.info(report.id()) else { return };
        if info.interface == agent::Interface::Chat {
            notify::session(&app, &info.id, info.name.as_deref().unwrap_or(&info.title), text);
        }
    })
}

/// Hook mode (`--hivemind-signal <event>`): Some(exit code) when this run is a hook, which opens no window.
pub fn hook_main(args: &[String]) -> Option<i32> {
    term::signal::hook_main(args)
}

/// A message for a launch that has no window of its own (it exits right after).
#[cfg(windows)]
fn tell(text: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONINFORMATION, MB_OK};
    let wide = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    let (text, title) = (wide(text), wide("Hivemind"));
    // SAFETY: both strings are NUL-terminated UTF-16 that outlive the call; there is no owner window.
    unsafe { MessageBoxW(std::ptr::null_mut(), text.as_ptr(), title.as_ptr(), MB_OK | MB_ICONINFORMATION) };
}

#[cfg(not(windows))]
fn tell(text: &str) {
    eprintln!("{text}");
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // First, so a panic in anything below is logged (once the log plugin is up) before the process aborts.
    diagnostics::install_panic_hook();
    // Before any thread: a macOS app launched from Finder has launchd's short PATH and no LANG.
    shell_env::hydrate();
    let context = tauri::generate_context!();
    // Before the builder: a log folder that cannot be written must not stop the start.
    let log_plan = diagnostics::prepare_log(&context.config().identifier);
    // Before any window or writer: a second copy would overwrite this one's records (EXEC-7, EXEC-12). A launch that finds
    // the data folder taken brings the running copy to the front and exits.
    let data_dir = dirs::data_dir().unwrap_or_default().join(&context.config().identifier);
    // Files Explorer asked this launch to open ("Open with", a double-click on an associated type).
    let cwd = std::env::current_dir().unwrap_or_default();
    let launch = opens::launch_paths(std::env::args_os().skip(1), &cwd);
    let owner = match instance::claim(&data_dir) {
        Ok(instance::Claim::Owner(owner)) => owner,
        Ok(instance::Claim::Taken) => {
            let wait = std::time::Duration::from_secs(5);
            if launch.is_empty() {
                if !instance::knock(&data_dir, wait) {
                    eprintln!("Hivemind is already running but did not answer; this copy exits.");
                }
            } else {
                let request = instance::Knock {
                    v: 1,
                    id: Some(uuid::Uuid::new_v4().simple().to_string()),
                    open: launch.iter().map(|p| p.display().to_string()).collect(),
                    cwd: Some(cwd.display().to_string()),
                };
                match instance::knock_open(&data_dir, &request, wait) {
                    instance::Delivery::Opened => {}
                    instance::Delivery::RaisedOnly => tell("Hivemind is running but did not take the files. If it is an older version, restart Hivemind to open them."),
                    instance::Delivery::NoAnswer => eprintln!("Hivemind is already running but did not answer; this copy exits."),
                }
            }
            std::process::exit(0);
        }
        Err(e) => {
            eprintln!("Hivemind could not claim its data folder {}: {e}", data_dir.display());
            std::process::exit(1);
        }
    };
    let open_queue = Arc::new(opens::OpenQueue::default());
    open_queue.push(None, launch);
    let state_queue = open_queue.clone();
    #[cfg(target_os = "macos")]
    let finder_queue = open_queue.clone();
    tauri::Builder::default()
        // First, so every later plugin and the setup below can log.
        .plugin(diagnostics::log_plugin(log_plan))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        // Size, position and maximised state come back at the next start (DESK-WIN). Never visibility: the window may
        // have been hidden to the tray. The capture window always opens centred.
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::SIZE
                        | tauri_plugin_window_state::StateFlags::POSITION
                        | tauri_plugin_window_state::StateFlags::MAXIMIZED,
                )
                .with_denylist(&[capture::WINDOW])
                .build(),
        )
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        let _ = capture::show_capture(app);
                    }
                })
                .build(),
        )
        .setup(move |app| {
            log::info!("Hivemind {} started", app.package_info().version);
            // The claim covers the folder this app writes, or nothing is guarded.
            if app.path().app_data_dir()? != data_dir {
                return Err(format!("Hivemind claimed {} but writes {}", data_dir.display(), app.path().app_data_dir()?.display()).into());
            }
            let shown = app.handle().clone();
            owner.serve(move |knock| {
                // Queued as given and checked when the webview takes them, and the window comes forward on its own
                // thread, so the launch gets its answer at once (Codex review of 52051c8, I2).
                let paths = opens::knock_paths(&knock.open, knock.cwd.as_deref());
                let any = !paths.is_empty();
                open_queue.push(knock.id.as_deref(), paths);
                let shown = shown.clone();
                std::thread::spawn(move || {
                    capture::show_main(&shown);
                    if any {
                        let _ = shown.emit("open-requested", ());
                    }
                });
            });
            files::guard::set_app_dirs(vec![app.path().app_data_dir()?, app.path().app_config_dir()?, app.path().app_local_data_dir()?]);
            let settings_path = app.path().app_config_dir()?.join("settings.json");
            let drafts_dir = app.path().app_data_dir()?.join("drafts");
            drafts::migrate(&drafts_dir);
            let sessions_dir = app.path().app_data_dir()?.join("agent-sessions");
            let worktrees_dir = app.path().app_data_dir()?.join("worktrees");
            let terminals_dir = app.path().app_data_dir()?.join("terminals");
            let snapshots_dir = architecture::snapshots_root(&sessions_dir);
            let saved = settings::load(&settings_path);
            // The main window starts hidden (tauri.conf.json), so it is first seen at its restored size and zoom.
            if let Some(main) = app.get_webview_window("main") {
                appearance::apply_to(&main, saved.ui_zoom());
                let _ = main.show();
            }
            let launch = settings::resolve(&saved, |k| std::env::var(k).ok());
            // A taken or invalid hotkey must not stop the app; the settings screen shows why.
            let shortcut_error = capture::apply_shortcut(app.handle(), saved.capture_shortcut().as_deref()).err();
            if capture::tray(app.handle()).is_err() {
                log::warn!("tray icon: could not be created");
            }
            let events = app.handle().clone();
            let exits = app.handle().clone();
            let (reports, report_queue) = conductor::queue();
            let agents = agent::Manager::new(
                sessions_dir,
                Arc::new(agent::claude::ClaudeCode),
                Arc::new(agent::codex::Codex),
                Arc::new(move |emit| {
                    let _ = match emit {
                        agent::Emit::Event(event) => events.emit("agent-event", event),
                        agent::Emit::SessionsChanged => events.emit("agent-sessions-changed", ()),
                        agent::Emit::Lifecycle(report) => {
                            let _ = reports.send(report);
                            Ok(())
                        }
                    };
                }),
            );
            let terminals = term::Manager::new(
                terminals_dir.clone(),
                agents.clone(),
                settings_path.clone(),
                Arc::new(move |emit| {
                    match emit {
                        term::Emit::Exit(exit) => {
                            let _ = exits.emit("term-exit", exit);
                        }
                        term::Emit::Attention { id, kind, title } => {
                            let _ = exits.emit("term-attention", TermAttention { id: id.clone(), kind });
                            if let Some(kind) = kind {
                                notify::terminal(&exits, &id, &title, kind);
                            }
                        }
                    }
                }),
            );
            app.manage(AppState {
                bridge: Arc::new(Bridge::new(launch)),
                settings_path,
                drafts_dir,
                history_dir: app.path().app_data_dir()?.join("history"),
                worktrees_dir,
                terminals_dir,
                snapshots_dir,
                agents,
                terminals,
                learning: learning::Learning::new(app.path().app_data_dir()?.join("learning")),
                automation_spend: learning::Ledger::new(app.path().app_data_dir()?.join("automation-spend.json")),
                automations: Arc::new(automations::Automations::new(app.path().app_data_dir()?)),
                skills: skills::Skills::new(app.path().app_data_dir()?.join("skills"), skills::default_targets()),
                executive: executive::Store::new(app.path().app_data_dir()?.join("executive")),
                capturing: executive::Claims::default(),
                watcher: Mutex::new(None),
                skill_watcher: Mutex::new(None),
                skill_sync: skillsync::Queue::default(),
                shortcut_error: Mutex::new(shortcut_error),
                notebooks: notebooks::Registry::new(app.path().app_data_dir()?.join("notebooks.json")),
                notebook_meta_dir: app.path().app_data_dir()?.join("notebook-meta"),
                notebook_watcher: Mutex::new(None),
                store_root: Mutex::new(None),
                open_queue: state_queue.clone(),
                grants: opens::Grants::new(app.path().app_data_dir()?.join("open-files.json")),
                assets: assets::AssetGrants::default(),
                dropped_folders: Mutex::new(Vec::new()),
                dropped_files: opens::DroppedFiles::default(),
                lm_staging: app.path().app_data_dir()?.join("lm-staging"),
                index: {
                    let progress = app.handle().clone();
                    notes_index::Index::start(&app.path().app_data_dir()?.join("notes-index"), Arc::new(move |p| {
                        let _ = progress.emit("index-progress", p);
                    }))
                },
                bigfiles: bigfile::Viewers::default(),
                replace_undos: replace::Undos::default(),
            });
            lmdoc::clear_staging(&app.state::<AppState>().lm_staging);
            studio::rewatch(app.handle());
            conductor::run(report_queue, vec![session_notices(app.handle().clone()), learning_reports(app.handle().clone()), orchestration_reports(app.handle().clone()), executive_reports(app.handle().clone())]);
            {
                let state = app.state::<AppState>();
                state.automations.clone().run_scheduler(Arc::new(AppDoer(app.handle().clone())));
            }
            let (state, sampled) = (app.handle().clone(), app.handle().clone());
            resources::watch(
                move || state.try_state::<AppState>().map(|s| [s.agents.pids(), s.terminals.pids()].concat()).unwrap_or_default(),
                move |usage| {
                    let _ = sampled.emit("agent-resources", usage);
                },
            );
            if cfg!(target_os = "macos") {
                app.set_menu(capture::macos_menu(app.handle())?)?;
                app.on_menu_event(|app, event| {
                    if event.id() == capture::APP_QUIT {
                        capture::ask_quit(app);
                    }
                });
            }
            Ok(())
        })
        // Pictures and PDFs beside a page (NS-1B). The handler reads files, so it answers off the main thread.
        .register_asynchronous_uri_scheme_protocol(assets::SCHEME, |ctx, request, responder| {
            let app = ctx.app_handle().clone();
            let label = ctx.webview_label().to_string();
            std::thread::spawn(move || {
                let state = app.state::<AppState>();
                let protected = studio::protected(&state);
                let response = assets::serve(&request, &label, &state.assets, &protected);
                // WKWebView can cancel a task between Wry's response, data and finish calls when they come from a worker
                // thread (wry#1856), so on macOS the answer goes from the main thread in one step. Reading stays here.
                if cfg!(target_os = "macos") {
                    let _ = app.run_on_main_thread(move || responder.respond(response));
                } else {
                    responder.respond(response);
                }
            });
        })
        // The hidden capture window must not keep the app alive once the main window is really closed.
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, position }) = event
                && window.label() == "main"
            {
                opens::dropped(window.app_handle(), paths, (position.x, position.y));
            }
            if matches!(event, tauri::WindowEvent::Destroyed)
                && let Some(state) = window.app_handle().try_state::<AppState>()
            {
                state.bigfiles.close_owned(window.label());
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Focused(true)) {
                notify::on_focus(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            exec_list,
            exec_put,
            exec_delete,
            exec_brief,
            exec_extract,
            exec_agent_start,
            exec_session_capture,
            exec_export,
            diagnostics::app_info, diagnostics::diagnostics, diagnostics::open_logs_folder, diagnostics::open_issue_page, diagnostics::log_client,
            lm, connect, bridge_restart, git_activity, system_architecture, system_diagram, system_diagram_source, get_settings, save_settings, ui_zoom, ui_zoom_set, appearance_get, appearance_set, appearance_init, shortcuts_get, shortcuts_set, shortcuts_reset, capture_status, show_main, app_quit, quit_ack, term_seen, notify_tray, draft_put, draft_get, draft_delete, draft_list,
            agent_available, agent_roles, learning_status, learning_review, skills_list, skill_proposals, skill_decide, skill_action, skill_version, skill_history,
            skills_upkeep, skill_from_note, skills_sync, skill_link, skill_unlink, skill_resolve, uninstall_skills, uninstall_remove_skills,
            automation_list, automation_put, automation_delete, automation_spend, automation_act, architecture_drift, architecture_rules_set, agent_start, agent_send, agent_answer, agent_interrupt, agent_end, agent_files, agent_set_policy, agent_rename, agent_remove_worktree, uninstall_inventory, uninstall_remove_worktree, uninstall_delete_branch, repo_branches,
            agent_cancel, agent_sessions, agent_session, agent_transcript, agent_usage, review_files, review_file, review_approve, review_stop_and_approve, review_ask_codex, review_request_changes, review_request_terminal_changes, review_dismiss, review_discard, review_tool_output, review_refresh,
            system_staleness, system_snapshots, system_snapshot, term_open, term_login, term_shell, term_write, term_resize, term_close, term_list, agent_engines, agent_models, folder_pick, folder_forget, cli_history, agent_import, agent_auth_status, wiki_export, brand_logo, wiki_agent_build, wiki_agent_cancel, wiki_agent_running,
            studio::notebooks_list, studio::notebook_add, studio::notebook_remove, studio::notebook_rename, studio::notebook_tree, studio::notebook_meta_get,
            studio::notebook_meta_set, studio::notebook_append, studio::obsidian_setting, studio::notebook_vault_info, studio::file_read, studio::file_reopen, studio::file_save, studio::file_create, studio::file_mkdir, studio::file_rename, studio::file_delete,
            studio::file_reveal, studio::asset_base, studio::notebook_add_dropped, studio::file_attach_bytes, studio::file_attach_dropped, opens::open_dropped, opens::claim_drop, opens::unclaimed_drops, studio::notebook_reach_record, lm_body, opens::open_dialog, opens::open_pending, opens::open_recent,
            opens::open_forget, opens::file_save_as, opens::file_save_bytes_as, opens::page_export_pdf, opens::page_print, bigfile::bigfile_open, bigfile::bigfile_lines, bigfile::bigfile_search, bigfile::bigfile_bytes, bigfile::bigfile_find_bytes, bigfile::bigfile_close, replace::replace_preview, replace::replace_apply, replace::replace_undo, history::history_list, history::history_read, history::history_pin, history::history_snapshot, history::git_file_log, history::git_file_commit,
            notes_index::commands::index_search, notes_index::commands::index_links, notes_index::commands::index_incoming, notes_index::commands::index_pages,
            notes_index::commands::index_tags, notes_index::commands::index_graph, notes_index::commands::index_tasks, notes_index::commands::index_query, notes_index::commands::index_status, notes_index::commands::index_rebuild, notes_index::commands::index_related,
            docx::commands::docx_read, docx::commands::docx_raw, docx::commands::docx_save, docx::commands::docx_create, docx::commands::binary_restore,
            export::page_inline_image, pdf::pdf_meta, pdf::pdf_bytes, pdf::pdf_range, pdf::pdf_save, pdf::pdf_create, pdf::pdf_pick_merge,
            doc_export::pdf_export, doc_export::pdf_agent_export, doc_export::pdf_agent_build, doc_export::pdf_agent_running, doc_export::pdf_agent_cancel, doc_export::pdf_export_cancel
        ])
        .build(context)
        .expect("error while running tauri application")
        .run(move |app, event| {
            #[cfg(target_os = "macos")]
            macos_event(app, &event, &finder_queue);
            // An agent session, a terminal, a wiki or PDF build, a PDF export or a dry run must not outlive the app that started it.
            if let tauri::RunEvent::Exit = event
                && let Some(state) = app.try_state::<AppState>()
            {
                state.agents.stop_all();
                state.terminals.stop_all();
                wiki_build::stop();
            }
        });
}

/// macOS delivers Finder opens (file associations) and Dock clicks as events, not as a new launch (MACOS-1C). Finder's
/// paths are queued as given and checked when the page takes them, as a second launch's are. Limit: Dock Quit and logout
/// end the app without the page's confirmation (tao has no applicationShouldTerminate hook); `RunEvent::Exit` still stops
/// the programs Hivemind started.
#[cfg(target_os = "macos")]
fn macos_event(app: &AppHandle, event: &tauri::RunEvent, queue: &opens::OpenQueue) {
    match event {
        tauri::RunEvent::Opened { urls } => {
            let paths: Vec<PathBuf> = urls.iter().filter_map(|u| u.to_file_path().ok()).collect();
            if !paths.is_empty() {
                queue.push(None, paths);
                capture::show_main(app);
                let _ = app.emit("open-requested", ());
            }
        }
        tauri::RunEvent::Reopen { .. } => capture::show_main(app),
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use term::launch::{Cli, NO_CODEX};

    #[test]
    fn a_settings_form_save_keeps_the_zoom_and_rules_it_did_not_change() {   // DESK-ZOOM
        let previous = Settings { ui_zoom: Some(1.25), architecture_rules: Some([("s".to_string(), "r.json".to_string())].into()), ..Default::default() };
        let form = Settings { python: Some("py".into()), ui_zoom: Some(0.5), ..Default::default() };
        let saved = settings_to_save(&previous, form).unwrap();
        assert_eq!(saved.python.as_deref(), Some("py"));
        assert_eq!(saved.ui_zoom, Some(1.25));
        assert_eq!(saved.architecture_rules, previous.architecture_rules);
        let hidden = Settings { hidden_engines: Some(vec!["claude".into(), "codex".into()]), ..Default::default() };
        assert!(settings_to_save(&previous, hidden).is_err());
    }

    #[test]
    fn a_settings_form_save_keeps_the_appearance_it_did_not_change() {   // DESK-11
        let previous = Settings { theme: Some("emerald".into()), document_background: Some("white".into()), document_size: Some(1.25), default_mode: Some("live".into()), spellcheck: Some(false), ..Default::default() };
        let form = Settings { python: Some("py".into()), theme: Some("purple".into()), document_background: None, document_size: Some(0.9), default_mode: Some("source".into()), spellcheck: Some(true), ..Default::default() };
        let saved = settings_to_save(&previous, form).unwrap();
        assert_eq!(saved.python.as_deref(), Some("py"));
        assert_eq!((saved.theme, saved.document_background, saved.document_size, saved.default_mode, saved.spellcheck),
            (previous.theme, previous.document_background, previous.document_size, previous.default_mode, previous.spellcheck));
    }

    #[test]
    fn a_settings_form_save_keeps_the_document_zoom_it_did_not_change() {   // DOC-ZOOM
        let previous = Settings { document_zoom: Some(serde_json::json!("fit-width")), ..Default::default() };
        let form = Settings { python: Some("py".into()), document_zoom: Some(serde_json::json!(2.0)), ..Default::default() };
        assert_eq!(settings_to_save(&previous, form).unwrap().document_zoom, previous.document_zoom);
    }

    #[test]
    fn a_settings_form_save_keeps_the_typography_it_did_not_change() {   // DESK-TYPE
        let previous = Settings { ui_font: Some("segoe".into()), doc_font: Some("georgia".into()), mono_font: Some("consolas".into()), doc_line_height: Some(1.8),
            doc_width: Some("wide".into()), density: Some("compact".into()), ..Default::default() };
        let form = Settings { python: Some("py".into()), ui_font: Some("system".into()), doc_font: None, mono_font: Some("cascadia".into()), doc_line_height: Some(1.4),
            doc_width: Some("narrow".into()), density: Some("comfortable".into()), ..Default::default() };
        let saved = settings_to_save(&previous, form).unwrap();
        assert_eq!(saved.python.as_deref(), Some("py"));
        assert_eq!((saved.ui_font, saved.doc_font, saved.mono_font, saved.doc_line_height, saved.doc_width, saved.density),
            (previous.ui_font, previous.doc_font, previous.mono_font, previous.doc_line_height, previous.doc_width, previous.density));
    }

    #[test]
    fn a_settings_form_save_keeps_the_shortcuts_it_did_not_change() {   // DESK-KEYS
        let previous = Settings { shortcuts: Some([("note.new".to_string(), "Mod+J".to_string())].into()), ..Default::default() };
        let form = Settings { python: Some("py".into()), shortcuts: Some([("note.new".to_string(), "Mod+K".to_string())].into()), ..Default::default() };
        let saved = settings_to_save(&previous, form).unwrap();
        assert_eq!((saved.python.as_deref(), saved.shortcuts), (Some("py"), previous.shortcuts.clone()));
        let none = settings_to_save(&previous, Settings { shortcuts: None, ..Default::default() }).unwrap();
        assert_eq!(none.shortcuts, previous.shortcuts);
    }

    #[test]
    fn sessions_of_automations_and_of_deleted_workflows_fire_no_event_automations() {   // Codex review of 99ceaea, C2
        assert!(fires_no_events("automation:a1"));
        assert!(fires_no_events("workflow:r1:t1"));
        assert!(!fires_no_events(""));
        assert!(!fires_no_events("review:s1"));
    }

    #[test]
    fn a_run_budget_is_its_own_but_never_above_the_cap_per_agent_run() {   // WIKI-R3
        assert_eq!(run_budget(Some(2.0), 1.0), 1.0);
        assert_eq!(run_budget(Some(10.0), 5.0), 5.0);
        assert_eq!(run_budget(Some(2.0), 5.0), 2.0);
        assert_eq!(run_budget(None, 5.0), 5.0);
        assert_eq!(run_budget(Some(0.0), 5.0), 5.0);
        assert_eq!(run_budget(Some(f64::NAN), 5.0), 5.0);
        // Admission counts what a role session gets, unrounded (Codex re-review of 55cfab2).
        assert_eq!(run_budget(Some(3.0), 1.009), 1.009);
        // A rebuild's --budget is whole cents, rounded down, so it never exceeds what was admitted (Codex review, B1).
        assert_eq!(rebuild_budget(Some(1.006), 5.0), 1.0);
        assert_eq!(rebuild_budget(Some(3.0), 1.009), 1.0);
        assert_eq!(rebuild_budget(Some(0.29), 5.0), 0.29);
        assert_eq!(rebuild_budget(None, 5.0), 5.0);
    }

    /// Codex review of dd4c1b0, R3-D8: a store written in another letter case or with another separator gets the name
    /// the filesystem gives it, without the `\\?\` prefix; a root that does not exist keeps its text.
    #[cfg(windows)]
    #[test]
    fn a_store_root_is_named_as_the_filesystem_names_it() {
        let dir = std::env::temp_dir().join(format!("HM-Store-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let canonical = store_identity(&dir.display().to_string());
        assert!(!canonical.starts_with(r"\\?\"), "{canonical}");
        assert_eq!(store_identity(&dir.display().to_string().to_lowercase().replace('\\', "/")), canonical);
        assert!(canonical.contains("HM-Store-"), "{canonical}");
        assert_eq!(store_identity("Z:/no/such/store"), "Z:/no/such/store");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn engines_report_what_was_found() {
        let claude = engine_info(agent::Engine::Claude, Ok(Cli { program: "C:/x/claude.exe".into(), args: vec![] }));
        assert_eq!(claude.path.as_deref(), Some("C:/x/claude.exe"));
        assert_eq!(claude.error, None);
        assert!(claude.chat);
        assert_eq!(claude.chat_reason, None);

        let codex = engine_info(agent::Engine::Codex, Ok(Cli { program: "node".into(), args: vec!["C:/n/codex.js".into()] }));
        assert_eq!(codex.path.as_deref(), Some("C:/n/codex.js"));
        assert!(codex.chat);
        assert_eq!(codex.chat_reason, None);

        let missing = engine_info(agent::Engine::Codex, Err(NO_CODEX.to_string()));
        assert_eq!(missing.path, None);
        assert_eq!(missing.error.as_deref(), Some(NO_CODEX));
    }

    #[test]
    fn wiki_export_runs_as_main_and_writes_to_the_chosen_path() {
        let argv = |archived, agent, project: Option<&str>, theme: Option<&str>| wiki_export_argv("demo", "C:/x/demo-wiki.html", archived, agent, project, theme);
        assert_eq!(argv(false, false, None, Some("purple")).unwrap(), ["wiki", "--domain", "demo", "--out", "C:/x/demo-wiki.html", "--theme", "purple"]);
        let archived = wiki_export_argv("demo", "p.html", true, false, None, Some("emerald")).unwrap();
        assert_eq!(archived, ["wiki", "--domain", "demo", "--out", "p.html", "--archived", "--theme", "emerald"]);
        assert!(!archived.iter().any(|a| a == "--actor"));
        // The agent edition passes --agent and the project, and has no retired notes to show.
        assert_eq!(
            argv(true, true, Some("core"), Some("emerald-light")).unwrap(),
            ["wiki", "--domain", "demo", "--out", "C:/x/demo-wiki.html", "--agent", "--project", "core", "--theme", "emerald-light"]
        );
        assert_eq!(argv(false, true, None, Some("purple")).unwrap().iter().filter(|a| *a == "--agent").count(), 1);
        // A project narrows the structured edition too, and keeps --archived.
        assert_eq!(
            wiki_export_argv("demo", "p.html", true, false, Some("core"), None).unwrap(),
            ["wiki", "--domain", "demo", "--out", "p.html", "--archived", "--project", "core"]
        );
        for theme in ["", "sepia", "Purple", "--out"] {
            assert!(argv(false, false, None, Some(theme)).is_err(), "{theme}");
        }
        // An older Living Memory has no --theme: without one, the flag is not sent.
        assert_eq!(argv(false, false, None, None).unwrap(), ["wiki", "--domain", "demo", "--out", "C:/x/demo-wiki.html"]);
        assert!(!argv(false, true, Some("core"), None).unwrap().iter().any(|a| a == "--theme"));
        assert_eq!(wiki_file_name("sandbox", false, None), "sandbox-wiki.html");
        assert_eq!(wiki_file_name("a b/c", false, None), "a_b_c-wiki.html");
        assert_eq!(wiki_file_name("sandbox", true, None), "sandbox-agent-wiki.html");
        assert_eq!(wiki_file_name("sandbox", true, Some("core x")), "sandbox-core_x-agent-wiki.html");
        assert_eq!(wiki_file_name("sandbox", false, Some("hivemind")), "sandbox-hivemind-wiki.html");
    }

    #[test]
    fn a_brand_logo_is_stored_through_project_update_or_config_set() {
        let (argv, stdin) = brand_logo_call(Some("core"), Some(" Core "), "C:/x/logo.png").unwrap();
        assert_eq!(argv, ["project", "update"]);
        let payload: Value = serde_json::from_str(&stdin.unwrap()).unwrap();
        assert_eq!(payload, serde_json::json!({ "slug": "core", "brand": { "name": "Core", "logo": "C:/x/logo.png" } }));
        // No name: the key is absent, so the project keeps showing its own name.
        let (_, stdin) = brand_logo_call(Some("core"), None, "C:/x/logo.png").unwrap();
        assert_eq!(serde_json::from_str::<Value>(&stdin.unwrap()).unwrap(), serde_json::json!({ "slug": "core", "brand": { "logo": "C:/x/logo.png" } }));
        let (argv, stdin) = brand_logo_call(None, Some("Acme"), "C:/x/logo.png").unwrap();
        assert_eq!(&argv[..3], ["config", "set", "brand"]);
        assert_eq!(serde_json::from_str::<Value>(&argv[3]).unwrap(), serde_json::json!({ "name": "Acme", "logo": "C:/x/logo.png" }));
        assert!(stdin.is_none());
        assert!(brand_logo_call(None, Some("  "), "").is_err());
        assert!(brand_logo_call(None, None, "").is_err());
    }

    #[test]
    fn an_automation_repository_is_checked_against_the_registry_when_it_runs() {
        let registry = |slug: &str| if slug == "pay" { Ok(serde_json::json!({"repos": ["C:/Work/Pay"]})) } else { Err("Unknown project".to_string()) };
        // Still registered: the registry's own spelling is used.
        assert_eq!(checked_repo("pay", "c:\\work\\pay", registry).unwrap(), "C:/Work/Pay");
        // Removed from the project since the automation was saved, or the project itself is gone.
        assert_eq!(checked_repo("pay", "C:/Work/Old", registry).unwrap_err(), "That repository is not registered for this project");
        assert_eq!(checked_repo("gone", "C:/Work/Pay", registry).unwrap_err(), "Unknown project");
        // No project or no repository: nothing to check, and the registry is not read.
        let unread = |_: &str| -> Result<Value, String> { panic!("the registry was read") };
        assert_eq!(checked_repo("", "C:/Work/Pay", unread).unwrap(), "C:/Work/Pay");
        assert_eq!(checked_repo("pay", "", unread).unwrap(), "");
    }
}
