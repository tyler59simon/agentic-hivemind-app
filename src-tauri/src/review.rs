//! A work session's edits: which files changed, and throwing them away. The worktree and its base commits come from the
//! session's stored details, never from the webview. It lists nothing itself: the listing is `crate::worktree::changes`.
//! Approving, requesting changes and Codex review were removed with the Inbox (INBOX-2); the user reviews code in GitHub.
use crate::agent::direct::{self, Direct};
use crate::agent::events::Status;
use crate::agent::scope::{self, AgentTask};
use crate::agent::{self, Manager, Review, ReviewState, SessionInfo};
use crate::git::{is_sha, run_captured};
use crate::settings::Settings;
use crate::worktree::{self, FileChange, Worktree};
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

const READ: Duration = Duration::from_secs(20);
const WRITE: Duration = Duration::from_secs(120);
pub(crate) const NO_IDENTITY: &str = "Git has no author identity, so it cannot commit. Set one with: git config --global user.name \"Your Name\" and git config --global user.email \"you@example.com\". Then try again.";
const FRESH: Duration = Duration::from_secs(10); // how long a direct session's fresh snapshot is reused

// ---- git on a worktree (no session knowledge) ----

/// Run git in `dir`. The error is git's own `fatal:` or `error:` line, not the first line of stderr (that is often a
/// line-ending warning).
fn run(dir: &Path, args: &[&str], timeout: Duration) -> Result<String, String> {
    let mut command = worktree::git(dir);
    command.args(args);
    let ran = run_captured(command, timeout)?;
    if ran.status.success() {
        return Ok(ran.stdout);
    }
    let lines: Vec<&str> = ran.stderr.lines().map(str::trim).filter(|line| !line.is_empty()).collect();
    let reason = lines.iter().find(|line| line.starts_with("fatal:") || line.starts_with("error:")).or(lines.last());
    Err(reason.map_or_else(|| format!("git exited with {}", ran.status), |line| line.to_string()))
}

/// A folder's real path, without the `\\?\` prefix Windows puts on it, so two spellings of one folder compare equal.
fn canonical(path: &Path) -> std::io::Result<PathBuf> {
    let real = std::fs::canonicalize(path)?;
    let text = real.to_string_lossy();
    Ok(match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => real,
    })
}

/// Throw the edits away: the branch goes back to the review base and untracked files are removed.
/// Throw away what is not committed: tracked edits and untracked files. Commits on the session's branch are kept (INBOX-2:
/// nothing approves them any more, so they are the agent's own and may be the only copy of its work).
pub fn reset_uncommitted(tree: &Worktree) -> Result<(), String> {
    let dir = Path::new(&tree.path);
    run(dir, &["reset", "--hard", "HEAD"], WRITE)?;
    run(dir, &["clean", "-fd"], WRITE)?;
    Ok(())
}

// ---- a session in the user's own folder (no worktree: the start snapshot is the base) ----

/// What `checked_direct` needs besides the session: the saved settings (the picked folders) and a lookup of a project's
/// registry entry by slug.
pub struct DirectEnv<'a> {
    pub saved: &'a Settings,
    pub registry: &'a dyn Fn(&str) -> Result<Value, String>,
}

/// The tree or commit a direct session's edits are compared with: its start snapshot, else `HEAD` at the start.
fn direct_base(direct: &Direct) -> Option<&str> {
    direct.start_tree.as_deref().or(direct.head_sha.as_deref())
}

