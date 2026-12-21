//! Mzika's Rust core.
//!
//! Rust owns everything that touches the disk: picking folders, scanning them for
//! audio files, reading tags and cover art, and remembering your library.
//! The web front end only ever asks for a track by its id, so it can't read
//! any file you didn't add yourself.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use lofty::file::{AudioFile, TaggedFileExt};
use lofty::tag::Accessor;
use serde::{Deserialize, Serialize};
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State};
#[cfg(desktop)]
use tauri::{Emitter, LogicalSize, PhysicalPosition, PhysicalSize, WebviewWindow, WindowEvent};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

#[cfg(desktop)]
#[derive(Default)]
struct MiniState {
    active: bool,
    saved_size: Option<PhysicalSize<u32>>,
    saved_pos: Option<PhysicalPosition<i32>>,
    saved_max: bool,
    mini_pos: Option<PhysicalPosition<i32>>,
}

#[cfg(desktop)]
type MiniWin = Mutex<MiniState>;

const AUDIO_EXTS: &[&str] = &["mp3", "flac", "wav", "ogg", "oga", "opus", "m4a", "aac"];

/// What the front end sees for each song.
#[derive(Clone, Serialize)]
struct Track {
    id: usize,
    added: u64, // Unique first-seen millisecond; unlike the scan index this survives rescans.
    title: String,
    artist: String,
    album: String,
    duration: f64,
    ext: String,
}

/// Tags stay in memory; settings retain library paths and first-seen times.
#[derive(Default)]
struct Library {
    added: HashMap<PathBuf, u64>,
    last_added: u64,
    tracks: Vec<Track>,
    paths: Vec<PathBuf>, // paths[i] belongs to tracks[i]
    folders: Vec<PathBuf>,
    hidden: HashSet<PathBuf>, // songs removed from the list (the files stay on disk)
    files: Vec<PathBuf>,      // single songs added from Android's media index
    missing: HashSet<PathBuf>, // songs whose file is gone (found by a refresh)
}

#[derive(Default, Serialize, Deserialize)]
struct Settings {
    #[serde(default)]
    added: HashMap<PathBuf, u64>,
    folders: Vec<PathBuf>,
    #[serde(default)]
    hidden: Vec<PathBuf>,
    /// Songs Android's media index found in picked folders (re-added on start even if the
    /// folder itself can't be listed).
    #[serde(default)]
    files: Vec<PathBuf>,
}

type Lib = Mutex<Library>;

fn is_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| AUDIO_EXTS.contains(&e.to_ascii_lowercase().as_str()))
        .unwrap_or(false)
}

/// Read tags without decoding the audio: fast enough for thousands of files.
fn read_track(id: usize, path: &Path, added: u64) -> Track {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("Unknown").to_string();
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let mut track = Track { id, added, title: stem, artist: String::new(), album: String::new(), duration: 0.0, ext };
    if let Ok(file) = lofty::read_from_path(path) {
        track.duration = file.properties().duration().as_secs_f64();
        if let Some(tag) = file.primary_tag().or_else(|| file.first_tag()) {
            if let Some(t) = tag.title().filter(|t| !t.trim().is_empty()) {
                track.title = t.trim().to_string();
            }
            track.artist = tag.artist().map(|a| a.trim().to_string()).unwrap_or_default();
            track.album = tag.album().map(|a| a.trim().to_string()).unwrap_or_default();
        }
    }
    track
}

/// Add every audio file under `roots` (files or folders) that isn't already in the library.
fn add_paths(lib: &mut Library, roots: &[PathBuf]) -> Vec<Track> {
    let mut added = Vec::new();
    for root in roots {
        let mut found: Vec<PathBuf> = WalkDir::new(root)
            .follow_links(false)
            .into_iter()
            .filter_entry(|e| e.depth() == 0 || !e.file_name().to_string_lossy().starts_with('.')) // skip hidden folders
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_file() && is_audio(e.path()))
            .map(|e| e.into_path())
            .collect();
        found.sort();
        for path in found {
            if let Some(track) = push_track(lib, path) {
                added.push(track);
            }
        }
        if root.is_dir() && !lib.folders.contains(root) {
            lib.folders.push(root.clone());
        }
    }
    added
}

