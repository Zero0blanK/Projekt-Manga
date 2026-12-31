<div align="center">

![ProjektManga logo](./apps/web/public/assets/ProjektManga.banner.png 'ProjektManga')

# Projekt Manga

Read manga, webtoons and comics and watch anime from the sources you choose, on your desktop or in
your browser. Your library stays on your machine.

![Tauri](https://img.shields.io/badge/Desktop-Tauri%202-FFC131?style=flat-square&logo=tauri&logoColor=black) ![Rust](https://img.shields.io/badge/Backend-Rust-DEA584?style=flat-square&logo=rust&logoColor=black) ![Next.js](https://img.shields.io/badge/Frontend-Next.js%2016-black?style=flat-square&logo=next.js&logoColor=white) ![React](https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white) ![SQLite](https://img.shields.io/badge/Database-SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white)

[Website](https://projektmanga.pages.dev) · [Docs](https://projektmanga.pages.dev/docs) · [Contributing](CONTRIBUTING.md) · [Report a bug](https://github.com/Zero0blanK/Projekt-Manga/issues) · [Request a feature](https://github.com/Zero0blanK/Projekt-Manga/issues)

[![License: MIT](https://img.shields.io/badge/license-MIT-0877d2?labelColor=27303D)](LICENSE)

</div>

![Projekt Manga in action](./.github/assets/screenshots/demo.gif)

<table>
  <tr>
    <td width="50%"><img src="./.github/assets/screenshots/library.png" alt="The library" /></td>
    <td width="50%"><img src="./.github/assets/screenshots/title.png" alt="A manga title page" /></td>
  </tr>
  <tr>
    <td align="center">Library</td>
    <td align="center">Title page</td>
  </tr>
  <tr>
    <td width="50%"><img src="./.github/assets/screenshots/reader.png" alt="The reader" /></td>
    <td width="50%"><img src="./.github/assets/screenshots/statistics.png" alt="Reading goal studio and statistics" /></td>
  </tr>
  <tr>
    <td align="center">Reader</td>
    <td align="center">Reading goal &amp; statistics</td>
  </tr>
  <tr>
    <td width="50%"><img src="./.github/assets/screenshots/anime-title.png" alt="An anime title page" /></td>
    <td width="50%"><img src="./.github/assets/screenshots/watch.png" alt="The episode player" /></td>
  </tr>
  <tr>
    <td align="center">Anime title page</td>
    <td align="center">Episode player</td>
  </tr>
  <tr>
    <td width="50%"><img src="./.github/assets/screenshots/discover.png" alt="Discover, browsing installed sources" /></td>
    <td width="50%"><img src="./.github/assets/screenshots/settings-engines.png" alt="Settings, extension engines" /></td>
  </tr>
  <tr>
    <td align="center">Discover</td>
    <td align="center">Extension engine</td>
  </tr>
</table>

## Appearance

Three interface styles (**Classic**, **Frost**, **Ink**), 16 themes, custom accent colours, and
your choice of **top bar** or **sidebar** navigation (Settings › Appearance).

![Every style and theme, one after another](./.github/assets/screenshots/appearances.gif)

## What makes it different

- **Manga, webtoons, comics & anime in one app** — One unified library, history, download queue, tracker sync, and annual recap instead of splitting manga and anime across separate apps.
- **Native Tauri 2 + Rust (not Electron)** — Embedded Rust API (`pm-server`) and local SQLite (~80–120 MB idle, ~150–300 MB running) with no bundled Chromium or Node bloat. Unified [ProMa-Engines](https://github.com/Zero0blanK/ProMa-Engines) runs at **~2–10 MB idle** and uses a **~60–128 MB** micro-JVM worker only while browsing sources before auto-sleeping back to **0 MB** after 60 s.
- **100% on-device Japanese page translation** — Built-in comic bubble detection, `manga-ocr`, and 4 local neural models (`FuguMT`, `PLaMo 3`, `Hunyuan-MT 3 1.8B / 7B`) auto-matched to your GPU/RAM, plus optional text-only DeepL or LibreTranslate.
- **Zero built-in sources, strict sandboxing** — Nothing ships pre-installed. Native sources run in isolated processes restricted to declared domains; Mihon/Tachiyomi & Aniyomi APKs run through ProMa-Engines or your own Suwayomi-Server.
- **Reading Goal Studio & Year in Review** — Daily-to-yearly chapter goals (up to 50,000) with live pace telemetry, plus an on-device manga-panel annual & monthly story ("Play your story") you can save as an image.
- **3 UI styles × 16 themes + switchable layout** — **Classic**, **Frost** (frosted glass), and **Ink** (comic-panel borders & screentone), custom accent colours, and top bar or docked sidebar navigation.

## Core features

- **Live side-panel reader** — Single page, two-page spreads, or long strip; press `S` to adjust spreads, border cropping, GPU low-res upscaling, guided panel view, colour/tint filters, tap zones, and custom shortcuts beside the page.
- **Built-in anime player** — Multi-server stream fallback, subtitle track & timing nudge, intro skip, resume, next-episode countdowns, and Torznab/RSS + TorrServer torrent streaming.
- **Smart library & discovery** — Custom shelves/categories, global cross-source search with customizable source ranking, source migration without losing progress/history, extension health badges (`Obsolete`/`Orphaned`), and an upcoming release calendar.
- **8-tracker sync & alerts** — Two-way sync with AniList, MyAnimeList, Kitsu, MangaUpdates, Shikimori, Bangumi, Komga & Kavita; new-chapter alerts via desktop notifications, ntfy, Discord, Telegram, or webhooks.
- **Offline-first & private** — Download chapters and episodes, open local CBZ/ZIP/EPUB files and comic folders, import/export Tachiyomi/Mihon/Suwayomi backups, and lock the desktop app with a PIN — no account required.

## Running it from source

Requires **Node.js 25 or newer** (the source sandbox depends on it).

```bash
git clone https://github.com/Zero0blanK/Projekt-Manga.git
cd Projekt-Manga
npm install
cp apps/server/.env.example apps/server/.env    # the defaults work as-is
npm run db:migrate --workspace=@projekt-manga/server

npm run dev:server   # API on :4000
npm run dev:web      # web app on :3000, in a second terminal
```

`npm run dev:desktop` builds the desktop frontend and sandbox, then starts the Tauri shell with its embedded Rust API. Install stable Rust and the Tauri build prerequisites for your operating system before running it. Use `npm run dev:all` to also start the hosted API and Next.js development server.

Then open the app, go to **Discover → Extensions** and add a source repository.

## Project layout

An npm-workspaces monorepo:

```text
apps/web              Next.js 16 + React 19 (also the desktop app's UI)
apps/server           Express + Prisma + SQLite API
apps/desktop          Tauri shell, desktop profile upgrade, and installer
crates/pm-server      Embedded Rust API and SQLite persistence
crates/pm-sandbox     Native source sandbox
apps/extensions       Sandbox that runs installed sources
packages/types        Shared TypeScript types
packages/schemas      Zod validation schemas
packages/api-client   The only place the web app calls the API from
```

## Checks

```bash
npm run lint
npm run typecheck
npm test                       # unit tests, every workspace
npm run smoke -- browser       # end-to-end browser smoke against a fixture API
```

CI runs these on every pull request to `main`, plus integration and migration tests, builds and a
Windows job that builds the installer and checks it.

## Building the installer

```bash
npm run package:desktop
```

Tauri writes Windows or Linux bundles under `target/release/bundle/`. To check a Windows release build from the build tree with a disposable profile, run:

```bash
npm run build:desktop
npm run smoke:desktop
```

The smoke checks the bundled frontend, library edits, restore, cancellation, and import from a disposable Electron cache. Set `PROJEKT_MANGA_SMOKE_EXE` to a Windows executable from an extracted or isolated installation to check its installed resources.

Before upgrading from Electron, close the previous app. The first Tauri launch takes a SQLite snapshot and imports the old anonymous library and cached data for matching local accounts. It retains the original profile. If the previous app has App Lock enabled, unlock it and turn off App Lock in the previous version, then re-enable it in Tauri after the upgrade.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, conventions and how to write a source.

## Credits

Projekt Manga stands on other people's work. Thank you to everyone below. Each project keeps its
own licence, and the engines and the translation models are not bundled: they are downloaded only
when you ask.

**Manga engine** (Settings › Extensions › Manga engine)

- [Suwayomi-Server](https://github.com/Suwayomi/Suwayomi-Server) by the Suwayomi contributors
  (MPL-2.0) runs the extensions. You can install extensions from any repository that supports it.
- [Eclipse Temurin](https://adoptium.net/) by the Eclipse Adoptium community (GPL-2.0 with the
  Classpath Exception) is the Java runtime the engine runs on.
- [FlareSolverr](https://github.com/FlareSolverr/FlareSolverr) by the FlareSolverr contributors
  (MIT) passes Cloudflare checks for the engine's sources, when you turn on its Cloudflare bypass.

**Anime & unified APK engine** (Settings › Extensions › Anime engine)

- [ProMa-Engines](https://github.com/Zero0blanK/ProMa-Engines) (MPL-2.0) runs Aniyomi anime and
  Mihon/Tachiyomi manga APK extensions via a native Rust host and an ephemeral micro-JVM DEX worker
  on Eclipse Temurin (crediting Suwayomi-Server, Aniyomi, Mihon/Tachiyomi, and dex2jar).

**Player**

- [hls.js](https://github.com/video-dev/hls.js) by the video-dev contributors (Apache-2.0) plays
  HLS streams.

**Page translation** (runs on your computer)

- [Comic text and bubble detector](https://huggingface.co/ogkalu/comic-text-and-bubble-detector)
  by ogkalu (Apache-2.0) finds the text on a page.
- [manga-ocr](https://huggingface.co/kha-white/manga-ocr-base) by kha-white (Apache-2.0) reads
  it, through the [ONNX export](https://huggingface.co/onnx-community/manga-ocr-base-ONNX) by
  onnx-community.
- [FuguMT](https://huggingface.co/staka/fugumt-ja-en) by staka (CC BY-SA 4.0) translates it into
  English, through the [ONNX export](https://huggingface.co/Kadonox/fugumt-ja-en-onnx) by Kadonox.
- [Transformers.js](https://github.com/huggingface/transformers.js) by Hugging Face (Apache-2.0),
  [ONNX Runtime](https://github.com/microsoft/onnxruntime) by Microsoft (MIT) and
  [Tesseract.js](https://github.com/naptha/tesseract.js) (Apache-2.0, the fallback reader) run
  them.

## Disclaimer

This application does not host or distribute any content. Content accessed or downloaded through
the app comes from third-party sources the user installs, is stored on the user's own device, and
is not managed or controlled by the developers.

## License

Copyright © 2025–present Projekt Manga. Licensed under the [MIT License](LICENSE).