/// The session's folder, once it is known to still be one Hivemind may read: the project's registered repository (a
/// session in the checkout) or one of the picked folders (a folder session), and the same one the session started in.
fn checked_direct(info: &SessionInfo, env: &DirectEnv) -> Result<(PathBuf, Direct), String> {
    let direct = info.direct.clone().ok_or("This session does not run in your own folder")?;
    let allowed = match &info.task {
        AgentTask::Work { project, repo, .. } => scope::project_repo(&(env.registry)(project)?, repo)
            .map_err(|_| "This folder is no longer one of the project's repositories, so Hivemind will not read it".to_string())?,
        AgentTask::Folder { path } => scope::other_folder(env.saved, path)
            .map_err(|_| "This folder is no longer one of your other folders, so Hivemind will not read it".to_string())?,
        AgentTask::SystemPassport { .. } | AgentTask::Executive { .. } => return Err("This session does not run in your own folder".into()),
    };
    if !scope::same_path(&allowed.to_string_lossy(), &direct.path) {
        return Err("The session's folder is not the one its project or folder entry names".into());
    }
    if [&direct.start_tree, &direct.head_sha].into_iter().flatten().any(|rev| !is_sha(rev)) {
        return Err("The session's start point is not a commit or tree id".into());
    }
    let dir = PathBuf::from(&direct.path);
    if !dir.is_dir() {
        return Err(format!("The session's folder is missing: {}", direct.path));
    }
    Ok((dir, direct))
}

/// What the files of `dir` hold now, as a tree. Reused for `FRESH`, so the file list and each file's diff do not
/// snapshot again per click. The commands run it off the UI thread.
fn fresh_tree(id: &str, dir: &Path) -> Result<String, String> {
    static CACHE: OnceLock<Mutex<HashMap<String, (Instant, String)>>> = OnceLock::new();
    let mut cache = CACHE.get_or_init(Mutex::default).lock().unwrap_or_else(|e| e.into_inner());
    let key = format!("{id}|{}", dir.display());
    if let Some((_, tree)) = cache.get(&key).filter(|(at, _)| at.elapsed() < FRESH) {
        return Ok(tree.clone());
    }
    let tree = direct::snapshot(dir)?;
    cache.retain(|_, (at, _)| at.elapsed() < FRESH);
    cache.insert(key, (Instant::now(), tree.clone()));
    Ok(tree)
}

