//! Pop-out document windows (DOCOS-1G): extra windows that hold tabs the user moved out of the main window. Each is its own
//! webview over the same bundle (`index.html#window=doc-N`), so each has its own workspace. This file holds the label rules,
//! the registry of what each window has open, and the stash that carries a moved tab from one webview to another.
use crate::AppState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, Window};

/// Pop-out labels are `doc-` and a number; the main window is `main`.
pub const PREFIX: &str = "doc-";
pub const MAIN: &str = "main";

/// A moved tab's bytes are held at most this long, and at most this much at a time (the whole stash).
const STASH_TTL: Duration = Duration::from_secs(120);
const STASH_CAP: usize = 256 * 1024 * 1024;
/// How long a taken transfer waits for the target's `transfer_done` before it is forgotten.
const TAKEN_TTL: Duration = Duration::from_secs(300);

/// Whether `label` names a pop-out window (`doc-` and digits).
pub fn is_popout(label: &str) -> bool {
    label.strip_prefix(PREFIX).is_some_and(|n| !n.is_empty() && n.len() <= 9 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// Whether `label` names a window that shows the app's documents: the main window or a pop-out. The capture window is not one.
pub fn is_app_window(label: &str) -> bool {
    label == MAIN || is_popout(label)
}

/// A moved tab waiting to be taken by its target.
struct Waiting {
    from: String,
    to: String,
    bytes: Vec<u8>,
    at: Instant,
}

/// A moved tab the target has taken and not yet confirmed.
struct Taken {
    from: String,
    to: String,
    at: Instant,
}

/// Bytes on their way between two windows. The source puts them under a transfer id addressed to one window, the target
/// takes them once, and `done` closes the transfer so the source can finish or undo its side.
#[derive(Default)]
pub struct Stash {
    next: u64,
    waiting: HashMap<String, Waiting>,
    taken: HashMap<String, Taken>,
    held: usize,
}

impl Stash {
    fn sweep(&mut self, now: Instant) {
        let expired: Vec<String> = self.waiting.iter().filter(|(_, w)| now.duration_since(w.at) > STASH_TTL).map(|(id, _)| id.clone()).collect();
        for id in expired {
            if let Some(w) = self.waiting.remove(&id) {
                self.held -= w.bytes.len();
            }
        }
        self.taken.retain(|_, t| now.duration_since(t.at) <= TAKEN_TTL);
    }

    /// Keep `bytes` for the window `to`; returns the transfer id.
    pub fn put(&mut self, from: &str, to: &str, bytes: Vec<u8>, now: Instant) -> Result<String, String> {
        self.sweep(now);
        if from == to {
            return Err("A window cannot move a tab to itself".into());
        }
        if bytes.len() > STASH_CAP || self.held + bytes.len() > STASH_CAP {
            return Err(format!("The tab is too large to move ({} MB at most)", STASH_CAP / (1024 * 1024)));
        }
        self.next += 1;
        let id = format!("tx-{}", self.next);
        self.held += bytes.len();
        self.waiting.insert(id.clone(), Waiting { from: from.into(), to: to.into(), bytes, at: now });
        Ok(id)
    }

    /// The bytes of transfer `id`, once, for the window it is addressed to. Another window asking leaves them in place.
    pub fn take(&mut self, id: &str, label: &str, now: Instant) -> Result<Vec<u8>, String> {
        self.sweep(now);
        let Some(w) = self.waiting.get(id) else { return Err("That move is no longer available (it was taken, it expired or its window closed)".into()) };
        if w.to != label {
            return Err("That move is addressed to another window".into());
        }
        let w = self.waiting.remove(id).expect("checked above");
        self.held -= w.bytes.len();
        self.taken.insert(id.into(), Taken { from: w.from, to: w.to, at: now });
        Ok(w.bytes)
    }

    /// The source `label` takes transfer `id` back before its target has taken it; false when it has been taken (or is gone).
    pub fn withdraw(&mut self, id: &str, label: &str, now: Instant) -> bool {
        self.sweep(now);
        if !self.waiting.get(id).is_some_and(|w| w.from == label) {
            return false;
        }
        let w = self.waiting.remove(id).expect("checked above");
        self.held -= w.bytes.len();
        true
    }

    /// The transfers waiting for `label`, oldest first.
    pub fn pending_for(&mut self, label: &str, now: Instant) -> Vec<String> {
        self.sweep(now);
        let mut ids: Vec<(&String, u64)> = self.waiting.iter().filter(|(_, w)| w.to == label).map(|(id, _)| (id, id.trim_start_matches("tx-").parse().unwrap_or(0))).collect();
        ids.sort_by_key(|(_, n)| *n);
        ids.into_iter().map(|(id, _)| id.clone()).collect()
    }

    /// The target `label` finished transfer `id`; returns the source to tell.
    pub fn done(&mut self, id: &str, label: &str) -> Result<String, String> {
        match self.taken.get(id) {
            Some(t) if t.to == label => Ok(self.taken.remove(id).expect("checked above").from),
            Some(_) => Err("That move is addressed to another window".into()),
            None => Err("That move is no longer open".into()),
        }
    }

    /// The window `label` is gone: moves addressed to it are dropped. Returns `(transfer id, source)` for each, so the source
    /// can be told they did not arrive. Moves it was sending stay: their target may still take them.
    pub fn drop_window(&mut self, label: &str) -> Vec<(String, String)> {
        let mut lost = Vec::new();
        let waiting: Vec<String> = self.waiting.iter().filter(|(_, w)| w.to == label).map(|(id, _)| id.clone()).collect();
        for id in waiting {
            if let Some(w) = self.waiting.remove(&id) {
                self.held -= w.bytes.len();
                lost.push((id, w.from));
            }
        }
        let taken: Vec<String> = self.taken.iter().filter(|(_, t)| t.to == label).map(|(id, _)| id.clone()).collect();
        for id in taken {
            if let Some(t) = self.taken.remove(&id) {
                lost.push((id, t.from));
            }
        }
        lost
    }
}

#[derive(Default)]
struct Inner {
    /// The number of the last pop-out label handed out; labels are never reused in a run.
    last: u32,
    /// The document keys each window has open (`src/lib/windows.ts` `docKeysOfTab`).
    docs: HashMap<String, Vec<String>>,
    stash: Stash,
    /// The connection the main window made, for a window that opens after it (`window_boot`).
    linked: Option<Linked>,
}

/// What every window has open and the moves between them; part of `AppState`.
#[derive(Default)]
pub struct Popouts(Mutex<Inner>);

impl Popouts {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The next free pop-out label.
    pub fn next_label(&self) -> String {
        let mut inner = self.lock();
        inner.last += 1;
        format!("{PREFIX}{}", inner.last)
    }

    /// The main window connected: remember it for windows that open later, and tell the ones open now.
    pub fn connected(&self, app: &AppHandle, linked: Linked) {
        self.lock().linked = Some(linked.clone());
        let _ = app.emit("bridge-connected", linked);
    }

    fn set_docs(&self, label: &str, keys: Vec<String>) {
        let mut inner = self.lock();
        if keys.is_empty() {
            inner.docs.remove(label);
        } else {
            inner.docs.insert(label.into(), keys);
        }
    }
}

/// Where a window of `size` goes when its top-left is asked for at `at`: moved the least that keeps it inside `area`
/// (x, y, width, height), or at the area's top-left when it is larger than the area.
pub fn clamp_origin(at: (i32, i32), size: (u32, u32), area: (i32, i32, u32, u32)) -> (i32, i32) {
    let fit = |want: i32, start: i32, room: u32, extent: u32| {
        let last = start + room.saturating_sub(extent) as i32;
        want.clamp(start, last.max(start))
    };
    (fit(at.0, area.0, area.2, size.0), fit(at.1, area.1, area.3, size.1))
}

/// A point in physical screen pixels.
#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Serialize, Clone)]
pub struct WindowInfo {
    label: String,
    title: String,
    main: bool,
    focused: bool,
}

/// The connection the main window made to Living Memory, which a pop-out uses without connecting itself (`connect` also
/// tells the open windows with `bridge-connected`).
#[derive(Serialize, Clone)]
pub struct Linked {
    pub version: Value,
    pub root: String,
    /// The bridge generation the root is for; document requests send it back (R2-D1).
    pub generation: u64,
}

/// What a window needs to start without a connection of its own.
#[derive(Serialize)]
pub struct Boot {
    label: String,
    /// The connection the main window made; None until it has connected.
    linked: Option<Linked>,
    /// Moves already waiting for this window.
    pending: Vec<String>,
}

#[derive(Serialize, Clone)]
struct DocsEvent {
    label: String,
    keys: Vec<String>,
}

#[derive(Serialize, Clone)]
struct TransferEvent {
    id: String,
    from: String,
}

#[derive(Serialize, Clone)]
struct DoneEvent {
    id: String,
    ok: bool,
    error: Option<String>,
}

/// The work area (x, y, width, height) of the monitor holding `at`, else the primary monitor.
fn area_at(app: &AppHandle, at: (f64, f64)) -> Option<(i32, i32, u32, u32)> {
    let monitor = app.monitor_from_point(at.0, at.1).ok().flatten().or_else(|| app.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    Some((area.position.x, area.position.y, area.size.width, area.size.height))
}

/// Put `window` with its top-left at `want` (physical screen pixels), kept inside the monitor there.
fn place_window(app: &AppHandle, window: &tauri::WebviewWindow, want: (i32, i32)) {
    // A maximized window is restored when it is moved, so it is restored first: the clamp needs the size it will have there.
    if window.is_maximized().unwrap_or(false) {
        let _ = window.unmaximize();
    }
    if let Some(area) = area_at(app, (want.0 as f64, want.1 as f64))
        && let Ok(size) = window.outer_size()
    {
        let (x, y) = clamp_origin(want, (size.width, size.height), area);
        let _ = window.set_position(tauri::PhysicalPosition::new(x, y));
    }
}

/// Open a pop-out, hidden until its zoom is set (as `capture::show_capture` does). `at` is where its top-left should land,
/// in physical screen pixels; it is kept inside the monitor there. Without it the window cascades from the main window.
/// Returns its label.
#[tauri::command]
pub async fn window_open(app: AppHandle, state: State<'_, AppState>, at: Option<Point>) -> Result<String, String> {
    let label = state.popouts.next_label();
    let zoom = crate::settings::load(&state.settings_path).ui_zoom();
    let window = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(format!("index.html#window={label}").into()))
        .title("Hivemind")
        .inner_size(1000.0 * zoom, 720.0 * zoom)
        .min_inner_size(520.0 * zoom.min(1.0), 400.0 * zoom.min(1.0))
        .visible(false)
        .build()
        .map_err(|e| e.to_string())?;
    crate::appearance::apply_to(&window, zoom);
    let place = match at {
        Some(p) => Some((p.x as i32, p.y as i32)),
        None => app.get_webview_window(MAIN).and_then(|m| {
            let origin = m.outer_position().ok()?;
            // Each new window sits a little down and right of the last, within a few steps.
            let step = (state.popouts.lock().last as i32 % 6 + 1) * (36.0 * m.scale_factor().unwrap_or(1.0)) as i32;
            Some((origin.x + step, origin.y + step))
        }),
    };
    if let Some(want) = place {
        place_window(&app, &window, want);
    }
    let _ = window.show();
    let _ = window.set_focus();
    Ok(label)
}

/// Every window that shows documents, main first.
#[tauri::command]
pub fn windows_list(app: AppHandle) -> Vec<WindowInfo> {
    let mut all: Vec<WindowInfo> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| is_app_window(label))
        .map(|(label, w)| WindowInfo { main: label == MAIN, focused: w.is_focused().unwrap_or(false), title: w.title().unwrap_or_default(), label })
        .collect();
    all.sort_by_key(|w| (!w.main, w.label.trim_start_matches(PREFIX).parse::<u32>().unwrap_or(0)));
    all
}

/// Move the pop-out `label` so its top-left is at `at` (physical screen pixels), kept inside the monitor there. The main window
/// is never moved this way.
#[tauri::command]
pub fn window_move(app: AppHandle, label: String, at: Point) -> Result<(), String> {
    if !is_popout(&label) {
        return Err(format!("{label} is not a pop-out window"));
    }
    let window = app.get_webview_window(&label).ok_or_else(|| format!("The window {label} is closed"))?;
    place_window(&app, &window, (at.x as i32, at.y as i32));
    Ok(())
}

/// An app window as the hit test sees it, in physical screen pixels.
#[derive(Clone, Debug)]
pub struct Frame {
    pub label: String,
    /// The whole window, title bar and borders included: x, y, width, height.
    pub outer: (i32, i32, u32, u32),
    /// The top-left of the client area, which the page's own coordinates count from.
    pub client: (i32, i32),
    /// Visible and not minimized.
    pub shown: bool,
    /// The native handle (0 where there is none to compare).
    pub hwnd: isize,
}

/// The window under the cursor and where in it, in physical pixels from the top-left of its client area (negative over the
/// title bar).
#[derive(Serialize, Debug, PartialEq)]
pub struct Inside {
    pub label: String,
    pub x: f64,
    pub y: f64,
}

fn inside(f: &Frame, cursor: (f64, f64)) -> Inside {
    Inside { label: f.label.clone(), x: cursor.0 - f.client.0 as f64, y: cursor.1 - f.client.1 as f64 }
}

/// The first window of `frames` (front to back) whose outer rectangle holds `cursor`. Windows that are hidden or minimized, and
/// any that is not an app window (the capture window), never count.
pub fn hit_rect(cursor: (f64, f64), frames: &[Frame]) -> Option<Inside> {
    let holds = |f: &Frame| {
        let (x, y, w, h) = f.outer;
        cursor.0 >= x as f64 && cursor.0 < x as f64 + w as f64 && cursor.1 >= y as f64 && cursor.1 < y as f64 + h as f64
    };
    frames.iter().find(|f| f.shown && is_app_window(&f.label) && holds(f)).map(|f| inside(f, cursor))
}

/// Every app window, in the order they are likely stacked: the focused one, then pop-outs newest first, then the main window.
/// Tauri has no stacking order, so this is the guess the rectangle test uses.
fn app_frames(app: &AppHandle) -> Vec<Frame> {
    let mut all: Vec<(bool, Frame)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| is_app_window(label))
        .filter_map(|(label, w)| {
            let outer_at = w.outer_position().ok()?;
            let outer_size = w.outer_size().ok()?;
            let client = w.inner_position().ok()?;
            #[cfg(windows)]
            let hwnd = w.hwnd().map(|h| h.0 as isize).unwrap_or(0);
            #[cfg(not(windows))]
            let hwnd = 0;
            let shown = w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false);
            let frame = Frame { label, outer: (outer_at.x, outer_at.y, outer_size.width, outer_size.height), client: (client.x, client.y), shown, hwnd };
            Some((w.is_focused().unwrap_or(false), frame))
        })
        .collect();
    let number = |l: &str| l.trim_start_matches(PREFIX).parse::<u32>().unwrap_or(0);
    all.sort_by_key(|(focused, f)| (!*focused, f.label == MAIN, std::cmp::Reverse(number(&f.label))));
    all.into_iter().map(|(_, f)| f).collect()
}

