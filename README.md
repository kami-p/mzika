# Pixeltape

**A retro pixel-art music player for your own music files, with visualizers that react to the beat.**

Built with **Tauri 2 (Rust)** and plain HTML / Canvas / JavaScript. The installer is a few MB, not 100+.

![The four visualizers: BARS, SCOPE, CITY, PULSE](docs/visualizers.png)

## Features

- **4 pixel visualizers**: `BARS` (segmented equalizer with falling peaks), `SCOPE` (oscilloscope on a CRT grid), `CITY` (a skyline that dances, a moon that breathes with the bass), `PULSE` (a beating pixel heart with sparks on every kick).
- **3 color themes**: Arcade, Gameboy, Sunset.
- **Your library**: add folders with the button or by dropping them on the window. Reads titles, artists, albums, durations and cover art from tags, and remembers your folders.
- **Player**: play / pause, next / previous, seek, volume, shuffle, repeat (all / one), search.
- **OS media keys** and the system media overlay.
- Formats: MP3, FLAC, WAV, OGG, Opus, M4A, AAC.

## Keyboard shortcuts

| Key | Action |
|---|---|
| `Space` | Play / pause |
| `N` / `P` | Next / previous |
| `←` / `→` | Seek −5 s / +5 s |
| `↑` / `↓` | Volume |
| `V` | Next visualizer |
| `T` | Next theme |
| `F` | Big visualizer mode |
| `S` / `R` | Shuffle / repeat |
| `/` | Search |

## How it works

```
┌──────────── Rust core (src-tauri/) ────────────┐      ┌──────── Web front end (src/) ────────┐
│ pick_folder / drag & drop → walkdir scan       │      │ playlist, controls, shortcuts        │
│ lofty: tags, duration, cover art               │ IPC  │ <audio> ← Blob URL of the song bytes │
│ track_bytes(id) → raw bytes (binary IPC)       │ ───► │ Web Audio AnalyserNode (FFT)         │
│ settings.json: your folders                    │      │ Canvas 320×180, scaled ×N, pixelated │
└────────────────────────────────────────────────┘      └──────────────────────────────────────┘
```

- **Rust owns the disk.** The front end can only ask for a song by its **id** in the library, never by path, so the web side can't read files you didn't add.
- **Visualizers** read 2048-point FFT data every frame. Frequency bins are grouped on a log scale (like our ears hear), and a "beat" is detected when the bass jumps above its recent average.
- **Pixel look**: everything is drawn on a tiny 320×180 canvas and scaled up with nearest-neighbour, plus scanlines.

## Run it

**Prerequisites** (once): [Rust](https://www.rust-lang.org/tools/install), [Node.js](https://nodejs.org), and the [Tauri system dependencies](https://v2.tauri.app/start/prerequisites/) for your OS. On Windows, that means the *Microsoft C++ Build Tools*; WebView2 is already part of Windows 10/11.

```bash
npm install
```

```bash
npm run dev
```

The first build compiles the Rust dependencies and takes a few minutes; later runs are fast.

**Build an installer** (`.msi` / `.exe` on Windows, `.dmg` on macOS, `.deb` / `.AppImage` on Linux):

```bash
npm run build
```

The installers end up in `src-tauri/target/release/bundle/`.

## Project structure

```
src/                    front end (no framework, no bundler)
  index.html
  style.css             pixel UI + themes
  js/visualizers.js     the 4 visualizers (Canvas 2D)
  js/player.js          audio engine (<audio> + Web Audio analyser)
  js/app.js             library, playlist, controls, shortcuts
  fonts/                Press Start 2P (SIL Open Font License)
src-tauri/
  src/lib.rs            Rust core: scanning, tags, covers, file access, settings
  tauri.conf.json       window, security policy (CSP), bundle settings
  icons/                app icons (generated from assets/icon.png with `npm run icons`)
assets/icon.png         the pixel cassette icon (source)
```

## Roadmap

- [ ] Playlists you can save
- [ ] Equalizer (bass / treble sliders)
- [ ] Mini player mode (small, always on top)
- [ ] More visualizers and a custom theme editor
- [ ] Lyrics (.lrc) synced with the song

## Credits

Font: [Press Start 2P](https://fonts.google.com/specimen/Press+Start+2P) by CodeMan38, SIL Open Font License (`src/fonts/OFL.txt`).

## Author

**Mohamed Reda Laaouj** · Computer Science & AI engineering student, ESIAI Oujda · [LinkedIn](https://www.linkedin.com/in/reda0108) · [GitHub](https://github.com/kami-p)
