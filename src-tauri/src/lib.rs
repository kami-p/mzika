//! Mzika's Rust core.
//!
//! Rust owns everything that touches the disk: picking folders, scanning them for
//! audio files, reading tags and cover art, and remembering your library.
//! The web front end only ever asks for a track by its id, so it can't read
//! any file you didn't add yourself.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use lofty::file::{AudioFile, TaggedFileExt};
use lofty::tag::Accessor;
use serde::{Deserialize, Serialize};
use tauri::ipc::Response;
use tauri::{AppHandle, Manager, State};
#[cfg(desktop)]
use tauri::{Emitter, WindowEvent};
#[cfg(desktop)]
use tauri_plugin_dialog::DialogExt;
use walkdir::WalkDir;

const AUDIO_EXTS: &[&str] = &["mp3", "flac", "wav", "ogg", "oga", "opus", "m4a", "aac"];

/// What the front end sees for each song.
#[derive(Clone, Serialize)]
struct Track {
    id: usize,
    title: String,
    artist: String,
    album: String,
    duration: f64,
    ext: String,
}

/// The library lives in memory; only the folder list is saved to disk.
#[derive(Default)]
struct Library {
    tracks: Vec<Track>,
    paths: Vec<PathBuf>, // paths[i] belongs to tracks[i]
    folders: Vec<PathBuf>,
    hidden: HashSet<PathBuf>, // songs removed from the list (the files stay on disk)
    files: Vec<PathBuf>,      // single songs added from Android's media index
}

#[derive(Default, Serialize, Deserialize)]
struct Settings {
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
fn read_track(id: usize, path: &Path) -> Track {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("Unknown").to_string();
    let ext = path.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let mut track = Track { id, title: stem, artist: String::new(), album: String::new(), duration: 0.0, ext };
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
    let track = read_track(lib.tracks.len(), &path);
    lib.paths.push(path);
    lib.tracks.push(track.clone());
    Some(track)
}

/// Single files (from Android's media index): only real audio files on the shared storage.
fn add_files(lib: &mut Library, files: &[PathBuf]) -> Vec<Track> {
    let mut files: Vec<PathBuf> = files
        .iter()
        .filter(|p| p.starts_with("/storage/") && !p.to_string_lossy().contains("..") && is_audio(p) && p.is_file())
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
        let settings = Settings { folders: lib.folders.clone(), hidden, files: lib.files.clone() };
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

/// Re-scan the folders saved from last time.
#[tauri::command]
async fn restore_library(app: AppHandle, lib: State<'_, Lib>) -> Result<Vec<Track>, String> {
    let settings = load_settings(&app);
    let folders: Vec<PathBuf> = settings.folders.into_iter().filter(|f| f.is_dir()).collect();
    let mut lib = lib.lock().map_err(|e| e.to_string())?;
    lib.hidden.extend(settings.hidden);
    add_paths(&mut lib, &folders);
    add_files(&mut lib, &settings.files);
    Ok(visible(&lib))
}

fn visible(lib: &Library) -> Vec<Track> {
    lib.tracks.iter().zip(&lib.paths).filter(|(_, p)| !lib.hidden.contains(*p)).map(|(t, _)| t.clone()).collect()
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(Lib::default());

    #[cfg(desktop)]
    let builder = builder.on_window_event(|window, event| {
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
            clear_library,
            track_bytes,
            track_cover
        ])
        .run(tauri::generate_context!())
        .expect("error while running Mzika");
}
