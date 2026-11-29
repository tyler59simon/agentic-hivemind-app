//! PDF documents from memory (PDF-1): `alm pdf`. Living Memory renders a print page and prints it with a local Edge or Chrome, so
//! an export runs as a child process of its own (`wiki_build::output`), never through the bridge: printing can take a minute, and
//! the bridge would block every other call meanwhile. A native save dialog picks the path (so the webview never supplies one), the
//! path is checked as any Save As is, and the file opens in the default viewer. A saved agent document is built like the agent
//! wiki (`wiki_build::run_job`, `pdf-build-progress`, `pdf-build-done`), in the same single slot for paid builds. Listing, reading
//! and deleting saved documents are quick, and the webview sends them through the bridge itself.
use crate::bridge::Bridge;
use crate::settings::{self, Launch, Settings};
use crate::wiki_build::{self, check_name, Job, Kind};
use crate::{blocking, AppState};
use serde::Deserialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State};

/// The structured templates `pdf export --template` takes.
pub const TEMPLATES: [&str; 5] = ["project", "decisions", "runbooks", "notes", "wiki"];
/// The paper sizes `--paper` takes.
pub const PAPERS: [&str; 2] = ["letter", "a4"];

/// How the PDF looks: the theme (one of the app's own, `WIKI_THEMES`), the paper, and the optional cover and contents pages. A
/// theme or paper left out gets Living Memory's default.
#[derive(Deserialize, Default, Debug, Clone)]
#[serde(default)]
pub struct Look {
    pub theme: Option<String>,
    pub paper: Option<String>,
    pub cover: bool,
    pub contents: bool,
}

/// The output flags of `pdf export` and `pdf agent export`, after checking the theme and the paper.
fn look_argv(look: &Look) -> Result<Vec<String>, String> {
    let mut argv = Vec::new();
    if look.cover {
        argv.push("--cover".into());
    }
    if look.contents {
        argv.push("--contents".into());
    }
    if let Some(theme) = &look.theme {
        if !crate::WIKI_THEMES.contains(&theme.as_str()) {
            return Err(format!("Unknown theme {theme:?}"));
        }
        argv.extend(["--theme".into(), theme.clone()]);
    }
    if let Some(paper) = &look.paper {
        if !PAPERS.contains(&paper.as_str()) {
            return Err(format!("Unknown paper size {paper:?}"));
        }
        argv.extend(["--paper".into(), paper.clone()]);
    }
    Ok(argv)
}

/// A saved document's name, as Living Memory stores it: `[a-z0-9][a-z0-9-]{0,47}`.
pub fn check_doc_name(name: &str) -> Result<(), String> {
    let mut chars = name.chars();
    let first = chars.next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit());
    if !first || name.len() > 48 || !chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err(format!("Not a valid document name: {name:?}. Use lowercase letters, digits and hyphens, at most 48."));
    }
    Ok(())
}

/// What narrows the notes a template or a build reads: a project, notes by ref (repeated `--ref`), and a search query. A query
/// goes as `--query=TEXT`, so text that starts with `-` cannot read as a flag. Empty values are left out.
fn scope_argv(project: Option<&str>, refs: &[String], query: Option<&str>) -> Result<Vec<String>, String> {
    let mut argv = Vec::new();
    if let Some(project) = project.filter(|p| !p.is_empty()) {
        check_name("project", project)?;
        argv.extend(["--project".into(), project.into()]);
    }
    for r in refs {
        check_name("note reference", r)?;
        argv.extend(["--ref".into(), r.clone()]);
    }
    if let Some(query) = query.map(str::trim).filter(|q| !q.is_empty()) {
        argv.push(format!("--query={query}"));
    }
    Ok(argv)
}

/// The start every PDF command shares: JSON output and the domain, ahead of the command.
fn head(domain: &str, rest: &[&str]) -> Result<Vec<String>, String> {
    check_name("domain", domain)?;
    Ok(["--json", "--domain", domain].into_iter().chain(rest.iter().copied()).map(String::from).collect())
}

/// Why a project report cannot be exported: it is one project's report, so it needs a project (PDF1-H2).
pub const PROJECT_NEEDED: &str = "A project report needs a project. Pick one first.";

