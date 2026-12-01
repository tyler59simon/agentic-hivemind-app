//! Where to find Python and Living Memory. Environment variables override the saved settings,
//! which override the platform defaults that Living Memory's install.py uses.
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Default, Debug, PartialEq)]
pub struct Settings {
    /// Python interpreter (full path or a command on PATH).
    pub python: Option<String>,
    /// Path to living_memory.py.
    pub script: Option<String>,
    /// Store root; None lets Living Memory resolve its own (config pointer, env).
    pub root: Option<String>,
    /// Global hotkey for quick capture; None means the default, "" turns it off.
    pub capture_shortcut: Option<String>,
    /// Closing the main window hides it to the tray (default on) so the hotkey keeps working.
    pub close_to_tray: Option<bool>,
    /// The Claude Code program for agent sessions; None looks in the usual places.
    pub claude_path: Option<String>,
    /// The Codex program for terminals and Codex sessions; None looks in the usual places.
    pub codex_path: Option<String>,
    /// Spending limit for one agent session, in US dollars; None means the default.
    pub agent_budget_usd: Option<f64>,
    /// Folder of the Architecture Suite plugin, for when Claude Code does not have it installed.
    pub architecture_suite_plugin: Option<String>,
    /// Folders the user picked with the native dialog, for sessions outside a project. Changed only by `folder_pick` and
    /// `folder_forget`.
    #[serde(default)]
    pub other_folders: Option<Vec<String>>,
    /// Commands agent sessions may run without asking, per project slug (for example `npm test`). Checked in Rust before use.
    #[serde(default)]
    pub allowed_commands: Option<BTreeMap<String, Vec<String>>>,
    /// Whether finished sessions are reviewed for knowledge and skills worth keeping (default on).
    #[serde(default)]
    pub learning_reviewer: Option<bool>,
    /// The most the reviewer and the executive calls (with the commit reviews and briefings automations ask for) may spend
    /// in one day, in US dollars; None means the default.
    #[serde(default)]
    pub learning_daily_usd: Option<f64>,
    /// The most the sessions and wiki rebuilds automations start may spend in one day, in US dollars; None means the default.
    #[serde(default)]
    pub automation_daily_usd: Option<f64>,
    /// The most one reviewer call may spend, in US dollars; None means the default.
    #[serde(default)]
    pub review_call_usd: Option<f64>,
    /// The most each executive call may spend, in US dollars, by call (the names in EXECUTIVE_CALLS); a call left out uses
    /// its default.
    #[serde(default)]
    pub executive_call_usd: Option<BTreeMap<String, f64>>,
    /// Whether reviewed patches to a well-used skill are published without asking (default off).
    #[serde(default)]
    pub skills_auto_patch: Option<bool>,
    /// An architecture-rules/v1 file per system slug, for the drift check. Checked in Rust before use.
    #[serde(default)]
    pub architecture_rules: Option<BTreeMap<String, String>>,
    /// Engines the user hid from the interface ("claude", "codex"). Strings, so an unknown value never breaks loading.
    #[serde(default)]
    pub hidden_engines: Option<Vec<String>>,
    /// Whether Claude calls run although Claude Code managed policy is deployed (default off): the executive chat, the reviewer
    /// and the one-shot calls are refused otherwise. Managed hooks then run in them.
    #[serde(default)]
    pub claude_under_managed_policy: Option<bool>,
    /// Zoom of every window, 1.0 for 100% (DESK-ZOOM). Changed only by `ui_zoom_set`.
    #[serde(default)]
    pub ui_zoom: Option<f64>,
    /// Colour theme, one of `THEMES` (DESK-11). Changed only by `appearance_set`; an unknown value is ignored.
    #[serde(default, deserialize_with = "lenient")]
    pub theme: Option<String>,
    /// Default document background, one of `PAPERS`. Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub document_background: Option<String>,
    /// Document text size multiple, one of `DOC_SIZES`. Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub document_size: Option<f64>,
    /// Zoom a document opens at until it gets its own (DOC-ZOOM): a number from `DOC_ZOOMS` or "fit-width", so a JSON value.
    /// Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub document_zoom: Option<serde_json::Value>,
    /// How a note opens, one of `DEFAULT_MODES`. Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub default_mode: Option<String>,
    /// Whether notes are spell-checked, on when unset (DESK-8). Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub spellcheck: Option<bool>,
    /// Typography and density (DESK-TYPE), each one of the lists below. Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub ui_font: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    pub doc_font: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    pub mono_font: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    pub doc_line_height: Option<f64>,
    #[serde(default, deserialize_with = "lenient")]
    pub doc_width: Option<String>,
    #[serde(default, deserialize_with = "lenient")]
    pub density: Option<String>,
    /// File names of the CSS snippets that are switched on (DOCOS-1H D). Changed only by `appearance_set`.
    #[serde(default, deserialize_with = "lenient")]
    pub css_snippets: Option<Vec<String>>,
    /// Keyboard shortcuts the user changed, by shortcut id (DESK-KEYS). Changed only by `shortcuts_set`; read through
    /// `shortcuts::get`, which drops entries that are not well formed.
    #[serde(default, deserialize_with = "lenient_strings")]
    pub shortcuts: Option<BTreeMap<String, String>>,
}

