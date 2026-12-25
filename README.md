<div align="center">

![ProjektManga logo](./apps/web/public/assets/ProjektManga.banner.png 'ProjektManga')

# Projekt Manga

Read manga, webtoons and comics and watch anime from the sources you choose, on your desktop or in
your browser. Your library stays on your machine.

![Next.js](https://img.shields.io/badge/Frontend-Next.js%2016-black?style=flat-square&logo=next.js&logoColor=white) ![React](https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white) ![Electron](https://img.shields.io/badge/Desktop-Electron-47848F?style=flat-square&logo=electron&logoColor=white) ![Express](https://img.shields.io/badge/Backend-Express-000000?style=flat-square&logo=express&logoColor=white) ![Prisma](https://img.shields.io/badge/ORM-Prisma-0284c7?style=flat-square&logo=prisma&logoColor=white) ![TypeScript](https://img.shields.io/badge/TypeScript-Strict-3178C6?style=flat-square&logo=typescript&logoColor=white)

[Contributing](CONTRIBUTING.md) · [Report a bug](https://github.com/Zero0blanK/Projekt-Manga/issues) · [Request a feature](https://github.com/Zero0blanK/Projekt-Manga/issues)

[![License: MIT](https://img.shields.io/badge/license-MIT-0877d2?labelColor=27303D)](LICENSE)

</div>

![The library](./.github/assets/screenshots/library.png)

<table>
  <tr>
    <td width="50%"><img src="./.github/assets/screenshots/title.png" alt="A manga title page" /></td>
    <td width="50%"><img src="./.github/assets/screenshots/reader.png" alt="The reader" /></td>
  </tr>
  <tr>
    <td align="center">Title page</td>
    <td align="center">Reader</td>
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
    <td align="center">Extension engines</td>
  </tr>
</table>

## Appearance

Three interface styles, each with its own themes, and an accent colour that works with all of
them (Settings › Appearance): **Classic** (Aya, Dark, Dim, Midnight, Light, Paper), **Frost**
(Aya, Original, Dark, Midnight, Warm, Light) and **Ink** (Aya, Paper, Blueprint, Night). Each
style can also follow your system's light or dark mode.

![Every style and theme, one after another](./.github/assets/screenshots/appearances.gif)

## Features

- **Bring your own sources.** No source ships with the app. Add a repository by its URL in
  Discover and install the sources you want. Each one runs in its own sandboxed process, can only
  reach the sites it declares, and can be updated without a new app release.
- **Manga and anime extensions.** Mihon/Tachiyomi extensions run through a Suwayomi-Server you
  host or a built-in engine; Aniyomi anime extensions run through the built-in anime engine. The
  app downloads an engine and its Java runtime only when you ask, checks every download, and
  can keep it up to date by itself (Settings › Extensions).
- **Cloudflare checks** pass through an optional FlareSolverr beside the manga engine, which you
  can turn off or uninstall on its own. Without it, a source that asks for a check opens in a
  window for you to pass it.
- **Library** for manga and anime side by side, with shelves, categories, filters for unread,
  downloaded, publication status and tags, and "new since your last visit" markers on each title.
- **Watch anime** in a built-in player: episode lists, stream and subtitle choice, resume where
  you stopped, next-episode countdowns and episode downloads. Bring your own Torznab or RSS
  indexers, with an optional TorrServer, to stream torrents.
- **Reader** for paged and long-strip formats: reading direction, fit and zoom, two-page spreads,
  tap zones, keyboard shortcuts and an optional auto-advance to the next chapter.
- **Translate pages.** Japanese text is read on your device, then translated with LibreTranslate
  or DeepL.
- **Offline reading.** Download chapters and read them without a connection. Local CBZ, ZIP and
  EPUB files and comic folders open in the desktop app.
- **Library updates** in the background, with a log of what changed and why a source failed.
  New chapters can also alert you through ntfy, Discord, Telegram or a webhook.
- **Move a title to another source** without losing progress, shelf, rating or history.
- **Backups**, automatic or on demand, and imports from Tachiyomi/Mihon backups and Suwayomi.
- **No account needed.** Signing in is optional and adds sync between devices.
- **Tracker sync** with AniList, MyAnimeList, MangaUpdates, Kitsu, Shikimori, Bangumi, Komga and
  Kavita, for manga and anime.
- **Title details from AniList**, with MangaUpdates (manga) and Kitsu (anime) filling in when
  AniList has no match: ratings, staff, genres, synopsis, airing schedule and related titles.
- **Your year in manga and anime**: a recap of what you read and watched, made on your device.
- **Desktop app or web app** from the same code. The desktop app bundles everything it needs,
  including its own local database, and can be locked with a PIN.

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