/// The format and the destination, the last flags of every export: `--format pdf` is sent even though Living Memory infers it
/// from a `.pdf` destination, since the name typed in the save dialog may have another extension.
fn out_argv(out: &str) -> [String; 4] {
    ["--format".into(), "pdf".into(), "--out".into(), out.into()]
}

/// `--json --domain D pdf export --template T [scope] [--agent] [--archived] [look] --format pdf --out PATH`. It runs as the main
/// actor (the child has no `LIVING_MEMORY_ACTOR`): a viewer may not write files. `agent` reads the agent-written wiki (the wiki
/// template only). A project report without a project is refused here, before the save dialog opens.
#[allow(clippy::too_many_arguments)] // each argument is one flag of the command
pub fn export_argv(domain: &str, template: &str, project: Option<&str>, refs: &[String], query: Option<&str>, agent: bool, archived: bool, look: &Look, out: &str) -> Result<Vec<String>, String> {
    if !TEMPLATES.contains(&template) {
        return Err(format!("Unknown template {template:?}"));
    }
    if template == "project" && project.is_none_or(str::is_empty) {
        return Err(PROJECT_NEEDED.into());
    }
    let mut argv = head(domain, &["pdf", "export", "--template", template])?;
    argv.extend(scope_argv(project, refs, query)?);
    if agent {
        argv.push("--agent".into());
    }
    if archived {
        argv.push("--archived".into());
    }
    argv.extend(look_argv(look)?);
    argv.extend(out_argv(out));
    Ok(argv)
}

/// `--json --domain D pdf agent export NAME [look] --format pdf --out PATH`: a saved agent document as a PDF.
pub fn agent_export_argv(domain: &str, name: &str, look: &Look, out: &str) -> Result<Vec<String>, String> {
    check_doc_name(name)?;
    let mut argv = head(domain, &["pdf", "agent", "export", name])?;
    argv.extend(look_argv(look)?);
    argv.extend(out_argv(out));
    Ok(argv)
}

/// The launch of a PDF child process: the bridge's own, with the store root it pinned, so an export or a build reads the store the
/// dialog's list came from (PDF1-H9).
fn child_launch(bridge: &Bridge) -> Launch {
    bridge.effective_launch()
}

/// `--json --domain D pdf agent build NAME [--request=TEXT] [scope] [--restructure] [--dry-run] --progress`. No `--budget`: a
/// manual build gets Living Memory's default. The request goes as `--request=TEXT` for the same reason as the query.
#[allow(clippy::too_many_arguments)] // each argument is one flag of the command
pub fn agent_build_argv(domain: &str, name: &str, request: Option<&str>, project: Option<&str>, refs: &[String], query: Option<&str>, restructure: bool, dry_run: bool) -> Result<Vec<String>, String> {
    check_doc_name(name)?;
    let mut argv = head(domain, &["pdf", "agent", "build", name])?;
    if let Some(request) = request.map(str::trim).filter(|r| !r.is_empty()) {
        argv.push(format!("--request={request}"));
    }
    argv.extend(scope_argv(project, refs, query)?);
    if restructure {
        argv.push("--restructure".into());
    }
    if dry_run {
        argv.push("--dry-run".into());
    }
    argv.push("--progress".into());
    Ok(argv)
}

/// Anything but letters, digits, `-`, `_` and `.` becomes `_` (as `wiki_file_name`).
fn safe(s: &str) -> String {
    s.chars().map(|c| if c.is_ascii_alphanumeric() || "-_.".contains(c) { c } else { '_' }).collect()
}

/// The save dialog's suggested name for a template: `domain[-project]-<what>.pdf`.
pub fn pdf_file_name(domain: &str, template: &str, project: Option<&str>, agent: bool) -> String {
    let what = match (template, agent) {
        ("project", _) => "project-report".to_string(),
        ("decisions", _) => "decision-log".to_string(),
        ("runbooks", _) => "runbook-handbook".to_string(),
        ("wiki", true) => "agent-wiki".to_string(),
        (other, _) => safe(other),
    };
    let project = project.filter(|p| !p.is_empty()).map(|p| format!("-{}", safe(p))).unwrap_or_default();
    format!("{}{project}-{what}.pdf", safe(domain))
}

/// The save dialog's suggested name for a saved agent document: `domain-name.pdf`.
pub fn agent_file_name(domain: &str, name: &str) -> String {
    format!("{}-{}.pdf", safe(domain), safe(name))
}