/// A value of the wrong type reads as unset, so one bad appearance field never fails the whole settings file.
fn lenient<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(deserializer: D) -> Result<Option<T>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value::<Option<T>>(value).unwrap_or(None))
}

/// A map of text values read entry by entry: an entry whose value is not text is dropped and the others are kept; anything
/// that is not a map reads as unset.
fn lenient_strings<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<BTreeMap<String, String>>, D::Error> {
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(value.as_object().map(|map| map.iter().filter_map(|(k, v)| v.as_str().map(|text| (k.clone(), text.to_string()))).collect()))
}

/// On macOS Cmd+Option+M minimizes every window of the front app, so Shift is added there (MACOS-1D). Keep in step with
/// `DEFAULT_SHORTCUT` in src/features/settings/SettingsForm.tsx.
pub const DEFAULT_CAPTURE_SHORTCUT: &str = if cfg!(target_os = "macos") { "CommandOrControl+Alt+Shift+M" } else { "CommandOrControl+Alt+M" };
pub const DEFAULT_AGENT_BUDGET_USD: f64 = 5.0;
pub const DEFAULT_LEARNING_DAILY_USD: f64 = 1.0;
pub const DEFAULT_AUTOMATION_DAILY_USD: f64 = 5.0;
pub const DEFAULT_REVIEW_CALL_USD: f64 = 0.25;
/// The executive workspace's calls and the most each may spend by default.
pub const EXECUTIVE_CALLS: [(&str, f64); 2] = [("brief", 0.5), ("extract", 0.25)];

/// A daily cap as saved: zero or more; anything else is the default.
fn daily(saved: Option<f64>, default: f64) -> f64 {
    saved.filter(|usd| usd.is_finite() && *usd >= 0.0).unwrap_or(default)
}

/// One call's limit as saved: at least a cent (a call with no money cannot run; the daily cap turns calls off), else the
/// default, and never more than the daily cap it draws from, so a call can always be afforded on a fresh day. Whole cents,
/// since the CLI is given the limit in cents and the reservation must match it.
fn per_call(saved: Option<f64>, default: f64, cap: f64) -> f64 {
    let cents = |usd: f64| (usd * 100.0).round() / 100.0;
    let usd = saved.filter(|usd| usd.is_finite() && cents(*usd) >= 0.01).map_or(default, cents);
    if cap > 0.0 { usd.min(cap.max(0.01)) } else { usd }
}

impl Settings {
    /// The spending limit to give an agent session.
    pub fn agent_budget_usd(&self) -> f64 {
        self.agent_budget_usd.filter(|usd| usd.is_finite() && *usd > 0.0).unwrap_or(DEFAULT_AGENT_BUDGET_USD)
    }

    /// The commands a project allows, as saved (each is checked again where it becomes a rule).
    pub fn allowed_commands(&self, project: &str) -> Vec<String> {
        self.allowed_commands.as_ref().and_then(|all| all.get(project)).cloned().unwrap_or_default()
    }

    pub fn learning_reviewer(&self) -> bool {
        self.learning_reviewer.unwrap_or(true)
    }

    /// The window zoom, 1.0 when unset or out of range.
    pub fn ui_zoom(&self) -> f64 {
        self.ui_zoom.map(clamp_zoom).unwrap_or(1.0)
    }

    /// The saved theme, None when unset or not a known one.
    pub fn theme(&self) -> Option<&str> {
        self.theme.as_deref().filter(|v| valid_theme(v))
    }

    pub fn document_background(&self) -> Option<&str> {
        self.document_background.as_deref().filter(|v| valid_paper(v))
    }

    pub fn document_size(&self) -> Option<f64> {
        self.document_size.filter(|v| valid_doc_size(*v))
    }

    pub fn document_zoom(&self) -> Option<serde_json::Value> {
        self.document_zoom.clone().filter(valid_doc_zoom)
    }

    pub fn default_mode(&self) -> Option<&str> {
        self.default_mode.as_deref().filter(|v| valid_default_mode(v))
    }

    pub fn spellcheck(&self) -> Option<bool> {
        self.spellcheck
    }

    pub fn ui_font(&self) -> Option<&str> {
        self.ui_font.as_deref().filter(|v| valid_ui_font(v))
    }

    pub fn doc_font(&self) -> Option<&str> {
        self.doc_font.as_deref().filter(|v| valid_doc_font(v))
    }