/// Add one file unless it is already there or was removed by the user.
fn push_track(lib: &mut Library, path: PathBuf) -> Option<Track> {
    if lib.hidden.contains(&path) || lib.paths.contains(&path) {
        return None;
    }
    let added = *lib.added.entry(path.clone()).or_insert_with(|| {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
        lib.last_added = (now.as_millis() as u64).max(lib.last_added + 1);
        lib.last_added
    });
    let track = read_track(lib.tracks.len(), &path, added);
    lib.paths.push(path);
    lib.tracks.push(track.clone());
    Some(track)
}

/// Single files (Android's media index, songs saved from a sync room): real audio files only
/// (on Android, only on the shared storage).
fn add_files(lib: &mut Library, files: &[PathBuf]) -> Vec<Track> {
    let allowed = |p: &Path| if cfg!(target_os = "android") { p.starts_with("/storage/") } else { p.is_absolute() };
    let mut files: Vec<PathBuf> = files
        .iter()
        .filter(|p| allowed(p) && !p.to_string_lossy().contains("..") && is_audio(p) && p.is_file())
        .cloned()
        .collect();
    files.sort();
    files.into_iter().filter_map(|p| {
        if !lib.files.contains(&p) {
            lib.files.push(p.clone());
        }
        push_track(lib, p)
    }).collect()
}

fn settings_path(app: &AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("settings.json"))
}

fn save_settings(app: &AppHandle, lib: &Library) {
    if let Some(path) = settings_path(app) {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        let mut hidden: Vec<PathBuf> = lib.hidden.iter().cloned().collect();
        hidden.sort();
        let settings = Settings { added: lib.added.clone(), folders: lib.folders.clone(), hidden, files: lib.files.clone() };
        if let Ok(json) = serde_json::to_string_pretty(&settings) {
            let _ = std::fs::write(path, json);
        }
    }
}

fn load_settings(app: &AppHandle) -> Settings {
    settings_path(app)
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

// ---------- commands the front end can call ----------

/// Open the system folder picker, then scan the chosen folder.
#[cfg(desktop)]
#[tauri::command]
async fn pick_folder(app: AppHandle, lib: State<'_, Lib>) -> Result<Vec<Track>, String> {
    let Some(choice) = app.dialog().file().set_title("Choose a music folder").blocking_pick_folder() else {
        return Ok(Vec::new()); // cancelled
    };
    let folder = choice.into_path().map_err(|e| e.to_string())?;
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let added = add_paths(&mut lib, &[folder]);
    save_settings(&app, &lib);
    Ok(added)
}

/// Android has no folder picker: the app scans the phone's usual music folders instead
/// (it needs the "music and audio" permission, requested when the app starts).
#[cfg(mobile)]
#[tauri::command]
async fn pick_folder(app: AppHandle, lib: State<'_, Lib>) -> Result<Vec<Track>, String> {
    scan_device(app, lib).await
}

/// Android: scan a folder the user chose in the system folder picker (path built by MainActivity.kt).
/// Only folders on the shared storage are accepted.
#[cfg(mobile)]
#[tauri::command]
async fn add_folder(path: String, files: Option<Vec<String>>, app: AppHandle, lib: State<'_, Lib>) -> Result<FolderResult, String> {
    let folder = PathBuf::from(&path);
    if !path.starts_with("/storage/") || path.contains("..") {
        return Err("Pick a folder on the phone or SD card".into());
    }
    let files: Vec<PathBuf> = files.unwrap_or_default().into_iter().map(PathBuf::from).collect();
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let mut added = add_paths(&mut lib, &[folder.clone()]);
    added.extend(add_files(&mut lib, &files));
    // how many songs of this folder are in the list now (new or already there)
    // (Android's shared storage ignores letter case, so compare without it)
    let prefix = format!("{}/", path.trim_end_matches('/').to_lowercase());
    let found = lib.paths.iter()
        .filter(|p| !lib.hidden.contains(*p) && p.to_string_lossy().to_lowercase().starts_with(&prefix))
        .count();
    save_settings(&app, &lib);
    Ok(FolderResult { added, found })
}

#[cfg(mobile)]
#[derive(Serialize)]
struct FolderResult {
    added: Vec<Track>,
    found: usize,
}

/// Scan the standard music folders of this device.
#[tauri::command]
async fn scan_device(app: AppHandle, lib: State<'_, Lib>) -> Result<Vec<Track>, String> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if cfg!(target_os = "android") {
        let root = PathBuf::from("/storage/emulated/0");
        for name in ["Music", "Download", "Podcasts", "Audiobooks", "Recordings"] {
            dirs.push(root.join(name));
        }
    } else if let Ok(music) = app.path().audio_dir() {
        dirs.push(music);
    }
    let dirs: Vec<PathBuf> = dirs.into_iter().filter(|d| d.is_dir()).collect();
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let added = add_paths(&mut lib, &dirs);
    save_settings(&app, &lib);
    Ok(added)
}