/// A build runs on Claude Code; a user who hid it in Settings has no way to see or stop one, so Rust refuses it (a dry run too).
fn check_shown(saved: &Settings) -> Result<(), String> {
    wiki_build::check_shown(saved).map_err(|_| "Claude Code is hidden in Settings. Show it again to build PDF documents.".to_string())
}

/// Ask where to save with the native dialog, check the path as Save As does, have Living Memory write the PDF there, and open it.
/// None when the dialog was cancelled; otherwise Living Memory's result (`path`, `pages`, ...).
fn save_and_print(app: &AppHandle, launch: &Launch, suggested: &str, argv: &dyn Fn(&str) -> Result<Vec<String>, String>) -> Result<Option<Value>, String> {
    use tauri_plugin_dialog::DialogExt;
    use tauri_plugin_opener::OpenerExt;
    let Some(picked) = app.dialog().file().add_filter("PDF", &["pdf"]).set_file_name(suggested).blocking_save_file() else {
        return Ok(None);
    };
    let path = picked.into_path().map_err(|e| e.to_string())?;
    let state = app.state::<AppState>();
    crate::opens::may_save_as(&crate::studio::protected(&state), &path)?;
    let chosen = path.to_string_lossy().into_owned();
    let result = wiki_build::output(launch, &argv(&chosen)?)?;
    let written = result.get("path").and_then(Value::as_str).unwrap_or(&chosen).to_string();
    app.opener().open_path(&written, None::<&str>).map_err(|e| format!("Saved {written}, but could not open it: {e}"))?;
    Ok(Some(result))
}

/// Export memory as a PDF from a template. The arguments are checked before the save dialog opens.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // each argument is one flag of the command
pub async fn pdf_export(app: AppHandle, state: State<'_, AppState>, domain: String, template: String, project: Option<String>, refs: Vec<String>, query: Option<String>, agent: bool, archived: bool, look: Look) -> Result<Option<Value>, String> {
    let launch = child_launch(&state.bridge);
    blocking(move || {
        let argv = |out: &str| export_argv(&domain, &template, project.as_deref(), &refs, query.as_deref(), agent, archived, &look, out);
        argv("")?;
        save_and_print(&app, &launch, &pdf_file_name(&domain, &template, project.as_deref(), agent), &argv)
    })
    .await
}

/// Export a saved agent document as a PDF. Nothing is written by a model: it prints what the last build wrote.
#[tauri::command]
pub async fn pdf_agent_export(app: AppHandle, state: State<'_, AppState>, domain: String, name: String, look: Look) -> Result<Option<Value>, String> {
    let launch = child_launch(&state.bridge);
    blocking(move || {
        let argv = |out: &str| agent_export_argv(&domain, &name, &look, out);
        argv("")?;
        save_and_print(&app, &launch, &agent_file_name(&domain, &name), &argv)
    })
    .await
}

/// Build or rebuild a saved agent document (or dry-run it: the calls and budget it would use, spending nothing), as
/// `wiki_agent_build` does the agent wiki: its own Living Memory process, `pdf-build-progress` and `pdf-build-done` events, and
/// the one slot for paid builds (a wiki build running refuses it, and the other way round). Returns Living Memory's result.
#[tauri::command]
#[allow(clippy::too_many_arguments)] // each argument is one flag of the command
pub async fn pdf_agent_build(app: AppHandle, state: State<'_, AppState>, domain: String, name: String, request: Option<String>, project: Option<String>, refs: Vec<String>, query: Option<String>, restructure: bool, dry_run: bool) -> Result<Value, String> {
    let launch = child_launch(&state.bridge);
    let settings_path = state.settings_path.clone();
    blocking(move || {
        let saved = settings::load(&settings_path);
        check_shown(&saved)?;
        let argv = agent_build_argv(&domain, &name, request.as_deref(), project.as_deref(), &refs, query.as_deref(), restructure, dry_run)?;
        let emit = |event: &str, payload: Value| {
            let _ = app.emit(event, payload);
        };
        let claude = || wiki_build::claude_override(&crate::agent::claude::available(&saved)).map(String::from);
        wiki_build::run_job(&emit, &launch, &Job { kind: Kind::Pdf, argv, domain: &domain, scope: &name, dry_run }, &claude)
    })
    .await
}