    pub fn mono_font(&self) -> Option<&str> {
        self.mono_font.as_deref().filter(|v| valid_mono_font(v))
    }

    pub fn doc_line_height(&self) -> Option<f64> {
        self.doc_line_height.filter(|v| valid_line_height(*v))
    }

    pub fn doc_width(&self) -> Option<&str> {
        self.doc_width.as_deref().filter(|v| valid_doc_width(v))
    }

    pub fn density(&self) -> Option<&str> {
        self.density.as_deref().filter(|v| valid_density(v))
    }

    /// The enabled snippet file names: valid names only, each once, the first 100.
    pub fn css_snippets(&self) -> Option<Vec<String>> {
        self.css_snippets.as_ref().map(|names| crate::snippets::normalize(names))
    }

    /// The daily cap for the reviewer and the executive calls; zero turns them off.
    pub fn learning_daily_usd(&self) -> f64 {
        daily(self.learning_daily_usd, DEFAULT_LEARNING_DAILY_USD)
    }

    /// The daily cap for the sessions and wiki rebuilds automations start; zero turns them off. Before this cap existed, a
    /// learning cap of zero also stopped these automations, so a settings file from then keeps them stopped.
    pub fn automation_daily_usd(&self) -> f64 {
        let off_before = self.automation_daily_usd.is_none() && self.learning_daily_usd == Some(0.0);
        if off_before { 0.0 } else { daily(self.automation_daily_usd, DEFAULT_AUTOMATION_DAILY_USD) }
    }

    /// The most one reviewer call may spend.
    pub fn review_call_usd(&self) -> f64 {
        per_call(self.review_call_usd, DEFAULT_REVIEW_CALL_USD, self.learning_daily_usd())
    }

    /// The most each executive call may spend, for every name in EXECUTIVE_CALLS.
    pub fn executive_calls_usd(&self) -> BTreeMap<String, f64> {
        let saved = |name: &str| self.executive_call_usd.as_ref().and_then(|all| all.get(name)).copied();
        EXECUTIVE_CALLS.iter().map(|(name, default)| (name.to_string(), per_call(saved(name), *default, self.learning_daily_usd()))).collect()
    }

    pub fn architecture_rules(&self, system: &str) -> Option<std::path::PathBuf> {
        self.architecture_rules.as_ref()?.get(system).filter(|p| !p.trim().is_empty()).map(std::path::PathBuf::from)
    }

    pub fn skills_auto_patch(&self) -> bool {
        self.skills_auto_patch.unwrap_or(false)
    }

    pub fn claude_under_managed_policy(&self) -> bool {
        self.claude_under_managed_policy.unwrap_or(false)
    }

    /// Whether the user keeps the engine shown (default: both are).
    pub fn shows(&self, engine: crate::agent::Engine) -> bool {
        let name = match engine {
            crate::agent::Engine::Claude => "claude",
            crate::agent::Engine::Codex => "codex",
        };
        !self.hidden_engines.iter().flatten().any(|h| h == name)
    }

