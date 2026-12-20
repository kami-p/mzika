# Mzika · مزيكا

**A retro pixel-art music player (*mzika* is Darija for music) for your own music files, with visualizers that react to the beat.**

Built with **Tauri 2 (Rust)** and plain HTML / Canvas / JavaScript. The installer is a few MB, not 100+.

![The four visualizers: BARS, SCOPE, CITY, PULSE](docs/visualizers.png)

## Features

- **4 pixel visualizers**: `BARS` (segmented equalizer with falling peaks), `SCOPE` (oscilloscope on a CRT grid), `CITY` (a skyline that dances, a moon that breathes with the bass), `PULSE` (a beating pixel heart with sparks on every kick).
- **3 color themes**: Arcade, Gameboy, Sunset.
- **FX panel**:
  - **Speed** 0.5×–2× and **pitch** ±12 semitones, *independently* (slow a song down without making it deeper, or raise the key without speeding up).
  - **Vinyl mode**: pitch follows speed, like a record player.
  - **3-band EQ** (bass, mid, treble ±12 dB), **reverb**, **8D auto-pan**.
  - **Presets**: Nightcore, Slowed + Reverb, Chipmunk, Deep Voice, Bass Boost, 8D Audio, Lo-fi.
  - The visualizers react to the processed sound. Double-click a slider to reset it.
- **Your library**: add folders with the button or by dropping them on the window. Reads titles, artists, albums, durations and cover art from tags, and remembers your folders. **REFRESH** picks up new songs and drops deleted ones.
- **Player**: play / pause, next / previous, seek, volume, shuffle, repeat (all / one), search.
- **OS media keys** and the system media overlay.
- **Synced listening**: start a room, send the 6-letter code to friends, and you all hear the same song at the same moment, on phone or PC, from anywhere. Anyone can pause, skip or seek, or play a song from their own library to become the DJ. See [Synced listening](#synced-listening).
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
| `X` | Show / hide the FX panel |
| `F5` | Refresh the library (new songs in, deleted ones out) |
| `[` / `]` | Speed −0.05× / +0.05× |
| `-` / `=` | Pitch −1 / +1 semitone |
| `0` | Reset all effects |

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
- **Audio chain**: `<audio>` (speed, with the browser's built-in time-stretch) → pitch shifter → bass / mid / treble filters → 8D stereo panner → dry + reverb mix → analyser → speakers.
- **Pitch shifter** (`src/js/pitch-worklet.js`): an AudioWorklet on the audio thread. Two "tape heads" read a short ring buffer with a delay that keeps shrinking (higher pitch) or growing (lower pitch), cross-fading with sin² windows so the jumps aren't heard. Tested: a 440 Hz tone shifted +12 comes out at ~874 Hz (target 880).
- **Reverb** uses a ConvolverNode with a generated impulse (decaying stereo noise), so no audio files are bundled.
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

## Android

Mzika also runs on Android phones (same code, Tauri 2 mobile). On a phone:

- The app asks for **"Music and audio"** access when it opens, then finds the songs in the phone's **Music, Download, Podcasts, Audiobooks and Recordings** folders. Tap **SCAN** to look again after adding music.
- The layout switches to portrait: visualizer on top, player in the middle, library / FX tabs below.

**Build the APK** (needs the Android SDK + NDK, see [Tauri's Android prerequisites](https://v2.tauri.app/start/prerequisites/#android); Android Studio installs both):

```bash
npm run android:build
```

The APK is in `src-tauri/gen/android/app/build/outputs/apk/universal/release/`. It's unsigned: sign it (Android Studio → *Build → Generate Signed APK*, or `apksigner`) before installing it on a phone.

Run it on a plugged-in phone or emulator while developing:

```bash
npm run android:dev
```

On Android, the music controls also show in the notification bar, on the lock screen and on headphone buttons, and music keeps playing in the background.

## Synced listening

Open the **SYNC** tab:

- **START A ROOM** gives you a 6-letter code. Send it to friends; up to 9 people per room.
- They type the code and tap **JOIN**. Everyone hears the same song at the same moment (within a few hundredths of a second).
- Whoever's music is playing is the **DJ**. Anyone in the room can press **play / pause, next / previous** or **seek**: the DJ's app does it and everyone follows.
- **Pick a song in your own library** to become the DJ: your song is streamed to everyone else.
- **FX are shared too**: the DJ's speed, pitch, EQ, reverb, 8D and presets play for everyone, and anyone can change them for the room. Your own FX come back when you leave. Volume stays yours.
- **Save a song you like**: listeners get a **SAVE** button. On PC you choose where to save it, on Android it goes to `Music/Mzika`, and it joins your library. The DJ can turn this off with **ALLOW SAVING** (on by default).
- Otherwise songs are only streamed, not kept on the listeners' devices; a new song takes a few seconds to start for them (depends on the DJ's upload speed).
- The room stays open while anyone is in it. If the DJ leaves, the music pauses until someone plays a song.

It goes through a tiny relay server you host yourself, for free, on Cloudflare Workers: see [`sync-server/`](sync-server/README.md). Deploy it once, then paste its address in **SYNC → SERVER** (or set `DEFAULT_SERVER` in `src/js/sync.js` before building, so everyone with your build uses it).

## Project structure

```
src/                    front end (no framework, no bundler)
  index.html
  style.css             pixel UI + themes
  js/visualizers.js     the 4 visualizers (Canvas 2D)
  js/player.js          audio engine: playback, effects chain, analyser
  js/pitch-worklet.js   real-time pitch shifter (AudioWorklet)
  js/app.js             library, playlist, controls, shortcuts
  js/sync.js            synced listening (rooms, clock sync, song streaming)
  fonts/                Press Start 2P (SIL Open Font License)
src-tauri/
  src/lib.rs            Rust core: scanning, tags, covers, file access, settings
  gen/android/          Android project (MainActivity.kt: music permission, folder picker;
                        MediaControls.kt: notification / lock-screen controls)
  tauri.conf.json       window, security policy (CSP), bundle settings
  icons/                app icons (generated from assets/icon.png with `npm run icons`)
sync-server/            relay for synced listening (Cloudflare Worker + Durable Object)
assets/icon.png         the pixel cassette icon (source)
```



## Credits

Font: [Press Start 2P](https://fonts.google.com/specimen/Press+Start+2P) by CodeMan38, SIL Open Font License (`src/fonts/OFL.txt`).

## Author

**Mohamed Reda Laaouj** · Computer Science & AI engineering student, ESIAI Oujda · [LinkedIn](https://www.linkedin.com/in/reda0108) · [GitHub](https://github.com/kami-p)