/// A safe file name from a song title: no path separators or characters Windows refuses.
fn clean_file_name(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| if c.is_control() || r#"/\:*?"<>|"#.contains(c) { ' ' } else { c })
        .collect();
    let cleaned = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c == ' ').chars().take(120).collect::<String>();
    if cleaned.is_empty() { "song".into() } else { cleaned }
}

/// "name.ext", or "name (2).ext" ... if that file already exists.
#[cfg(mobile)]
fn free_path(dir: &Path, name: &str, ext: &str) -> PathBuf {
    let mut path = dir.join(format!("{name}.{ext}"));
    let mut n = 2;
    while path.exists() {
        path = dir.join(format!("{name} ({n}).{ext}"));
        n += 1;
    }
    path
}

#[derive(Serialize)]
struct Saved {
    track: Option<Track>, // None if it was already in the library
    path: String,
}

/// Synced listening: save the song the DJ is playing (the bytes are already in the app).
/// The bytes come as the raw request body, the file name and type in headers.
/// Desktop asks where to save it; Android puts it in Music/Mzika. Then it joins the library.
#[tauri::command]
async fn save_song(request: tauri::ipc::Request<'_>, app: AppHandle, lib: State<'_, Lib>) -> Result<Option<Saved>, String> {
    // Desktop sends the bytes raw. Android's WebView can't, so Tauri turns them into a JSON
    // list of numbers there.
    let bytes: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        tauri::ipc::InvokeBody::Json(v) => serde_json::from_value(v.clone()).map_err(|_| "No song data".to_string())?,
    };
    if bytes.is_empty() {
        return Err("No song data".into());
    }
    let header = |k: &str| request.headers().get(k).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    let ext = header("x-ext").to_ascii_lowercase();
    if !AUDIO_EXTS.contains(&ext.as_str()) {
        return Err("Unknown audio format".into());
    }
    let name = clean_file_name(&percent_decode(&header("x-name")));

    #[cfg(desktop)]
    let path = {
        let mut dialog = app.dialog().file().set_title("Save song").set_file_name(format!("{name}.{ext}")).add_filter("Audio", &[ext.as_str()]);
        if let Ok(dir) = app.path().audio_dir() {
            dialog = dialog.set_directory(dir);
        }
        let Some(choice) = dialog.blocking_save_file() else {
            return Ok(None); // cancelled
        };
        let mut path = choice.into_path().map_err(|e| e.to_string())?;
        if !is_audio(&path) {
            path.set_extension(&ext);
        }
        path
    };
    #[cfg(mobile)]
    let path = {
        let dir = PathBuf::from("/storage/emulated/0/Music/Mzika");
        std::fs::create_dir_all(&dir).map_err(|e| format!("Can't create Music/Mzika: {e}"))?;
        free_path(&dir, &name, &ext)
    };

    std::fs::write(&path, &bytes).map_err(|e| format!("Couldn't save the song: {e}"))?;
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let track = add_files(&mut lib, &[path.clone()]).into_iter().next();
    save_settings(&app, &lib);
    Ok(Some(Saved { track, path: path.display().to_string() }))
}

/// Undo encodeURIComponent (header values have to be plain ASCII).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Re-scan the folders saved from last time.
#[tauri::command]
async fn restore_library(app: AppHandle, lib: State<'_, Lib>) -> Result<Vec<Track>, String> {
    let settings = load_settings(&app);
    let folders: Vec<PathBuf> = settings.folders.iter().filter(|f| f.is_dir()).cloned().collect();
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    lib.hidden.extend(settings.hidden);
    // Saving first-seen times must preserve temporarily disconnected folders and files.
    lib.folders = settings.folders;
    lib.files = settings.files.clone();
    lib.added = settings.added;
    lib.last_added = lib.added.values().copied().max().unwrap_or_default();
    let previous = lib.added.len();
    add_paths(&mut lib, &folders);
    add_files(&mut lib, &settings.files);
    if lib.added.len() != previous { save_settings(&app, &lib); }
    Ok(visible(&lib))
}

