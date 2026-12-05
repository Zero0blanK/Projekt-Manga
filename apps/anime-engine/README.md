# Anime engine (spike)

A go/no-go test for running Aniyomi anime extensions (Android APKs) on the JVM, as the
first step of [the anime engine plan](../../docs/anime-engine-plan.md). Nothing here is
used by the app yet.

It builds inside a pinned Suwayomi-Server checkout, reusing its Android compatibility
layer, network helpers and APK loader, plus Aniyomi's anime source API ported in
`spike/src/main/kotlin/eu/kanade/tachiyomi/animesource`.

## Run

Needs JDK 21. The first build downloads Gradle and several hundred MB of libraries.

```powershell
.\apps\anime-engine\setup.ps1
cd apps\anime-engine\upstream
.\gradlew.bat :anime-spike:run --args="<path or URL of an Aniyomi .apk>"
```

It prints `ok`/`FAIL` for each step: read the manifest, convert the APK (dex2jar), load the
extension class, list popular anime, list the first title's episodes, list that episode's
videos. A `FAIL` line names the missing class or call, which is what the spike measures.

The extension is third-party code and runs with your user's permissions: only run APKs
from a repository you trust.

Licences: see [NOTICE](NOTICE).