    /// The hotkey to register, or None when the user turned it off.
    pub fn capture_shortcut(&self) -> Option<String> {
        match self.capture_shortcut.as_deref().map(str::trim) {
            None => Some(DEFAULT_CAPTURE_SHORTCUT.to_string()),
            Some("") => None,
            Some(s) => Some(s.to_string()),
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub script: PathBuf,
    pub root: Option<PathBuf>,
}

/// The smallest and largest window zoom.
pub const ZOOM_MIN: f64 = 0.5;
pub const ZOOM_MAX: f64 = 2.0;

/// A zoom inside the allowed range; anything that is not a number is 100%.
pub fn clamp_zoom(zoom: f64) -> f64 {
    if zoom.is_finite() { zoom.clamp(ZOOM_MIN, ZOOM_MAX) } else { 1.0 }
}

/// The values the appearance settings may have (DESK-11). Keep in step with src/lib/theme.ts, paper.ts, docSize.ts, docZoom.ts, typography.ts
/// and the "Open notes in" choice in src/features/settings/SettingsForm.tsx.
pub const THEMES: [&str; 4] = ["purple", "emerald", "emerald-light", "system"];
pub const PAPERS: [&str; 2] = ["theme", "white"];
pub const DOC_SIZES: [f64; 5] = [0.9, 1.0, 1.1, 1.25, 1.5];
pub const DOC_ZOOMS: [f64; 12] = [0.5, 0.67, 0.75, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0];
pub const DEFAULT_MODES: [&str; 3] = ["reading", "live", "source"];

pub const UI_FONTS: [&str; 3] = ["jakarta", "segoe", "system"];
pub const DOC_FONTS: [&str; 5] = ["jakarta", "segoe", "system", "georgia", "cambria"];
pub const MONO_FONTS: [&str; 3] = ["jetbrains", "cascadia", "consolas"];
pub const LINE_HEIGHTS: [f64; 3] = [1.4, 1.6, 1.8];
pub const DOC_WIDTHS: [&str; 4] = ["narrow", "normal", "wide", "full"];
pub const DENSITIES: [&str; 2] = ["comfortable", "compact"];

pub fn valid_theme(value: &str) -> bool { THEMES.contains(&value) }
pub fn valid_paper(value: &str) -> bool { PAPERS.contains(&value) }
pub fn valid_doc_size(value: f64) -> bool { DOC_SIZES.contains(&value) }
/// A zoom step as a number, or the text "fit-width" (Fit page needs pages, so it is not a default for every document).
pub fn valid_doc_zoom(value: &serde_json::Value) -> bool {
    value.as_f64().map_or_else(|| value.as_str() == Some("fit-width"), |v| DOC_ZOOMS.contains(&v))
}
pub fn valid_default_mode(value: &str) -> bool { DEFAULT_MODES.contains(&value) }
pub fn valid_ui_font(value: &str) -> bool { UI_FONTS.contains(&value) }
pub fn valid_doc_font(value: &str) -> bool { DOC_FONTS.contains(&value) }
pub fn valid_mono_font(value: &str) -> bool { MONO_FONTS.contains(&value) }
pub fn valid_line_height(value: f64) -> bool { LINE_HEIGHTS.contains(&value) }
pub fn valid_doc_width(value: &str) -> bool { DOC_WIDTHS.contains(&value) }
pub fn valid_density(value: &str) -> bool { DENSITIES.contains(&value) }

/// Serialises read, change and write of the settings file, so two commands that each change one field never undo
/// each other's change.
static WRITE: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Load the settings, let `change` edit them, and save them, with no other writer in between. Nothing is saved when
/// `change` fails.
pub fn update<T>(path: &Path, change: impl FnOnce(&mut Settings) -> Result<T, String>) -> Result<T, String> {
    let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(path);
    let out = change(&mut saved)?;
    save(path, &saved)?;
    Ok(out)
}

/// Like `update`, but the file is written only when `change` returns Some: a change that turns out to be nothing leaves it
/// untouched.
pub fn update_some<T>(path: &Path, change: impl FnOnce(&mut Settings) -> Result<Option<T>, String>) -> Result<Option<T>, String> {
    let _held = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let mut saved = load(path);
    let out = change(&mut saved)?;
    if out.is_some() {
        save(path, &saved)?;
    }
    Ok(out)
}

pub fn load(path: &Path) -> Settings {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, settings: &Settings) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(settings).map_err(|e| e.to_string())?;
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text).map_err(|e| e.to_string())?;
    std::fs::rename(&temp, path).map_err(|e| e.to_string())
}

fn default_script() -> PathBuf {
    let base = if cfg!(windows) {
        dirs::data_local_dir().unwrap_or_default().join("agentic-living-memory")
    } else {
        dirs::home_dir().unwrap_or_default().join(".local/lib/agentic-living-memory")
    };
    base.join("app").join("living_memory.py")
}

fn pick(env: Option<String>, saved: &Option<String>) -> Option<String> {
    env.filter(|v| !v.trim().is_empty())
        .or_else(|| saved.clone().filter(|v| !v.trim().is_empty()))
}

/// The Python that Living Memory's installer ran under, from the ownership record it writes beside the script.
/// Its hooks run that Python too, so Hivemind and the hooks use the same one.
fn recorded_python(script: &Path) -> Option<String> {
    let text = std::fs::read_to_string(script.parent()?.join(".core-ownership-v1.json")).ok()?;
    let record: serde_json::Value = serde_json::from_str(&text).ok()?;
    let python = record.get("interpreter")?.as_str()?.trim();
    (!python.is_empty() && Path::new(python).is_file()).then(|| python.to_string())
}