/// The PDF document build running now (`{ domain, scope }`, the scope being the document's name), or null.
#[tauri::command]
pub fn pdf_agent_running() -> Option<Value> {
    wiki_build::active_of(Kind::Pdf)
}

/// Stop the running PDF document build. The sections it already wrote are kept.
#[tauri::command]
pub fn pdf_agent_cancel() {
    wiki_build::cancel_of(Kind::Pdf);
}

/// Stop the PDF export that is printing (PDF1-H6). Its command then fails with `Export cancelled.`, and nothing is opened.
#[tauri::command]
pub fn pdf_export_cancel() {
    wiki_build::cancel_exports();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn an_export_sends_every_flag_and_repeats_ref() {
        let look = Look { theme: Some("emerald".into()), paper: Some("a4".into()), cover: true, contents: true };
        let argv = export_argv("demo", "notes", Some("core"), &s(&["demo:aaaa1111", "demo:bbbb2222"]), Some("  wiki work "), false, true, &look, "C:/x/out.pdf").unwrap();
        assert_eq!(
            argv,
            s(&[
                "--json", "--domain", "demo", "pdf", "export", "--template", "notes", "--project", "core", "--ref", "demo:aaaa1111", "--ref", "demo:bbbb2222",
                "--query=wiki work", "--archived", "--cover", "--contents", "--theme", "emerald", "--paper", "a4", "--format", "pdf", "--out", "C:/x/out.pdf",
            ])
        );
        let wiki = export_argv("demo", "wiki", None, &[], None, true, false, &Look::default(), "o.pdf").unwrap();
        assert_eq!(wiki, s(&["--json", "--domain", "demo", "pdf", "export", "--template", "wiki", "--agent", "--format", "pdf", "--out", "o.pdf"]));
    }

    #[test]
    fn a_left_out_theme_or_paper_sends_no_flag_and_empty_scope_is_dropped() {
        let argv = export_argv("demo", "decisions", Some(""), &[], Some("   "), false, false, &Look::default(), "o.pdf").unwrap();
        assert_eq!(argv, s(&["--json", "--domain", "demo", "pdf", "export", "--template", "decisions", "--format", "pdf", "--out", "o.pdf"]));
        assert!(!argv.iter().any(|a| a == "--theme" || a == "--paper" || a == "--cover" || a == "--contents"));
    }

    #[test]
    fn unknown_templates_themes_papers_and_flag_like_names_are_refused() {
        let out = |template: &str, look: Look| export_argv("demo", template, Some("core"), &[], None, false, false, &look, "o.pdf");
        assert_eq!(out("report", Look::default()), Err("Unknown template \"report\"".into()));
        assert_eq!(out("project", Look { theme: Some("dark".into()), ..Default::default() }), Err("Unknown theme \"dark\"".into()));
        assert_eq!(out("project", Look { paper: Some("legal".into()), ..Default::default() }), Err("Unknown paper size \"legal\"".into()));
        for theme in crate::WIKI_THEMES {
            assert!(out("project", Look { theme: Some(theme.into()), ..Default::default() }).is_ok(), "{theme}");
        }
        for template in TEMPLATES {
            assert!(out(template, Look { paper: Some("letter".into()), ..Default::default() }).is_ok(), "{template}");
        }
        assert!(export_argv("--help", "project", None, &[], None, false, false, &Look::default(), "o").is_err());
        assert!(export_argv("demo", "project", Some("-x"), &[], None, false, false, &Look::default(), "o").is_err());
        assert!(export_argv("demo", "notes", None, &s(&["--all"]), None, false, false, &Look::default(), "o").is_err());
        // A query that starts with a dash stays one value.
        let argv = export_argv("demo", "notes", None, &[], Some("-draft"), false, false, &Look::default(), "o").unwrap();
        assert!(argv.contains(&"--query=-draft".to_string()));
    }

    #[test]
    fn a_project_report_without_a_project_is_refused() {   // PDF1-H2
        for project in [None, Some("")] {
            assert_eq!(export_argv("demo", "project", project, &[], None, false, false, &Look::default(), ""), Err(PROJECT_NEEDED.into()));
        }
        assert!(export_argv("demo", "project", Some("core"), &[], None, false, false, &Look::default(), "").is_ok());
        assert!(export_argv("demo", "decisions", None, &[], None, false, false, &Look::default(), "").is_ok());
    }

    #[test]
    fn pdf_children_read_the_store_the_bridge_pinned() {   // PDF1-H9
        let bridge = Bridge::new(Launch { program: "py".into(), args: vec![], script: "x.py".into(), root: None });
        bridge.pin_root(bridge.generation(), std::path::PathBuf::from("C:/stores/a"));
        assert_eq!(child_launch(&bridge).root, Some(std::path::PathBuf::from("C:/stores/a")));
    }

    #[test]
    fn an_agent_document_exports_and_builds_with_its_own_flags() {
        let look = Look { theme: Some("purple".into()), paper: Some("letter".into()), cover: false, contents: true };
        assert_eq!(
            agent_export_argv("demo", "hm-brief", &look, "C:/x/b.pdf").unwrap(),
            s(&["--json", "--domain", "demo", "pdf", "agent", "export", "hm-brief", "--contents", "--theme", "purple", "--paper", "letter", "--format", "pdf", "--out", "C:/x/b.pdf"])
        );
        assert_eq!(
            agent_build_argv("demo", "hm-brief", Some(" two pages on --the wiki "), Some("core"), &s(&["demo:aaaa1111"]), Some("wiki"), true, true).unwrap(),
            s(&[
                "--json", "--domain", "demo", "pdf", "agent", "build", "hm-brief", "--request=two pages on --the wiki", "--project", "core", "--ref", "demo:aaaa1111",
                "--query=wiki", "--restructure", "--dry-run", "--progress",
            ])
        );
        // A rebuild sends no request (the saved one stays), no budget and no actor.
        let rebuild = agent_build_argv("demo", "hm-brief", None, None, &[], None, false, false).unwrap();
        assert_eq!(rebuild, s(&["--json", "--domain", "demo", "pdf", "agent", "build", "hm-brief", "--progress"]));
        assert!(!rebuild.iter().any(|a| a.starts_with("--budget") || a.starts_with("--actor")));
    }

    #[test]
    fn a_document_name_follows_living_memory_s_pattern() {
        for good in ["a", "hm-brief", "2026-q4", &"x".repeat(48)] {
            assert!(check_doc_name(good).is_ok(), "{good}");
        }
        for bad in ["", "-brief", "Brief", "hm brief", "hm_brief", "../x", &"x".repeat(49)] {
            assert!(check_doc_name(bad).is_err(), "{bad}");
        }
        assert!(agent_export_argv("demo", "--help", &Look::default(), "o").is_err());
        assert!(agent_build_argv("demo", "Bad Name", Some("x"), None, &[], None, false, false).is_err());
    }

    #[test]
    fn the_suggested_file_name_is_sanitised() {
        assert_eq!(pdf_file_name("sandbox", "project", Some("hivemind"), false), "sandbox-hivemind-project-report.pdf");
        assert_eq!(pdf_file_name("a b/c", "decisions", None, false), "a_b_c-decision-log.pdf");
        assert_eq!(pdf_file_name("sandbox", "runbooks", Some("core x"), false), "sandbox-core_x-runbook-handbook.pdf");
        assert_eq!(pdf_file_name("sandbox", "notes", Some(""), false), "sandbox-notes.pdf");
        assert_eq!(pdf_file_name("sandbox", "wiki", None, false), "sandbox-wiki.pdf");
        assert_eq!(pdf_file_name("sandbox", "wiki", None, true), "sandbox-agent-wiki.pdf");
        assert_eq!(agent_file_name("sand:box", "hm-brief"), "sand_box-hm-brief.pdf");
    }

    #[test]
    fn a_hidden_claude_code_refuses_a_document_build() {
        assert!(check_shown(&Settings::default()).is_ok());
        let hidden = Settings { hidden_engines: Some(vec!["claude".into()]), ..Default::default() };
        assert_eq!(check_shown(&hidden), Err("Claude Code is hidden in Settings. Show it again to build PDF documents.".into()));
    }

    #[test]
    fn the_look_comes_from_the_webview_with_defaults() {
        let look: Look = serde_json::from_value(serde_json::json!({ "theme": "emerald-light" })).unwrap();
        assert_eq!((look.theme.as_deref(), look.paper.as_deref(), look.cover, look.contents), (Some("emerald-light"), None, false, false));
    }
}