/// The top-level window under a screen point, as Windows reports it (`WindowFromPoint`, then its root), or None when it finds
/// nothing.
#[cfg(windows)]
fn root_at(x: i32, y: i32) -> Option<isize> {
    use windows_sys::Win32::Foundation::POINT;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetAncestor, WindowFromPoint, GA_ROOT};
    // SAFETY: both calls only read window state and accept any point and any handle.
    unsafe {
        let hit = WindowFromPoint(POINT { x, y });
        if hit.is_null() {
            return None;
        }
        let root = GetAncestor(hit, GA_ROOT);
        (!root.is_null()).then_some(root as isize)
    }
}

/// Where the pointer is at the end of a tab drag: the cursor on the screen, and the app window under it with the position in
/// it. `window` is None over no app window (another program's window over ours counts as none).
#[derive(Serialize)]
pub struct Hit {
    pub screen: Point,
    pub window: Option<Inside>,
}

/// The OS cursor and the app window under it. A pointer captured by a webview reports nothing reliable outside its own window, so
/// the end of a drag asks here. On Windows the system says which window is on top; elsewhere (and when it finds nothing) the
/// window rectangles decide.
#[tauri::command]
pub fn window_hit(app: AppHandle) -> Result<Hit, String> {
    let cursor = app.cursor_position().map_err(|e| e.to_string())?;
    let at = (cursor.x, cursor.y);
    let frames = app_frames(&app);
    #[cfg(windows)]
    let window = match root_at(at.0 as i32, at.1 as i32) {
        Some(root) => frames.iter().find(|f| f.shown && f.hwnd == root).map(|f| inside(f, at)),
        None => hit_rect(at, &frames),
    };
    #[cfg(not(windows))]
    let window = hit_rect(at, &frames);
    Ok(Hit { screen: Point { x: at.0, y: at.1 }, window })
}

