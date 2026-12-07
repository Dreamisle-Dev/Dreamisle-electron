# Dreamisle

Dreamisle is a local-first music player built with Electron. The core application focuses on offline local playback with no built-in online music services, while offering a process-isolated plugin system for optional third-party extensions (music sources, lyrics providers/transformers, playback controllers, declarative UI extensions, and EQ presets) with zero extra processes or UI clutter when no plugins are enabled.

- Platforms: Windows 10/11 (x64), macOS 12+ (Intel / Apple Silicon)
- UI languages: Simplified Chinese / English
- License: MIT

[中文](../README.md) | English

![App screenshot](../img/img1.png)
![music album](../img/img2.png)

## Features

- **Local library**: Recursively scans configured music folders; supports MP3, FLAC, WAV (`.wav`/`.wave`), OGG (`.ogg`/`.oga`), Opus, M4A/M4B, AAC, WebM Audio (`.weba`), and Matroska Audio (`.mka`); reads title, artist, album, bitrate, sample rate, bit depth, and embedded cover art via `music-metadata`, cached to disk thumbnails over `dream-thumb://`.
- **Playback**: List loop, single loop, and shuffle-bag randomization; persists volume, playback progress, and play mode.
- **Play queue**: Open from the player bar or by holding Left `Alt` for 0.5s. Right-click a song for Play next / Add to queue / Remove from queue; supports locating the current track, drag-to-reorder, real-time search filtering, an A-Z# index (Chinese sorted by pinyin), and clearing; queue and sort mode restore across restarts.
- **Playlists and folder view**: Hold Left `Ctrl` for 0.5s to manage custom playlists (create, rename, delete, drag/right-click to add local or plugin tracks) and browse a folder tree generated from your configured library roots.
- **Albums (Cover Flow)**: Press `A` or use the player bar / drawer entry for a 3D Cover Flow stage with keyboard/wheel/scrubber navigation, search filtering, flip-to-tracklist playback, and optional source tabs when music-source plugins are enabled.
- **Lyrics**: Prefers an adjacent same-name `.lrc` (auto-detecting UTF-8/UTF-16/GBK/Shift_JIS encodings), then embedded lyrics; bilingual splitting, same-timestamp merging, enhanced word-level timestamps, and `[offset:]` adjustment are powered by [universal-lyric-parser](https://github.com/Dreameisle-Dev/universal-lyric-parser), with a translation toggle, click-to-seek, and horizontal scrolling for long lines. Credit lines and title/artist headers are stripped automatically by [lyrics-without-credits](https://github.com/Dreameisle-Dev/lyrics-without-credits).
- **Desktop lyrics**: Always-on-top overlay; adjustable background/text opacity, color, and font; single-line or double-line display (second line prefers translation, falling back to the next lyric); optional click-through (disable to drag); toggle via `Ctrl+Alt+L` / `Cmd+Option+L` or Settings.
- **Taskbar lyrics (Windows 10/11)**: Powered by [electron-taskbar-widget](https://github.com/Dreameisle-Dev/electron-taskbar-widget), embedding cover art and two lyric lines into free taskbar space (adapting to Win10/Win11 heights and light/dark themes); configurable font, weight, and color; toggle via `Ctrl+Alt+T`, tray menu, or Settings.
- **Menu bar lyrics (macOS)**: Displays the current lyric line next to the status item (falling back to title/artist when untimed); toggle via `Cmd+Option+T`, tray menu, or Settings.
- **Playback statistics**: Hold Left `Shift` for 0.5s to view audio quality tiers (Hi-Res / SQ / HQ), full-play/loop counts, total plays, daily average, and a clickable song ranking (preserving metadata snapshots for plugin tracks as well).
- **10-band equalizer**: 31 Hz–16 kHz, ±12 dB using a cascaded 31 Hz lowshelf + 62 Hz–8 kHz peaking + 16 kHz highshelf topology, 12 built-in presets, and response-aware auto preamp; merges plugin-contributed EQ presets; fully bypassed when disabled.
- **Mini mode and fullscreen**: `F5` toggles a 300×340 fixed mini window (cover, metadata, 4-line lyrics, scrubber, controls); `F11` (`Ctrl+Cmd+F` on macOS) or the titlebar button toggles app fullscreen.
- **Plugin ecosystem**: Install plugins from a local folder or `.zip` / `.dplugin` archive under **Settings → 05 · Plugins & Extensions**. Each enabled plugin runs in its own Electron `utilityProcess` for crash isolation and zero renderer JS/DOM injection, with explicit host API permission declarations (HTTPS-by-default host allowlists, OS-encrypted `safeStorage` secrets, playback/queue/library/playlist APIs, per-plugin private file directory, and declarative UI slots). Note that `utilityProcess` is not an OS security sandbox—plugins execute trusted local Node.js code with the current user's privileges (similar to VS Code extensions), so only install plugins from trusted sources. See the full [`dreamisle-plugin-sdk` documentation](../packages/dreamisle-plugin-sdk/README.en.md).
- **System integration & performance mode**: Windows SMTC media keys and flyout; cover-driven ambient lighting; auto-hiding player bar; scroll wheel over cover for volume; performance mode disables blur and continuous animations; full Chinese / English UI.

## Requirements

| Platform | Requirement |
| --- | --- |
| Windows | Windows 10/11 x64 |
| macOS | macOS 12 or later (Intel / Apple Silicon) |
| Development | Node.js 22.12+ (for Electron 45), npm |

## Installation

This project does not currently publish official binary releases. Installers are available from GitHub Actions artifacts, or can be built from source.

- **Windows**: Run the NSIS installer. The installer is unsigned and may trigger SmartScreen; choose More info → Run anyway.
- **macOS**: Open the DMG and drag Dreamisle into Applications. Builds are ad-hoc signed and not notarized; on first launch you may need to allow it in System Settings → Privacy & Security.

## Usage

1. On first launch, add one or more music folders when prompted (skipped if an online music-source plugin is already enabled).
2. Use the player bar buttons to open the play queue or Cover Flow albums; right-click any song for queue, playlist, or plugin extension actions.
3. Hold Left `Ctrl` for playlists, folder view, and plugin drawer sections; hold Left `Alt` for the play queue; hold Left `Shift` for playback statistics.
4. Press `Ctrl+,` / `Cmd+,` to open Settings for appearance, library, desktop/taskbar/menu bar lyrics, equalizer, and plugins.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Space | Play / pause |
| Q / E | Previous / next track |
| R | Cycle play mode (list loop / single loop / shuffle) |
| A | Open / close albums (Cover Flow) |
| Hold Left Alt 0.5s | Show / hide the play queue |
| Hold Left Ctrl 0.5s | Show / hide playlists |
| Hold Left Shift 0.5s | Show / hide playback statistics |
| F5 | Toggle mini mode |
| F11 / Ctrl+Cmd+F | Toggle fullscreen |
| Ctrl+, / Cmd+, | Open settings |
| Ctrl+Alt+L / Cmd+Option+L | Show / hide desktop lyrics |
| Ctrl+Alt+T | Show / hide taskbar lyrics (Windows only) |
| Cmd+Option+T | Show / hide menu bar lyrics (macOS only) |
| H | Open / close help |
| Esc | Close context menu / detail modal / settings / help / stats / drawers / albums / online explore / fullscreen in order |
| Mouse wheel over the cover | Adjust volume |
| Click a lyric line | Seek to that position |

Note: on Windows, `Ctrl+Alt+T` responds only to the left Ctrl/Alt keys to avoid conflicts with AltGr. On macOS, the hold shortcuts map to ⌥ / ⌃ / ⇧.

## Known limitations

- Windows taskbar lyrics rely on Win32 / UIA positioning; heavily customized or third-party taskbars may not support embedding. A failed embed does not change the setting, and the feature can still be toggled from the tray menu or settings.
- macOS menu bar lyrics are a single line and truncate long lyrics; they do not show translations or per-word highlighting.
- Desktop lyrics show the original text on the first line; the second line prefers the translation (subject to the translation toggle) and falls back to the next lyric. Menu bar lyrics show the original text only.
- The equalizer affects only the app's playback path, not system audio.
- Plugins run in separate `utilityProcess` workers for crash isolation and cannot inject arbitrary JS/DOM into the renderer; however, plugin code runs in a full Node.js runtime with the current user's permissions. Only install plugins from trusted sources.
- There is no auto-update; replace the installer manually.

## Data and configuration

User data directory:

- Windows: `%APPDATA%\dreamisle\`
- macOS: `~/Library/Application Support/dreamisle/`

Key files and folders:

- `config.json`: Managed by a custom atomic JSON store (`src/main/json-store.js`) with automatic corruption backup and recovery; stores the library cache, playback progress, volume, play mode, play queue, playlists, stats, plugin enablement, and non-secret plugin configs.
- `cover-thumbs/`: Disk thumbnail cache served read-only over `dream-thumb://` with automatic mtime pruning.
- `plugins/`: Installed third-party plugins.
- `plugin-data/<pluginId>/`: Per-plugin isolated KV storage (`storage.json`), OS-encrypted secrets (`secrets.enc.json`), and jailed private files directory (`files/`).
- `lyrics-cache/`: Cached online lyrics matched for local tracks without local/embedded lyrics.

Lyrics lookup & transform order: adjacent same-name `.lrc` → embedded lyrics → (optional) enabled `lyrics-provider` plugin fallback → (optional) enabled `lyrics-transformer` plugin post-processing.

## Tech stack

- Electron 45 (ESM, `contextIsolation: true`, `sandbox: true`)
- Vanilla JavaScript / CSS
- Custom atomic JSON config store (`JsonStore` + corruption recovery)
- `music-metadata`: audio metadata and embedded cover art
- Web Audio API: shared audio graph (live FFT spectrum + 10-band lowshelf/peaking/highshelf BiquadFilter chain + response-aware auto preamp)
- Electron `utilityProcess` + `safeStorage` + custom protocols (`dream-media://` CORS/Range stream proxy, `dream-thumb://` cover thumbnails)
- `koffi` + Win32 API: taskbar lyric positioning, DPI, theme, and Windows integration

## Development

Requirements: Node.js 22.12+.

```bash
git submodule update --init --recursive  # Fetch submodules if cloned without --recursive
npm ci
npm start          # development (with startup timing logs)
npm run build:win  # build the Windows installer
npm run build:mac  # build the macOS DMG
npm run format     # format src/ with Prettier
```

Run plugin SDK unit tests:

```bash
npm --prefix packages/dreamisle-plugin-sdk test
```

- Build output goes to `dist/`.
- `build:mac` uses ad-hoc signing by default (`--config.mac.identity=-`) and is not notarized; distribution requires a Developer ID certificate and notarization.
- Windows installers are unsigned by default; distribution should use a code-signing certificate.
- GitHub Actions builds Windows and macOS artifacts on every push.

## Project structure

```text
Dreamisle-electron/
├── README.md                    # Chinese docs
├── README/README.en.md          # English docs
├── build/                       # electron-builder resources (NSIS customization, macOS entitlements)
├── img/                         # Documentation screenshots
├── packages/
│   ├── dreamisle-plugin-sdk/    # Official zero-dependency plugin SDK, validators, TS types, and developer guide
│   ├── electron-taskbar-widget/ # Standalone open-source Windows 10/11 Electron taskbar embed engine (Git Submodule)
│   ├── lyrics-without-credits/  # Standalone open-source lyrics credits/header filter (Git Submodule)
│   └── universal-lyric-parser/  # Standalone open-source bilingual & word-level LRC parser (Git Submodule)
└── src/
    ├── main/                    # Main process: windows, tray, library, playlists, queue persistence, IPC
    │   └── plugins/             # Plugin host: scanner/installer, utilityProcess isolation, permission gate, stream proxy, storage jail
    ├── preload/                 # Preload bridges (main window / desktop lyrics / taskbar lyrics)
    ├── lyrics/                  # Desktop lyrics overlay
    ├── taskbar/                 # Windows taskbar lyrics (Win32 positioning, layout, renderer, log)
    ├── menubar/                 # macOS menu bar lyrics (status item title)
    ├── shared/                  # Shared pure logic (lyrics parsing, i18n, equalizer, stats, album/folder grouping)
    ├── renderer/                # Main window renderer (HTML / JS / CSS, plugin bridge & declarative UI slots)
    └── assets/                  # App icon
```

## License

MIT