fn visible(lib: &Library) -> Vec<Track> {
    lib.tracks.iter().zip(&lib.paths).filter(|(_, p)| !lib.hidden.contains(*p) && !lib.missing.contains(*p)).map(|(t, _)| t.clone()).collect()
}

#[derive(Serialize)]
struct Refreshed {
    added: Vec<Track>,   // new songs (and songs whose file came back)
    removed: Vec<usize>, // ids of songs whose file is gone
}

/// The REFRESH button: look through the library's folders again for new songs,
/// and take out the songs whose file was deleted or moved.
#[tauri::command]
async fn refresh_library(app: AppHandle, lib: State<'_, Lib>) -> Result<Refreshed, String> {
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let mut added = Vec::new();
    let mut removed = Vec::new();
    for i in 0..lib.paths.len() {
        let path = lib.paths[i].clone();
        if lib.hidden.contains(&path) {
            continue;
        }
        let exists = path.is_file();
        if !exists && lib.missing.insert(path.clone()) {
            removed.push(i);
        } else if exists && lib.missing.remove(&path) {
            added.push(lib.tracks[i].clone());
        }
    }
    let folders = lib.folders.clone();
    added.extend(add_paths(&mut lib, &folders));
    let files = lib.files.clone();
    added.extend(add_files(&mut lib, &files));
    if !added.is_empty() { save_settings(&app, &lib); }
    Ok(Refreshed { added, removed })
}

/// Take one song out of the list (remembered across restarts). The file itself is not touched.
#[tauri::command]
fn remove_track(id: usize, app: AppHandle, lib: State<'_, Lib>) -> Result<(), String> {
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let path = lib.paths.get(id).cloned().ok_or("Unknown track")?;
    lib.hidden.insert(path);
    save_settings(&app, &lib);
    Ok(())
}

/// Undo remove_track.
#[tauri::command]
fn restore_track(id: usize, app: AppHandle, lib: State<'_, Lib>) -> Result<(), String> {
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    let path = lib.paths.get(id).cloned().ok_or("Unknown track")?;
    lib.hidden.remove(&path);
    save_settings(&app, &lib);
    Ok(())
}

#[tauri::command]
fn clear_library(app: AppHandle, lib: State<'_, Lib>) -> Result<(), String> {
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    *lib = Library::default();
    save_settings(&app, &lib);
    Ok(())
}

/// The raw bytes of one song, sent as binary (no JSON/base64 overhead).
#[tauri::command]
async fn track_bytes(id: usize, lib: State<'_, Lib>) -> Result<Response, String> {
    let path = {
        let lib = lib.lock().map_err(|e| e.to_string())?;
        lib.paths.get(id).cloned().ok_or("Unknown track")?
    };
    std::fs::read(&path)
        .map(Response::new)
        .map_err(|e| format!("Couldn't read {}: {e}", path.display()))
}

/// The embedded cover art of one song (empty if it has none).
#[tauri::command]
async fn track_cover(id: usize, lib: State<'_, Lib>) -> Result<Response, String> {
    let path = {
        let lib = lib.lock().map_err(|e| e.to_string())?;
        lib.paths.get(id).cloned().ok_or("Unknown track")?
    };
    let bytes = lofty::read_from_path(&path)
        .ok()
        .and_then(|file| {
            let tag = file.primary_tag().or_else(|| file.first_tag())?;
            tag.pictures().first().map(|p| p.data().to_vec())
        })
        .unwrap_or_default();
    Ok(Response::new(bytes))
}