/// Bring a window forward.
#[tauri::command]
pub fn window_focus(app: AppHandle, label: String) -> Result<(), String> {
    if !is_app_window(&label) {
        return Err(format!("{label} is not a document window"));
    }
    let window = app.get_webview_window(&label).ok_or_else(|| format!("The window {label} is closed"))?;
    let _ = window.show();
    let _ = window.unminimize();
    window.set_focus().map_err(|e| e.to_string())
}

/// What a new window needs to start: its label, the main window's connection (None before it has one) and moves waiting for it.
#[tauri::command]
pub fn window_boot(window: Window, state: State<'_, AppState>) -> Boot {
    let label = window.label().to_string();
    let mut inner = state.popouts.lock();
    let pending = inner.stash.pending_for(&label, Instant::now());
    Boot { linked: inner.linked.clone(), label, pending }
}

/// The calling window's open documents changed; every window hears it (`window-docs`).
#[tauri::command]
pub fn window_docs_set(app: AppHandle, window: Window, state: State<'_, AppState>, keys: Vec<String>) {
    let label = window.label().to_string();
    if !is_app_window(&label) {
        return;
    }
    state.popouts.set_docs(&label, keys.clone());
    let _ = app.emit("window-docs", DocsEvent { label, keys });
}

/// The document keys every window has open, by window label.
#[tauri::command]
pub fn window_docs_all(state: State<'_, AppState>) -> HashMap<String, Vec<String>> {
    state.popouts.lock().docs.clone()
}