/// The files that differ between two trees (or a commit and a tree) of the repository `dir` is in.
fn direct_changes(dir: &Path, from: &str, now: &str) -> Result<Vec<FileChange>, String> {
    let numstat = run(dir, &["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, now], READ)?;
    let names = run(dir, &["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, now], READ)?;
    let mut files = worktree::parse_changes(&numstat, &names);
    files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(files)
}

/// What a direct session changed, from a snapshot taken now (not cached). No base (a folder git does not know) means no
/// files. For the terminal, which stores the totals when a program ends.
pub fn direct_files_now(direct: &Direct) -> Result<Vec<FileChange>, String> {
    let Some(from) = direct_base(direct) else { return Ok(vec![]) };
    let dir = Path::new(&direct.path);
    direct_changes(dir, from, &direct::snapshot(dir)?)
}

// ---- the same for a session (what the commands call) ----

/// The session's worktree, once it is known to be one of Hivemind's: base commits that are commit ids, and a folder that
/// exists inside `worktrees_dir`. The returned path is the folder's real path.
fn checked_worktree(info: &SessionInfo, worktrees_dir: &Path) -> Result<Worktree, String> {
    let mut tree = info.worktree.clone().ok_or("This session has no worktree to review")?;
    if !is_sha(&tree.base_sha) || tree.reviewed_sha.as_deref().is_some_and(|sha| !is_sha(sha)) {
        return Err("The session's base commit is not a commit id".into());
    }
    let real = canonical(Path::new(&tree.path)).map_err(|_| format!("The session's worktree folder is missing: {}", tree.path))?;
    if !canonical(worktrees_dir).is_ok_and(|root| real.starts_with(root)) {
        return Err("The session's worktree is outside Hivemind's worktrees folder".into());
    }
    tree.path = real.display().to_string();
    Ok(tree)
}

/// Being inside the worktrees folder does not make a folder the session's own branch: someone may have checked out
/// another branch there, or the record may be damaged. Refuses to go on unless git agrees that the folder is a worktree of
/// the session's repository, is its own top level, and is on `hivemind/<first 8 of the id>`.
fn checked_for_write(id: &str, tree: &Worktree) -> Result<(), String> {
    if tree.branch != format!("hivemind/{}", id.chars().take(8).collect::<String>()) {
        return Err(format!("This session's branch name does not match its id: {}", tree.branch));
    }
    let dir = Path::new(&tree.path);
    let here = canonical(dir).map_err(|_| format!("The session's worktree folder is missing: {}", tree.path))?;
    let registered = worktree::list(Path::new(&tree.repo))?.iter().any(|listed| canonical(Path::new(&listed.path)).is_ok_and(|path| path == here));
    if !registered {
        return Err(format!("The session's folder is not a worktree of {}", tree.repo));
    }
    let top = run(dir, &["rev-parse", "--show-toplevel"], READ)?;
    if !canonical(Path::new(top.trim())).is_ok_and(|path| path == here) {
        return Err(format!("The session's folder is inside another git checkout: {}", top.trim()));
    }
    match run(dir, &["symbolic-ref", "--short", "HEAD"], READ) {
        Ok(name) if name.trim() == tree.branch => Ok(()),
        Ok(name) => Err(format!("The session's worktree is on branch {}, not on its own branch {}", name.trim(), tree.branch)),
        Err(_) => Err(format!("The session's worktree is on a detached commit, not on its own branch {}", tree.branch)),
    }
}

/// Store new totals (and the review decision they imply) when a listing differs from what the session lists. Not for a
/// session that is mid-turn: its own turn end does that.
fn reconcile(agents: &Manager, info: &SessionInfo, list: &[FileChange]) -> bool {
    let totals = worktree::totals(list);
    if matches!(info.status, Status::Running | Status::Waiting) || totals == info.files_changed.unwrap_or_default() {
        return false;
    }
    let stored = agents.amend(&info.id, |info| {
        info.review = agent::review_after_turn(info.review.take(), info.files_changed.as_ref(), Some(&totals), agent::now_ms());
        info.files_changed = (!list.is_empty()).then_some(totals);
    });
    stored.is_ok()
}

/// The files the session changed since its review base.
pub fn files(agents: &Manager, worktrees_dir: &Path, env: &DirectEnv, id: &str) -> Result<Vec<FileChange>, String> {
    let info = agents.info(id)?;
    if info.direct.is_some() {
        let (dir, direct) = checked_direct(&info, env)?;
        let Some(from) = direct_base(&direct) else { return Ok(vec![]) };
        let list = direct_changes(&dir, from, &fresh_tree(id, &dir)?)?;
        reconcile(agents, &info, &list);
        return Ok(list);
    }
    let tree = checked_worktree(&info, worktrees_dir)?;
    let list = worktree::changes(&tree)?;
    reconcile(agents, &info, &list);
    Ok(list)
}

/// Reset the session's worktree to its review base and remove what git does not know. Approved work stays.
pub fn discard(agents: &Manager, worktrees_dir: &Path, id: &str) -> Result<(), String> {
    let _held = agents.reserve(id)?;
    let tree = checked_worktree(&agents.info(id)?, worktrees_dir)?;
    checked_for_write(id, &tree)?;
    reset_uncommitted(&tree)?;
    let left = worktree::totals(&worktree::changes(&tree)?);
    agents.amend(id, |info| {
        info.files_changed = Some(left);
        info.review = Some(Review { state: ReviewState::Dismissed, commit: None, at: agent::now_ms() });
    })?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent::claude::ClaudeCode;
    use crate::agent::codex::Codex;
    use crate::agent::events::Mode;
    use crate::agent::scope::{AgentTask, PolicyMode};
    use crate::agent::{store, Emit, Review, ReviewState};
    use std::process::Command;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};

    fn git_available() -> bool {
        Command::new("git").arg("--version").output().map(|o| o.status.success()).unwrap_or(false)
    }

    fn sh(dir: &Path, args: &[&str]) -> String {
        let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    fn id(n: u32) -> String {
        format!("{:08x}-0000-4000-8000-{n:012}", 0x1a2b3c00 + n)
    }

    /// A scratch folder with a repository (one commit: `a.txt`, `b.txt`, `bin.dat`) and a worktrees folder.
    struct Rig {
        root: PathBuf,
        repo: PathBuf,
        worktrees: PathBuf,
        sessions: PathBuf,
    }

    impl Rig {
        fn new() -> Rig {
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let root = std::env::temp_dir().join(format!("hivemind-review-{}-{}", std::process::id(), COUNTER.fetch_add(1, Ordering::SeqCst)));
            let repo = root.join("repo");
            std::fs::create_dir_all(&repo).unwrap();
            sh(&repo, &["init", "-q"]);
            sh(&repo, &["symbolic-ref", "HEAD", "refs/heads/main"]);
            for (key, value) in [("user.name", "Tester"), ("user.email", "t@example.com"), ("commit.gpgsign", "false"), ("core.autocrlf", "false")] {
                sh(&repo, &["config", key, value]);
            }
            std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
            std::fs::write(repo.join("b.txt"), "bee\n").unwrap();
            std::fs::write(repo.join("bin.dat"), [0u8, 1, 2]).unwrap();
            sh(&repo, &["add", "."]);
            sh(&repo, &["commit", "-q", "-m", "first"]);
            Rig { worktrees: root.join("worktrees"), sessions: root.join("sessions"), repo, root }
        }

        /// A worktree of the repository for session `n`.
        fn tree(&self, n: u32) -> Worktree {
            worktree::create(&self.worktrees, &self.repo, None, &id(n)).unwrap()
        }

        /// A manager on a history that holds `infos`, and what it announced.
        fn manager(&self, infos: &[SessionInfo]) -> (Manager, Arc<Mutex<Vec<Emit>>>) {
            store::save_index(&self.sessions, infos).unwrap();
            let seen: Arc<Mutex<Vec<Emit>>> = Arc::default();
            let sink = seen.clone();
            let sink = Arc::new(move |emit| sink.lock().unwrap().push(emit));
            (Manager::new(self.sessions.clone(), Arc::new(ClaudeCode), Arc::new(Codex), sink), seen)
        }
    }

    impl Drop for Rig {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.root).ok();
        }
    }

    /// An interactive work session at rest.
    fn session(n: u32, tree: Option<Worktree>) -> SessionInfo {
        SessionInfo {
            id: id(n),
            adapter: "claude-code".into(),
            cli_version: None,
            task: AgentTask::Work { project: "paystream".into(), repo: "repo".into(), branch: None },
            title: "Fix the bug".into(),
            workspace: vec![],
            status: Status::Idle,
            started_at: 1000 + n as u64,
            ended_at: None,
            cost_usd: None,
            error: None,
            structured: None,
            mode: Mode::Interactive,
            policy: PolicyMode::Ask,
            project: Some("paystream".into()),
            worktree: tree,
            turns: 1,
            files_changed: None,
            context: vec![],
            model: None,
            system: None,
            review: None,
            source_sha: None,
            interface: crate::agent::Interface::Chat,
            name: None,
            cli_title: None,
            direct: None,
            no_task: false,
            access: None,
            effort: None,
            engine_session: None,
            role: None,
            profile: None,
            summary: None,
            verdict: None,
            origin: None,
            reviewed_by: None,
        }
    }

    fn paths(list: &[FileChange]) -> Vec<&str> {
        list.iter().map(|file| file.path.as_str()).collect()
    }

    #[test]
    fn worktree_must_be_inside_the_worktrees_folder() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let tree = rig.tree(1);
        std::fs::create_dir_all(&rig.worktrees).unwrap();
        assert_eq!(checked_worktree(&session(1, None), &rig.worktrees), Err("This session has no worktree to review".to_string()));
        let bad_base = Worktree { base_sha: "HEAD".into(), ..tree.clone() };
        assert_eq!(checked_worktree(&session(1, Some(bad_base)), &rig.worktrees), Err("The session's base commit is not a commit id".to_string()));
        let bad_review = Worktree { reviewed_sha: Some("--all".into()), ..tree.clone() };
        assert_eq!(checked_worktree(&session(1, Some(bad_review)), &rig.worktrees), Err("The session's base commit is not a commit id".to_string()));
        let gone = rig.worktrees.join("gone");
        let missing = Worktree { path: gone.display().to_string(), ..tree.clone() };
        assert_eq!(
            checked_worktree(&session(1, Some(missing)), &rig.worktrees),
            Err(format!("The session's worktree folder is missing: {}", gone.display()))
        );
        // The user's own checkout is a real folder, but not one of Hivemind's.
        let outside = Worktree { path: rig.repo.display().to_string(), ..tree.clone() };
        assert_eq!(
            checked_worktree(&session(1, Some(outside)), &rig.worktrees),
            Err("The session's worktree is outside Hivemind's worktrees folder".to_string())
        );
        let checked = checked_worktree(&session(1, Some(tree.clone())), &rig.worktrees).unwrap();
        assert_eq!(PathBuf::from(&checked.path), canonical(Path::new(&tree.path)).unwrap());
        assert_eq!(checked.review_base(), tree.base_sha);
        let reviewed = Worktree { reviewed_sha: Some("b".repeat(40)), ..tree };
        assert_eq!(checked_worktree(&session(1, Some(reviewed)), &rig.worktrees).unwrap().review_base(), "b".repeat(40));
    }

    #[test]
    fn listing_a_session_reconciles_its_totals() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let (first, second) = (rig.tree(1), rig.tree(2));
        for tree in [&first, &second] {
            std::fs::write(Path::new(&tree.path).join("a.txt"), "changed\n").unwrap();
            std::fs::write(Path::new(&tree.path).join("new.txt"), "new\n").unwrap();
        }
        let stale = session(1, Some(first));
        let approved = SessionInfo {
            review: Some(Review { state: ReviewState::Approved, commit: Some("c".repeat(40)), at: 5 }),
            files_changed: None,
            ..session(2, Some(second))
        };
        let (manager, seen) = rig.manager(&[SessionInfo { files_changed: Some(crate::worktree::Totals { files: 1, added: 1, removed: 0 }), ..stale }, approved]);
        let list = files(&manager, &rig.worktrees, &no_direct(), &id(1)).unwrap();
        assert_eq!(paths(&list), ["a.txt", "new.txt"]);
        assert_eq!(manager.info(&id(1)).unwrap().files_changed.map(|totals| totals.files), Some(2));
        assert!(seen.lock().unwrap().iter().any(|emit| matches!(emit, Emit::SessionsChanged)));
        assert_eq!(files(&manager, &rig.worktrees, &no_direct(), &id(2)).unwrap().len(), 2);
        let reopened = manager.info(&id(2)).unwrap();
        assert_eq!(reopened.review.map(|review| (review.state, review.commit)), Some((ReviewState::Pending, None)));
        assert_eq!(reopened.files_changed.map(|totals| totals.files), Some(2));
        assert_eq!(files(&manager, &rig.worktrees, &no_direct(), "../index").unwrap_err(), "Invalid session id");
    }

    /// Edits the way an agent leaves them: one file changed, one deleted, one new.
    fn make_edits(tree: &Worktree) {
        let dir = Path::new(&tree.path);
        std::fs::write(dir.join("a.txt"), "one\nTWO\n").unwrap();
        std::fs::remove_file(dir.join("b.txt")).unwrap();
        std::fs::write(dir.join("new.txt"), "fresh\n").unwrap();
    }

    fn head(dir: &Path) -> String {
        sh(dir, &["rev-parse", "HEAD"]).trim().to_string()
    }

    fn status(dir: &Path) -> String {
        sh(dir, &["status", "--porcelain"])
    }

    #[test]
    fn discard_resets_and_removes_untracked() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let tree = rig.tree(1);
        let dir = Path::new(&tree.path);
        std::fs::write(dir.join("later.txt"), "committed after the base\n").unwrap();
        sh(dir, &["add", "-A"]);
        sh(dir, &["commit", "-q", "-m", "after the base"]);
        make_edits(&tree);
        std::fs::create_dir_all(dir.join("junk").join("deep")).unwrap();
        std::fs::write(dir.join("junk").join("deep").join("x.txt"), "x\n").unwrap();
        let committed = head(dir);
        reset_uncommitted(&tree).unwrap();
        assert_eq!(worktree::uncommitted(&tree).unwrap(), vec![]);
        assert!(!dir.join("new.txt").exists() && !dir.join("junk").exists());
        assert!(dir.join("later.txt").exists(), "the agent's own commit is kept");
        assert_eq!(std::fs::read_to_string(dir.join("b.txt")).unwrap().replace("\r\n", "\n"), "bee\n");
        assert_eq!(head(dir), committed);
    }

    #[test]
    fn discarding_a_session() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let tree = rig.tree(1);
        make_edits(&tree);
        let (manager, _) = rig.manager(&[session(1, Some(tree.clone()))]);
        assert_eq!(worktree::changes(&tree).unwrap().len(), 3);
        assert_eq!(discard(&manager, &rig.worktrees, "../index"), Err("Invalid session id".to_string()));
        discard(&manager, &rig.worktrees, &id(1)).unwrap();
        let info = manager.info(&id(1)).unwrap();
        assert_eq!(info.review.map(|review| (review.state, review.commit)), Some((ReviewState::Dismissed, None)));
        assert_eq!(info.files_changed.map_or(0, |totals| totals.files), 0);
        assert_eq!(worktree::changes(&tree).unwrap(), vec![]);
    }

    #[test]
    fn a_session_record_from_before_reviewed_by_still_loads() {
        let mut value = serde_json::to_value(session(1, None)).unwrap();
        assert!(value.as_object_mut().unwrap().remove("reviewedBy").is_some());
        let loaded: SessionInfo = serde_json::from_value(value).unwrap();
        assert_eq!(loaded.reviewed_by, None);
    }

    #[test]
    fn a_discard_holds_and_releases_its_session() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let tree = rig.tree(1);
        make_edits(&tree);
        let (manager, _) = rig.manager(&[session(1, Some(tree.clone()))]);
        let (me, root) = (id(1), rig.worktrees.clone());
        let free = |manager: &Manager| assert!(manager.reserve(&me).is_ok());

        // While someone else holds the session, nothing is touched.
        let before = worktree::changes(&tree).unwrap();
        let held = manager.reserve(&me).unwrap();
        let busy = "A review action is already running for this session".to_string();
        assert_eq!(discard(&manager, &root, &me), Err(busy));
        assert_eq!(worktree::changes(&tree).unwrap(), before);
        drop(held);

        sh(Path::new(&tree.path), &["checkout", "-q", "-b", "other"]);
        assert!(discard(&manager, &root, &me).unwrap_err().starts_with("The session's worktree is on branch other"));
        free(&manager);
    }

    #[test]
    fn writes_need_the_sessions_own_worktree_and_branch() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let other_repo = Rig::new();
        let id8 = |n: u32| format!("{:08x}", 0x1a2b3c00 + n);
        let (good, branched, detached, renamed, foreign, plain) = (rig.tree(1), rig.tree(2), rig.tree(3), rig.tree(4), rig.tree(5), rig.tree(6));
        sh(Path::new(&branched.path), &["checkout", "-q", "-b", "other"]);
        sh(Path::new(&detached.path), &["checkout", "-q", "--detach"]);
        let not_registered = rig.worktrees.join("plain-folder");
        std::fs::create_dir_all(&not_registered).unwrap();
        let cases = vec![
            (1, good.clone(), None),
            (2, branched, Some(format!("The session's worktree is on branch other, not on its own branch hivemind/{}", id8(2)))),
            (3, detached, Some(format!("The session's worktree is on a detached commit, not on its own branch hivemind/{}", id8(3)))),
            (4, Worktree { branch: "main".into(), ..renamed }, Some("This session's branch name does not match its id: main".to_string())),
            (5, Worktree { repo: other_repo.repo.display().to_string(), ..foreign }, Some(format!("The session's folder is not a worktree of {}", other_repo.repo.display()))),
            (6, Worktree { path: not_registered.display().to_string(), ..plain }, Some(format!("The session's folder is not a worktree of {}", rig.repo.display()))),
        ];
        let infos: Vec<SessionInfo> = cases.iter().map(|(n, tree, _)| session(*n, Some(tree.clone()))).collect();
        let (manager, _) = rig.manager(&infos);
        for (n, tree, expected) in cases {
            let checked = checked_worktree(&session(n, Some(tree.clone())), &rig.worktrees).unwrap();
            assert_eq!(checked_for_write(&id(n), &checked), expected.clone().map_or(Ok(()), Err), "case {n}");
            let Some(expected) = expected else { continue };
            let dir = PathBuf::from(&tree.path);
            if n <= 5 {
                make_edits(&tree);
            }
            let snapshot = |dir: &Path| if n <= 5 { (Some(status(dir)), Some(head(dir))) } else { (None, None) };
            let before = snapshot(&dir);
            assert_eq!(discard(&manager, &rig.worktrees, &id(n)), Err(expected), "discard {n}");
            assert_eq!(snapshot(&dir), before, "case {n}");
        }
    }

    // ---- terminal sessions ----

    // ---- sessions in the user's own folder ----

    /// A direct session's environment with no project registry and no picked folders.
    fn no_direct() -> DirectEnv<'static> {
        fn nothing(_: &str) -> Result<Value, String> {
            Err("no registry".into())
        }
        DirectEnv { saved: Box::leak(Box::new(Settings::default())), registry: &nothing }
    }

    fn registry_of(repo: &Path) -> impl Fn(&str) -> Result<Value, String> {
        let repos = serde_json::json!({ "repos": [repo.display().to_string()] });
        move |_| Ok(repos.clone())
    }

    fn checkout_session(n: u32, repo: &Path, direct: Direct) -> SessionInfo {
        let task = AgentTask::Work { project: "paystream".into(), repo: repo.display().to_string(), branch: None };
        SessionInfo { task, direct: Some(direct), status: Status::Ended, ..session(n, None) }
    }

    #[test]
    fn a_direct_review_shows_only_what_changed_after_the_start() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let repo = &rig.repo;
        std::fs::write(repo.join(".gitignore"), "skip.log\n").unwrap();
        std::fs::write(repo.join("a.txt"), "before the session\n").unwrap();
        std::fs::write(repo.join("older.txt"), "also before\n").unwrap();
        let started = direct::describe(repo);
        assert!(started.start_tree.is_some());
        std::fs::write(repo.join("b.txt"), "bee\nafter\n").unwrap();
        std::fs::write(repo.join("new.txt"), "fresh\n").unwrap();
        std::fs::write(repo.join("skip.log"), "ignored\n").unwrap();
        sh(repo, &["status", "--porcelain"]); // lets git refresh its own index before the comparison
        let index = repo.join(".git").join("index");
        let (bytes, porcelain) = (std::fs::read(&index).unwrap(), status(repo));

        let (manager, _) = rig.manager(&[checkout_session(1, repo, started)]);
        let registry = registry_of(repo);
        let saved = Settings::default();
        let env = DirectEnv { saved: &saved, registry: &registry };
        let list = files(&manager, &rig.worktrees, &env, &id(1)).unwrap();
        assert_eq!(paths(&list), ["b.txt", "new.txt"]);
        assert_eq!(list.iter().map(|f| f.status.as_str()).collect::<Vec<_>>(), ["M", "A"]);
        assert_eq!(std::fs::read(&index).unwrap(), bytes, "the real index is byte for byte the same");
        assert_eq!(status(repo), porcelain);
        let stored = manager.info(&id(1)).unwrap();
        assert_eq!(stored.files_changed.map(|totals| totals.files), Some(2));
        assert_eq!(stored.review, None, "no decision yet");
        // The same call for the terminal's own bookkeeping sees the same files.
        let started = stored.direct.unwrap();
        assert_eq!(paths(&direct_files_now(&started).unwrap()), ["b.txt", "new.txt"]);
    }

    #[test]
    fn a_direct_review_without_a_start_tree_compares_with_head() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        std::fs::write(rig.repo.join("a.txt"), "edited before\n").unwrap();
        let started = Direct { start_tree: None, ..direct::describe(&rig.repo) };
        assert!(started.head_sha.is_some());
        let (manager, _) = rig.manager(&[checkout_session(1, &rig.repo, started)]);
        let registry = registry_of(&rig.repo);
        let saved = Settings::default();
        let env = DirectEnv { saved: &saved, registry: &registry };
        assert_eq!(paths(&files(&manager, &rig.worktrees, &env, &id(1)).unwrap()), ["a.txt"]);
    }

    #[test]
    fn a_folder_git_does_not_know_has_nothing_to_show() {
        let dir = std::env::temp_dir().join(format!("hivemind-review-plain-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(&dir).unwrap();
        let rig = Rig::new();
        let path = dir.display().to_string();
        let started = Direct { path: path.clone(), repo: None, head_sha: None, start_tree: None };
        let info = SessionInfo { task: AgentTask::Folder { path: path.clone() }, direct: Some(started), status: Status::Ended, ..session(1, None) };
        let (manager, _) = rig.manager(&[info]);
        let saved = Settings { other_folders: Some(vec![path]), ..Default::default() };
        let env = DirectEnv { saved: &saved, registry: no_direct().registry };
        assert_eq!(files(&manager, &rig.worktrees, &env, &id(1)), Ok(vec![]));
        std::fs::remove_dir_all(dir).ok();
    }

    #[test]
    fn a_direct_folder_must_still_be_registered_or_allowed() {
        if !git_available() {
            return;
        }
        let rig = Rig::new();
        let other = Rig::new();
        let started = direct::describe(&rig.repo);
        let checkout = checkout_session(1, &rig.repo, started.clone());
        let check = |registry: &dyn Fn(&str) -> Result<Value, String>, saved: &Settings, info: &SessionInfo| checked_direct(info, &DirectEnv { saved, registry });
        let none = Settings::default();

        let registered = registry_of(&rig.repo);
        assert_eq!(check(&registered, &none, &checkout).unwrap().0, PathBuf::from(&started.path));
        let elsewhere = registry_of(&other.repo);
        let gone = "This folder is no longer one of the project's repositories, so Hivemind will not read it".to_string();
        assert_eq!(check(&elsewhere, &none, &checkout).unwrap_err(), gone);
        assert_eq!(check(&|_| Err("Unknown project: paystream".into()), &none, &checkout).unwrap_err(), "Unknown project: paystream");
        // The registry entry is right, but the session ran somewhere else.
        let moved = checkout_session(1, &rig.repo, Direct { path: other.repo.display().to_string(), ..started.clone() });
        assert_eq!(check(&registered, &none, &moved).unwrap_err(), "The session's folder is not the one its project or folder entry names");
        // A start point that is not an id never reaches git.
        let odd = checkout_session(1, &rig.repo, Direct { start_tree: Some("--all".into()), ..started });
        assert_eq!(check(&registered, &none, &odd).unwrap_err(), "The session's start point is not a commit or tree id");

        let path = rig.repo.display().to_string();
        let folder = SessionInfo { task: AgentTask::Folder { path: path.clone() }, ..checkout };
        let refused = "This folder is no longer one of your other folders, so Hivemind will not read it".to_string();
        assert_eq!(check(&registered, &none, &folder).unwrap_err(), refused);
        let wrong = Settings { other_folders: Some(vec![other.repo.display().to_string()]), ..Default::default() };
        assert_eq!(check(&registered, &wrong, &folder).unwrap_err(), refused);
        let right = Settings { other_folders: Some(vec![path]), ..Default::default() };
        assert!(check(&registered, &right, &folder).is_ok());
        assert_eq!(check(&registered, &none, &session(1, None)).unwrap_err(), "This session does not run in your own folder");
    }
}