/// Floating always-on-top mini-player toggle on desktop.
#[cfg(desktop)]
#[tauri::command]
fn set_mini_mode(on: bool, pinned: Option<bool>, window: WebviewWindow, mini: State<'_, MiniWin>) -> Result<bool, String> {
    let mut st = mini.lock().map_err(|e| e.to_string())?;
    if on {
        if !st.active {
            if window.is_fullscreen().unwrap_or(false) {
                let _ = window.set_fullscreen(false);
            }
            st.saved_max = window.is_maximized().unwrap_or(false);
            if st.saved_max {
                let _ = window.unmaximize();
            }
            st.saved_size = window.inner_size().ok();
            st.saved_pos = window.outer_position().ok();
        }
        let mini_w = 440.0_f64;
        let mini_h = 152.0_f64;
        let _ = window.set_min_size(Some(LogicalSize::new(340.0, 132.0)));
        let _ = window.set_decorations(false);
        let _ = window.set_size(LogicalSize::new(mini_w, mini_h));
        if let Some(pos) = st.mini_pos {
            let _ = window.set_position(pos);
        } else if let Ok(Some(mon)) = window.current_monitor() {
            let area = mon.work_area();
            let scale = mon.scale_factor();
            let w = (mini_w * scale).round() as i32;
            let h = (mini_h * scale).round() as i32;
            let pad = (18.0 * scale).round() as i32;
            let x = (area.position.x + area.size.width as i32 - w - pad).max(area.position.x);
            let y = (area.position.y + area.size.height as i32 - h - pad).max(area.position.y);
            let _ = window.set_position(PhysicalPosition::new(x, y));
        }
        let _ = window.set_always_on_top(pinned.unwrap_or(true));
        st.active = true;
        Ok(true)
    } else {
        if st.active {
            st.mini_pos = window.outer_position().ok();
        }
        let _ = window.set_always_on_top(false);
        let _ = window.set_decorations(false); // keep our custom pixel title bar
        let _ = window.set_min_size(Some(LogicalSize::new(860.0, 560.0)));
        if let Some(size) = st.saved_size.take() {
            let _ = window.set_size(size);
        } else {
            let _ = window.set_size(LogicalSize::new(1120.0, 720.0));
        }
        if let Some(pos) = st.saved_pos.take() {
            let _ = window.set_position(pos);
        }
        if st.saved_max {
            st.saved_max = false;
            let _ = window.maximize();
        }
        st.active = false;
        Ok(false)
    }
}

#[cfg(mobile)]
#[tauri::command]
fn set_mini_mode(on: bool, _pinned: Option<bool>) -> Result<bool, String> {
    Ok(on)
}

#[cfg(desktop)]
#[tauri::command]
fn set_always_on_top(on: bool, window: WebviewWindow) -> Result<(), String> {
    window.set_always_on_top(on).map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
fn set_always_on_top(_on: bool) -> Result<(), String> {
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
fn start_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
fn start_drag() -> Result<(), String> {
    Ok(())
}

/// Custom frameless title-bar controls.
#[cfg(desktop)]
#[tauri::command]
fn minimize_window(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
fn minimize_window() -> Result<(), String> {
    Ok(())
}

#[cfg(desktop)]
#[tauri::command]
fn toggle_maximize_window(window: WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().unwrap_or(false);
    if maximized { window.unmaximize() } else { window.maximize() }.map_err(|e| e.to_string())?;
    Ok(!maximized)
}

#[cfg(mobile)]
#[tauri::command]
fn toggle_maximize_window() -> Result<bool, String> {
    Ok(false)
}

#[cfg(desktop)]
#[tauri::command]
fn close_window(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|e| e.to_string())
}

#[cfg(mobile)]
#[tauri::command]
fn close_window() -> Result<(), String> {
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Lib::default());

    #[cfg(desktop)]
    let builder = builder
        .manage(MiniWin::default())
        .on_window_event(|window, event| {
            // Files or folders dropped on the window: Rust scans them and tells the front end.
            if let WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                let app = window.app_handle().clone();
                let paths = paths.clone();
                std::thread::spawn(move || {
                    let state = app.state::<Lib>();
                    let added = match state.lock() {
                        Ok(mut lib) => {
                            let added = add_paths(&mut lib, &paths);
                            save_settings(&app, &lib);
                            added
                        }
                        Err(_) => Vec::new(),
                    };
                    let _ = app.emit("library-added", added);
                });
            }
        });

    builder
        .invoke_handler(tauri::generate_handler![
            pick_folder,
            scan_device,
            #[cfg(mobile)]
            add_folder,
            restore_library,
            remove_track,
            restore_track,
            refresh_library,
            save_song,
            clear_library,
            track_bytes,
            track_cover,
            set_mini_mode,
            set_always_on_top,
            start_drag,
            minimize_window,
            toggle_maximize_window,
            close_window
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mzika");
}