/// Keep the bytes of a moved tab for the window named in the `to` header; the target is told with `tab-transfer`. Returns
/// the transfer id. The body is raw bytes, as `pdf_save`'s is.
#[tauri::command]
pub fn transfer_put(app: AppHandle, window: Window, state: State<'_, AppState>, req: Request<'_>) -> Result<String, String> {
    let to = req.headers().get("to").and_then(|v| v.to_str().ok()).ok_or("Missing header to")?.to_string();
    if !is_app_window(&to) || app.get_webview_window(&to).is_none() {
        return Err(format!("The window {to} is closed"));
    }
    let InvokeBody::Raw(bytes) = req.body() else { return Err("Expected raw bytes".into()) };
    let from = window.label().to_string();
    let id = state.popouts.lock().stash.put(&from, &to, bytes.clone(), Instant::now())?;
    let _ = app.emit_to(to.as_str(), "tab-transfer", TransferEvent { id: id.clone(), from });
    Ok(id)
}

/// The bytes of transfer `id`, once, for the window it is addressed to.
#[tauri::command]
pub fn transfer_take(window: Window, state: State<'_, AppState>, id: String) -> Result<Response, String> {
    let bytes = state.popouts.lock().stash.take(&id, window.label(), Instant::now())?;
    Ok(Response::new(bytes))
}