pub fn resolve(saved: &Settings, env: impl Fn(&str) -> Option<String>) -> Launch {
    let script = pick(env("HIVEMIND_LM_SCRIPT"), &saved.script)
        .map(PathBuf::from)
        .unwrap_or_else(default_script);
    let (program, args) = match pick(env("HIVEMIND_PYTHON"), &saved.python).or_else(|| recorded_python(&script)) {
        Some(python) => (python, vec![]),
        None if cfg!(windows) => ("py".into(), vec!["-3".into()]),
        None => ("python3".into(), vec![]),
    };
    Launch { program, args, script, root: pick(env("HIVEMIND_LM_ROOT"), &saved.root).map(PathBuf::from) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zoom_is_clamped_and_defaults_to_100_percent() {   // DESK-ZOOM
        assert_eq!(Settings::default().ui_zoom(), 1.0);
        assert_eq!(Settings { ui_zoom: Some(1.25), ..Default::default() }.ui_zoom(), 1.25);
        assert_eq!(Settings { ui_zoom: Some(9.0), ..Default::default() }.ui_zoom(), ZOOM_MAX);
        assert_eq!(Settings { ui_zoom: Some(0.1), ..Default::default() }.ui_zoom(), ZOOM_MIN);
        assert_eq!(clamp_zoom(f64::NAN), 1.0);
        assert_eq!(clamp_zoom(f64::INFINITY), 1.0);
        // A file from before the field still loads, and one with it keeps it.
        let old: Settings = serde_json::from_str(r#"{"python": "py"}"#).unwrap();
        assert_eq!((old.python.as_deref(), old.ui_zoom), (Some("py"), None));
        let new: Settings = serde_json::from_str(r#"{"ui_zoom": 1.5}"#).unwrap();
        assert_eq!(new.ui_zoom(), 1.5);
    }

    #[test]
    fn appearance_values_are_checked_and_unknown_ones_ignored_on_load() {   // DESK-11
        assert!(valid_theme("emerald-light") && valid_theme("system") && !valid_theme("sepia") && !valid_theme(""));
        assert!(valid_paper("white") && valid_paper("theme") && !valid_paper("black"));
        assert!(valid_doc_size(0.9) && valid_doc_size(1.0) && valid_doc_size(1.5) && !valid_doc_size(1.2) && !valid_doc_size(f64::NAN));
        assert!(valid_default_mode("live") && !valid_default_mode("history"));
        let none = Settings::default();
        assert_eq!((none.theme(), none.document_background(), none.document_size(), none.default_mode()), (None, None, None, None));
        let bad: Settings = serde_json::from_str(r#"{"theme": "sepia", "document_background": "x", "document_size": 3, "default_mode": "hex"}"#).unwrap();
        assert_eq!((bad.theme(), bad.document_background(), bad.document_size(), bad.default_mode()), (None, None, None, None));
        let good: Settings = serde_json::from_str(r#"{"theme": "emerald", "document_background": "white", "document_size": 1.25, "default_mode": "source", "spellcheck": false}"#).unwrap();
        assert_eq!((good.theme(), good.document_background(), good.document_size(), good.default_mode(), good.spellcheck()), (Some("emerald"), Some("white"), Some(1.25), Some("source"), Some(false)));
        assert_eq!(Settings::default().spellcheck(), None);
    }

    #[test]
    fn document_zoom_is_a_step_or_fit_width() {   // DOC-ZOOM
        use serde_json::json;
        for step in DOC_ZOOMS { assert!(valid_doc_zoom(&json!(step)), "{step}"); }
        assert!(valid_doc_zoom(&json!("fit-width")) && valid_doc_zoom(&json!(1)) && valid_doc_zoom(&json!(0.67)));
        for bad in [json!(0.8), json!(0), json!(3.5), json!(-1), json!("fit-page"), json!("1"), json!("Fit-width"), json!(null), json!(true), json!([1])] {
            assert!(!valid_doc_zoom(&bad), "{bad}");
        }
        assert_eq!(Settings::default().document_zoom(), None);
        let good: Settings = serde_json::from_str(r#"{"document_zoom": 1.5}"#).unwrap();
        assert_eq!(good.document_zoom(), Some(json!(1.5)));
        let fit: Settings = serde_json::from_str(r#"{"document_zoom": "fit-width"}"#).unwrap();
        assert_eq!(fit.document_zoom(), Some(json!("fit-width")));
        // An unknown value reads as unset, and a value of the wrong type does not fail the file.
        let unknown: Settings = serde_json::from_str(r#"{"python": "py", "document_zoom": 4}"#).unwrap();
        assert_eq!((unknown.python.as_deref(), unknown.document_zoom()), (Some("py"), None));
        let wrong: Settings = serde_json::from_str(r#"{"python": "py", "document_zoom": {"a": 1}}"#).unwrap();
        assert_eq!((wrong.python.as_deref(), wrong.document_zoom()), (Some("py"), None));
    }

    #[test]
    fn typography_values_are_checked_and_unknown_ones_ignored_on_load() {   // DESK-TYPE
        assert!(valid_ui_font("jakarta") && valid_ui_font("segoe") && valid_ui_font("system") && !valid_ui_font("georgia") && !valid_ui_font("Arial, serif"));
        assert!(valid_doc_font("georgia") && valid_doc_font("cambria") && valid_doc_font("jakarta") && !valid_doc_font("consolas"));
        assert!(valid_mono_font("jetbrains") && valid_mono_font("cascadia") && valid_mono_font("consolas") && !valid_mono_font("monospace"));
        assert!(valid_line_height(1.4) && valid_line_height(1.6) && valid_line_height(1.8) && !valid_line_height(1.5) && !valid_line_height(f64::NAN));
        assert!(valid_doc_width("narrow") && valid_doc_width("full") && !valid_doc_width("54rem"));
        assert!(valid_density("compact") && valid_density("comfortable") && !valid_density("dense"));
        let none = Settings::default();
        assert_eq!((none.ui_font(), none.doc_font(), none.mono_font(), none.doc_line_height(), none.doc_width(), none.density()), (None, None, None, None, None, None));
        let good: Settings = serde_json::from_str(r#"{"ui_font": "segoe", "doc_font": "georgia", "mono_font": "cascadia", "doc_line_height": 1.8, "doc_width": "wide", "density": "compact"}"#).unwrap();
        assert_eq!((good.ui_font(), good.doc_font(), good.mono_font(), good.doc_line_height(), good.doc_width(), good.density()),
            (Some("segoe"), Some("georgia"), Some("cascadia"), Some(1.8), Some("wide"), Some("compact")));
        // An unknown value reads as unset; a value of the wrong type does not fail the file.
        let unknown: Settings = serde_json::from_str(r#"{"ui_font": "comic", "doc_line_height": 1.5, "density": "dense"}"#).unwrap();
        assert_eq!((unknown.ui_font(), unknown.doc_line_height(), unknown.density()), (None, None, None));
        let bad: Settings = serde_json::from_str(r#"{"python": "py", "doc_font": 3, "mono_font": ["x"], "doc_line_height": "1.6", "doc_width": {"a": 1}, "density": 1.0}"#).unwrap();
        assert_eq!(bad.python.as_deref(), Some("py"));
        assert_eq!((bad.doc_font, bad.mono_font, bad.doc_line_height, bad.doc_width, bad.density), (None, None, None, None, None));
    }

    #[test]
    fn css_snippets_round_trip_and_an_old_file_without_them_loads() {   // DOCOS-1H D
        let old: Settings = serde_json::from_str(r#"{"python": "py"}"#).unwrap();
        assert_eq!((old.css_snippets(), old.python.as_deref()), (None, Some("py")));
        let bad: Settings = serde_json::from_str(r#"{"python": "py", "css_snippets": "a.css"}"#).unwrap();
        assert_eq!((bad.css_snippets(), bad.python.as_deref()), (None, Some("py")));
        let dir = std::env::temp_dir().join(format!("hivemind-settings-snippets-{}", std::process::id()));
        let path = dir.join("settings.json");
        save(&path, &Settings { css_snippets: Some(vec!["a.css".into(), "../x.css".into()]), ..Default::default() }).unwrap();
        // A name that is not a plain snippet file name is dropped on read.
        assert_eq!(load(&path).css_snippets(), Some(vec!["a.css".to_string()]));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn a_saved_snippet_list_is_normalized_on_read() {   // D04
        let names: Vec<String> = ["a.css", "a.css", "NUL.css", "../b.css", "c.css"].iter().map(|s| s.to_string()).collect();
        assert_eq!(Settings { css_snippets: Some(names), ..Default::default() }.css_snippets(), Some(vec!["a.css".to_string(), "c.css".to_string()]));
        let many: Vec<String> = (0..150).map(|i| format!("s{i:03}.css")).collect();
        let kept = Settings { css_snippets: Some(many), ..Default::default() }.css_snippets().unwrap();
        assert_eq!((kept.len(), kept[0].as_str()), (100, "s000.css"));
    }

    #[test]
    fn an_appearance_field_of_the_wrong_type_does_not_fail_the_file() {   // DESK-11, C6
        let text = r#"{"python": "py", "ui_zoom": 1.5, "theme": 3, "document_background": ["white"], "document_size": "1.1", "default_mode": {"a": 1}, "spellcheck": "yes"}"#;
        let loaded: Settings = serde_json::from_str(text).unwrap();
        assert_eq!((loaded.python.as_deref(), loaded.ui_zoom), (Some("py"), Some(1.5)));
        assert_eq!((loaded.theme, loaded.document_background, loaded.document_size, loaded.default_mode, loaded.spellcheck), (None, None, None, None, None));
        let dir = std::env::temp_dir().join(format!("hivemind-settings-lenient-{}", std::process::id()));
        let path = dir.join("settings.json");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(&path, text).unwrap();
        assert_eq!(load(&path).python.as_deref(), Some("py"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn update_saves_the_change_and_saves_nothing_when_it_fails() {
        let dir = std::env::temp_dir().join(format!("hivemind-settings-update-{}", std::process::id()));
        let path = dir.join("settings.json");
        save(&path, &Settings { python: Some("py".into()), ..Default::default() }).unwrap();
        let kept = update(&path, |s| { s.ui_zoom = Some(1.1); Ok(7) }).unwrap();
        assert_eq!(kept, 7);
        assert_eq!(load(&path), Settings { python: Some("py".into()), ui_zoom: Some(1.1), ..Default::default() });
        let failed: Result<(), String> = update(&path, |s| { s.python = None; Err("no".into()) });
        assert_eq!(failed, Err("no".to_string()));
        assert_eq!(load(&path).python.as_deref(), Some("py"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn env_beats_saved_beats_default() {
        let saved = Settings { python: Some("C:/py.exe".into()), script: Some("saved.py".into()), ..Default::default() };
        let launch = resolve(&saved, |k| (k == "HIVEMIND_LM_SCRIPT").then(|| "env.py".to_string()));
        assert_eq!(launch.program, "C:/py.exe");
        assert!(launch.args.is_empty());
        assert_eq!(launch.script, PathBuf::from("env.py"));
        assert_eq!(launch.root, None);
    }

    #[test]
    fn the_python_living_memory_recorded_comes_after_env_and_saved() {   // REG-4
        let dir = std::env::temp_dir().join(format!("hivemind-recorded-python-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let python = dir.join("python.exe");
        std::fs::write(&python, b"").unwrap();
        let script = dir.join("living_memory.py").to_string_lossy().into_owned();
        let record = |value: &str| std::fs::write(dir.join(".core-ownership-v1.json"), value).unwrap();
        let saved = Settings { script: Some(script.clone()), ..Default::default() };
        let fallback = if cfg!(windows) { "py" } else { "python3" };

        record(&serde_json::json!({ "interpreter": python }).to_string());
        assert_eq!(resolve(&saved, |_| None).program, python.to_string_lossy());
        assert!(resolve(&saved, |_| None).args.is_empty());
        let mine = Settings { python: Some("C:/mine.exe".into()), ..saved.clone() };
        assert_eq!(resolve(&mine, |_| None).program, "C:/mine.exe");
        assert_eq!(resolve(&saved, |k| (k == "HIVEMIND_PYTHON").then(|| "env.exe".to_string())).program, "env.exe");

        record(&serde_json::json!({ "interpreter": dir.join("gone.exe") }).to_string());
        assert_eq!(resolve(&saved, |_| None).program, fallback, "a recorded Python that no longer exists");
        record(r#"{"schema": "living-memory-core-ownership-v1"}"#);
        assert_eq!(resolve(&saved, |_| None).program, fallback, "a record from before the field");
        record("not json");
        assert_eq!(resolve(&saved, |_| None).program, fallback);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn blank_values_fall_through_to_defaults() {
        let saved = Settings { python: Some("  ".into()), ..Default::default() };
        let launch = resolve(&saved, |_| Some(String::new()));
        assert!(launch.script.ends_with("app/living_memory.py") || launch.script.ends_with("app\\living_memory.py"));
        assert_ne!(launch.program, "  ");
    }

    #[test]
    fn capture_shortcut_defaults_and_can_be_turned_off() {
        assert_eq!(Settings::default().capture_shortcut().as_deref(), Some(DEFAULT_CAPTURE_SHORTCUT));
        assert_eq!(Settings { capture_shortcut: Some(" ".into()), ..Default::default() }.capture_shortcut(), None);
        assert_eq!(Settings { capture_shortcut: Some("Ctrl+Shift+K".into()), ..Default::default() }.capture_shortcut().as_deref(), Some("Ctrl+Shift+K"));
        // Settings files from before these fields existed still load.
        let old: Settings = serde_json::from_str(r#"{"python":null,"script":null,"root":null}"#).unwrap();
        assert_eq!(old.close_to_tray, None);
        assert_eq!(old.claude_under_managed_policy, None);
        assert!(!old.claude_under_managed_policy(), "off unless the user turns it on");
        assert_eq!((old.claude_path, old.agent_budget_usd, old.architecture_suite_plugin), (None, None, None));
        assert_eq!(old.codex_path, None);
        assert_eq!((old.allowed_commands, old.learning_reviewer, old.learning_daily_usd, old.skills_auto_patch), (None, None, None, None));
        assert_eq!(old.hidden_engines, None);
        assert_eq!((old.automation_daily_usd, old.review_call_usd, old.executive_call_usd), (None, None, None));
    }

    #[test]
    fn every_budget_has_a_default_and_takes_the_users_value() {
        let defaults = Settings::default();
        assert_eq!((defaults.learning_daily_usd(), defaults.automation_daily_usd(), defaults.review_call_usd()), (1.0, 5.0, 0.25));
        let calls = defaults.executive_calls_usd();
        assert_eq!(calls.len(), 2);
        assert_eq!((calls["brief"], calls["extract"]), (0.5, 0.25));

        // Daily caps: zero turns spending off; a bad value is the default.
        let caps = |usd: Option<f64>| {
            let s = Settings { learning_daily_usd: usd, automation_daily_usd: usd, ..Default::default() };
            (s.learning_daily_usd(), s.automation_daily_usd())
        };
        assert_eq!(caps(Some(0.0)), (0.0, 0.0));
        assert_eq!(caps(Some(7.5)), (7.5, 7.5));
        assert_eq!(caps(Some(-1.0)), (1.0, 5.0));
        assert_eq!(caps(Some(f64::NAN)), (1.0, 5.0));

        // Per-call limits: more than zero, else the default; never above the daily cap they draw from.
        let mut executive = BTreeMap::new();
        executive.insert("brief".to_string(), 0.8);
        executive.insert("extract".to_string(), 0.0);
        executive.insert("unknown".to_string(), 9.0);
        // A limit saved for a call that no longer exists (drafting and style learning were removed) is ignored too.
        executive.insert("draft".to_string(), 9.0);
        let s = Settings { review_call_usd: Some(0.4), executive_call_usd: Some(executive), learning_daily_usd: Some(2.0), ..Default::default() };
        assert_eq!(s.review_call_usd(), 0.4);
        let calls = s.executive_calls_usd();
        assert_eq!((calls["brief"], calls["extract"], calls.len()), (0.8, 0.25, 2), "zero is the default; an unknown call is ignored");
        let low_cap = Settings { review_call_usd: Some(0.4), learning_daily_usd: Some(0.3), ..s.clone() };
        assert_eq!((low_cap.review_call_usd(), low_cap.executive_calls_usd()["brief"]), (0.3, 0.3));
        let off = Settings { learning_daily_usd: Some(0.0), ..s };
        assert_eq!(off.review_call_usd(), 0.4, "a zero cap turns calls off at the ledger, not here");
        // Whole cents, as the CLI is given them; under a cent is the default (Codex review R7-2).
        let cents = |usd: f64| Settings { review_call_usd: Some(usd), ..Default::default() }.review_call_usd();
        assert_eq!((cents(0.126), cents(0.004), cents(0.006)), (0.13, 0.25, 0.01));
    }

    #[test]
    fn a_learning_cap_of_zero_from_before_the_automation_cap_keeps_automations_off() {   // Codex review R7-1
        let old: Settings = serde_json::from_str(r#"{"python":null,"script":null,"root":null,"learning_daily_usd":0.0}"#).unwrap();
        assert_eq!(old.automation_daily_usd(), 0.0);
        // Once the user sets the automation cap, it is theirs.
        assert_eq!(Settings { automation_daily_usd: Some(3.0), ..old.clone() }.automation_daily_usd(), 3.0);
        assert_eq!(Settings { learning_daily_usd: Some(2.0), ..old }.automation_daily_usd(), 5.0);
    }

    #[test]
    fn engines_are_shown_unless_hidden() {
        use crate::agent::Engine;
        let default = Settings::default();
        assert!(default.shows(Engine::Claude) && default.shows(Engine::Codex));
        let hidden = Settings { hidden_engines: Some(vec!["codex".into(), "gemini".into()]), ..Default::default() };
        assert!(hidden.shows(Engine::Claude));
        assert!(!hidden.shows(Engine::Codex));
        // An unknown name loads and is ignored.
        let file: Settings = serde_json::from_str(r#"{"python":null,"script":null,"root":null,"hidden_engines":["other"]}"#).unwrap();
        assert!(file.shows(Engine::Claude) && file.shows(Engine::Codex));
    }

    #[test]
    fn allowed_commands_are_per_project() {
        assert!(Settings::default().allowed_commands("pay").is_empty());
        let mut commands = BTreeMap::new();
        commands.insert("pay".to_string(), vec!["npm test".to_string()]);
        let saved = Settings { allowed_commands: Some(commands), ..Default::default() };
        assert_eq!(saved.allowed_commands("pay"), vec!["npm test".to_string()]);
        assert!(saved.allowed_commands("other").is_empty());
    }

    #[test]
    fn agent_budget_defaults_unless_positive() {
        let with = |usd: Option<f64>| Settings { agent_budget_usd: usd, ..Default::default() }.agent_budget_usd();
        assert_eq!(with(None), DEFAULT_AGENT_BUDGET_USD);
        assert_eq!(with(Some(0.0)), DEFAULT_AGENT_BUDGET_USD);
        assert_eq!(with(Some(-2.0)), DEFAULT_AGENT_BUDGET_USD);
        assert_eq!(with(Some(f64::NAN)), DEFAULT_AGENT_BUDGET_USD);
        assert_eq!(with(Some(12.5)), 12.5);
    }

    #[test]
    fn save_then_load_round_trips() {
        let dir = std::env::temp_dir().join(format!("hivemind-settings-{}", std::process::id()));
        let path = dir.join("settings.json");
        let value = Settings { python: Some("python3".into()), script: None, root: Some("/tmp/store".into()), hidden_engines: Some(vec!["claude".into()]),
            theme: Some("emerald".into()), document_background: Some("white".into()), document_size: Some(1.1), default_mode: Some("live".into()), ..Default::default() };
        save(&path, &value).unwrap();
        assert_eq!(load(&path), value);
        std::fs::remove_dir_all(dir).ok();
    }
}