/// The source gives up on transfer `id`: true when its target had not taken it (it never will), false when it had, so the
/// target's `transfer_done` still decides.
#[tauri::command]
pub fn transfer_cancel(window: Window, state: State<'_, AppState>, id: String) -> bool {
    state.popouts.lock().stash.withdraw(&id, window.label(), Instant::now())
}

/// The target finished transfer `id` (`ok`) or could not use it; the source hears it as `transfer-done`.
#[tauri::command]
pub fn transfer_done(app: AppHandle, window: Window, state: State<'_, AppState>, id: String, ok: bool, error: Option<String>) -> Result<(), String> {
    let from = state.popouts.lock().stash.done(&id, window.label())?;
    let _ = app.emit_to(from.as_str(), "transfer-done", DoneEvent { id, ok, error });
    Ok(())
}

/// A window was destroyed: what it had open is forgotten, moves addressed to it fail, and the other windows hear its
/// documents are gone.
pub fn on_destroyed(app: &AppHandle, label: &str) {
    let Some(state) = app.try_state::<AppState>() else { return };
    let lost = {
        let mut inner = state.popouts.lock();
        inner.docs.remove(label);
        inner.stash.drop_window(label)
    };
    let _ = app.emit("window-docs", DocsEvent { label: label.into(), keys: Vec::new() });
    for (id, from) in lost {
        let _ = app.emit_to(from.as_str(), "transfer-done", DoneEvent { id, ok: false, error: Some("The other window was closed".into()) });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(secs: u64) -> Instant {
        // A fixed base so the tests do not depend on the clock.
        static BASE: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
        *BASE.get_or_init(Instant::now) + Duration::from_secs(secs)
    }

    #[test]
    fn labels_are_told_apart() {
        assert!(is_popout("doc-1") && is_popout("doc-42"));
        for no in ["doc-", "doc", "doc-x", "doc-1a", "doc--1", "main", "capture", "xdoc-1", "doc-1234567890"] {
            assert!(!is_popout(no), "{no}");
        }
        assert!(is_app_window("main") && is_app_window("doc-3"));
        assert!(!is_app_window("capture") && !is_app_window("doc-"));
    }

    #[test]
    fn labels_are_allocated_in_turn_and_never_reused() {
        let popouts = Popouts::default();
        let labels: Vec<String> = (0..3).map(|_| popouts.next_label()).collect();
        assert_eq!(labels, ["doc-1", "doc-2", "doc-3"]);
        assert!(labels.iter().all(|l| is_popout(l)));
    }

    #[test]
    fn documents_are_kept_per_window_and_cleared_when_empty() {
        let popouts = Popouts::default();
        popouts.set_docs("doc-1", vec!["file:a:x.md".into()]);
        popouts.set_docs("main", vec!["note:d:1".into()]);
        assert_eq!(popouts.lock().docs.len(), 2);
        popouts.set_docs("doc-1", Vec::new());
        assert!(!popouts.lock().docs.contains_key("doc-1"));
    }

    #[test]
    fn a_move_is_taken_once_by_its_target() {
        let mut s = Stash::default();
        let id = s.put("main", "doc-1", vec![1, 2, 3], at(0)).unwrap();
        assert_eq!(s.pending_for("doc-1", at(1)), vec![id.clone()]);
        assert!(s.pending_for("main", at(1)).is_empty());
        assert_eq!(s.take(&id, "doc-1", at(2)).unwrap(), vec![1, 2, 3]);
        assert!(s.take(&id, "doc-1", at(2)).is_err(), "taken once");
        assert!(s.pending_for("doc-1", at(2)).is_empty());
    }

    #[test]
    fn another_window_cannot_take_a_move() {
        let mut s = Stash::default();
        let id = s.put("main", "doc-1", vec![9], at(0)).unwrap();
        assert!(s.take(&id, "doc-2", at(1)).unwrap_err().contains("another window"));
        assert_eq!(s.take(&id, "doc-1", at(1)).unwrap(), vec![9], "the refusal left it in place");
        assert!(s.put("main", "main", vec![], at(1)).is_err(), "not to itself");
    }

    #[test]
    fn a_move_expires() {
        let mut s = Stash::default();
        let id = s.put("main", "doc-1", vec![1; 10], at(0)).unwrap();
        assert!(s.take(&id, "doc-1", at(121)).is_err());
        assert_eq!(s.held, 0, "the bytes are released");
        let id = s.put("main", "doc-1", vec![1], at(200)).unwrap();
        assert!(s.take(&id, "doc-1", at(319)).is_ok(), "within two minutes");
    }

    #[test]
    fn the_stash_has_a_size_cap() {
        let mut s = Stash::default();
        assert!(s.put("main", "doc-1", vec![0; STASH_CAP + 1], at(0)).is_err());
        let id = s.put("main", "doc-1", vec![0; STASH_CAP], at(0)).unwrap();
        assert!(s.put("main", "doc-1", vec![0], at(0)).is_err(), "the whole stash is capped");
        s.take(&id, "doc-1", at(1)).unwrap();
        assert!(s.put("main", "doc-1", vec![0], at(1)).is_ok(), "room again once taken");
    }

    #[test]
    fn a_source_can_take_back_a_move_nobody_took() {
        let mut s = Stash::default();
        let id = s.put("main", "doc-1", vec![1; 8], at(0)).unwrap();
        assert!(!s.withdraw(&id, "doc-1", at(1)), "only the source");
        assert!(s.withdraw(&id, "main", at(1)));
        assert_eq!(s.held, 0);
        assert!(s.take(&id, "doc-1", at(2)).is_err(), "the target finds nothing");
        let taken = s.put("main", "doc-1", vec![1], at(2)).unwrap();
        s.take(&taken, "doc-1", at(3)).unwrap();
        assert!(!s.withdraw(&taken, "main", at(3)), "too late: the target has it");
    }

    #[test]
    fn done_tells_the_source_once() {
        let mut s = Stash::default();
        let id = s.put("main", "doc-1", vec![1], at(0)).unwrap();
        assert!(s.done(&id, "doc-1").is_err(), "not taken yet");
        s.take(&id, "doc-1", at(1)).unwrap();
        assert!(s.done(&id, "doc-2").is_err(), "only the target closes it");
        assert_eq!(s.done(&id, "doc-1").unwrap(), "main");
        assert!(s.done(&id, "doc-1").is_err());
    }

    #[test]
    fn a_closed_target_fails_its_moves() {
        let mut s = Stash::default();
        let waiting = s.put("main", "doc-1", vec![1, 2], at(0)).unwrap();
        let taken = s.put("main", "doc-1", vec![3], at(0)).unwrap();
        s.take(&taken, "doc-1", at(1)).unwrap();
        let other = s.put("doc-1", "main", vec![4], at(1)).unwrap();
        let mut lost = s.drop_window("doc-1");
        lost.sort();
        assert_eq!(lost, vec![(waiting, "main".to_string()), (taken, "main".to_string())]);
        assert_eq!(s.held, 1, "a move it was sending stays");
        assert!(s.take(&other, "main", at(2)).is_ok());
    }

    #[test]
    fn a_restored_window_is_clamped_by_its_own_size_not_the_maximized_one() {
        let area = (0, 0, 1920, 1040);
        // Maximized it fills the work area, so any request lands at the corner; restored (1000x720) it lands where asked.
        assert_eq!(clamp_origin((600, 300), (1920, 1040), area), (0, 0));
        assert_eq!(clamp_origin((600, 300), (1000, 720), area), (600, 300));
    }

    #[test]
    fn a_window_stays_inside_its_monitor() {
        let area = (0, 0, 1920, 1080);
        assert_eq!(clamp_origin((100, 50), (800, 600), area), (100, 50));
        assert_eq!(clamp_origin((1800, 900), (800, 600), area), (1120, 480));
        assert_eq!(clamp_origin((-300, -40), (800, 600), area), (0, 0));
        // A second monitor to the left: its own corner, not the first one's.
        assert_eq!(clamp_origin((-2000, 10), (800, 600), (-1920, 0, 1920, 1080)), (-1920, 10));
        // Larger than the area: its top-left.
        assert_eq!(clamp_origin((50, 50), (3000, 2000), area), (0, 0));
    }

    fn frame(label: &str, outer: (i32, i32, u32, u32), client: (i32, i32)) -> Frame {
        Frame { label: label.into(), outer, client, shown: true, hwnd: 0 }
    }

    #[test]
    fn the_first_window_in_front_holds_the_cursor() {
        // Two windows overlap at (150, 150); the one listed first is in front.
        let front = frame("doc-1", (100, 100, 200, 200), (108, 131));
        let back = frame("main", (0, 0, 400, 400), (8, 31));
        assert_eq!(hit_rect((150.0, 150.0), &[front.clone(), back.clone()]).unwrap().label, "doc-1");
        assert_eq!(hit_rect((150.0, 150.0), &[back.clone(), front.clone()]).unwrap().label, "main");
        // Only the back window holds this point; none holds that one.
        assert_eq!(hit_rect((10.0, 10.0), &[front.clone(), back.clone()]).unwrap().label, "main");
        assert!(hit_rect((500.0, 500.0), &[front, back]).is_none());
    }

    #[test]
    fn a_hit_is_in_client_pixels_of_the_window() {
        let frames = [frame("doc-2", (100, 100, 200, 200), (108, 131))];
        assert_eq!(hit_rect((150.5, 200.0), &frames), Some(Inside { label: "doc-2".into(), x: 42.5, y: 69.0 }));
        // Over the title bar the position is negative.
        assert_eq!(hit_rect((150.0, 110.0), &frames).unwrap().y, -21.0);
    }

    #[test]
    fn the_rectangle_edges_count_on_the_left_and_top_only() {
        let frames = [frame("main", (0, 0, 100, 50), (0, 0))];
        assert!(hit_rect((0.0, 0.0), &frames).is_some());
        assert!(hit_rect((99.9, 49.9), &frames).is_some());
        assert!(hit_rect((100.0, 10.0), &frames).is_none());
        assert!(hit_rect((10.0, 50.0), &frames).is_none());
    }

    #[test]
    fn hidden_and_minimized_windows_are_not_hit() {
        let mut gone = frame("doc-1", (0, 0, 400, 400), (0, 0));
        gone.shown = false;
        let behind = frame("main", (0, 0, 400, 400), (0, 0));
        assert_eq!(hit_rect((50.0, 50.0), &[gone, behind]).unwrap().label, "main", "the window in front is hidden, so the one behind answers");
    }

    #[test]
    fn the_capture_window_is_never_hit() {
        let frames = [frame("capture", (0, 0, 400, 400), (0, 0)), frame("doc-", (0, 0, 400, 400), (0, 0))];
        assert!(hit_rect((50.0, 50.0), &frames).is_none());
    }
}
