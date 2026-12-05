package spike

import eu.kanade.tachiyomi.App
import eu.kanade.tachiyomi.animesource.AnimeCatalogueSource
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.AnimeSourceFactory
import eu.kanade.tachiyomi.animesource.model.SEpisode
import eu.kanade.tachiyomi.animesource.model.Video
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.createAppModule
import eu.kanade.tachiyomi.network.NetworkHelper
import kotlinx.coroutines.runBlocking
import kotlin.system.exitProcess
import org.koin.core.context.startKoin
import suwayomi.tachidesk.manga.impl.util.PackageTools
import suwayomi.tachidesk.server.ApplicationDirs
import suwayomi.tachidesk.server.ServerConfig
import suwayomi.tachidesk.server.androidCompat
import suwayomi.tachidesk.server.serverModule
import suwayomi.tachidesk.server.settings.SettingsRegistry
import suwayomi.tachidesk.server.util.ConfigTypeRegistration
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.get
import xyz.nulldev.androidcompat.AndroidCompatInitializer
import xyz.nulldev.androidcompat.androidCompatModule
import xyz.nulldev.ts.config.CONFIG_PREFIX
import xyz.nulldev.ts.config.GlobalConfigManager
import xyz.nulldev.ts.config.configManagerModule
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import kotlin.io.path.absolutePathString
import kotlin.io.path.createDirectories
import kotlin.io.path.div
import kotlin.io.path.writeBytes

/**
 * Go/no-go spike: can one Aniyomi anime extension APK run on the JVM through Suwayomi's
 * Android compatibility layer? Loads the APK given as the only argument (a file path or an
 * http(s) URL), then lists popular anime, the first title's episodes and the first
 * episode's videos, printing where it breaks if it does.
 */
fun main(args: Array<String>) {
    try {
        spike(args)
    } finally {
        // Suwayomi's start-up leaves non-daemon threads (network, config) running.
        exitProcess(0)
    }
}

private fun spike(args: Array<String>) {
    val target = args.singleOrNull() ?: error("Usage: :anime-spike:run --args=\"<apk path or URL>\"")
    val work = Path.of("build", "anime-spike").toAbsolutePath().createDirectories()
    bootstrap(work)

    val apk = work / "extension.apk"
    if (target.startsWith("http://") || target.startsWith("https://")) {
        step("download") { apk.writeBytes(URI(target).toURL().readBytes()) } ?: return
    } else {
        Files.copy(Path.of(target), apk, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
    }

    val info = step("read manifest") { PackageTools.getPackageInfo(apk) } ?: return
    val meta = info.applicationInfo.metaData
    val isAnime = info.reqFeatures.orEmpty().any { it.name == "tachiyomi.animeextension" }
    println("package ${info.packageName} ${info.versionName}, anime=$isAnime, lib=${meta.getString("aniyomix.extensionLib")}")
    val declared = meta.getString("tachiyomi.animeextension.class")?.trim() ?: error("No anime extension class in the manifest")
    val className = if (declared.startsWith(".")) info.packageName + declared else declared

    val jar = work / "extension.jar"
    step("dex2jar") { PackageTools.dex2jar(apk, jar) } ?: return
    val instance = step("load $className") { runBlocking { PackageTools.loadExtensionSources(jar, className) } } ?: return
    val sources: List<AnimeSource> =
        when (instance) {
            is AnimeSource -> listOf(instance)
            is AnimeSourceFactory -> instance.createSources()
            else -> error("Loaded ${instance::class.qualifiedName}, which is not an AnimeSource")
        }

    for (source in sources.filterIsInstance<AnimeCatalogueSource>()) {
        println("\n== ${source.name} (${source.lang}) id=${source.id}")
        val popular = step("popular page 1") { runBlocking { source.getPopularAnime(1) } } ?: continue
        popular.animes.take(5).forEach { println("  - ${it.title}  ${it.url}") }
        val first = popular.animes.firstOrNull() ?: continue
        val episodes = step("episodes of ${first.title}") { runBlocking { source.getEpisodeList(first) } } ?: continue
        println("  ${episodes.size} episodes; first: ${episodes.firstOrNull()?.name}")
        val episode = episodes.lastOrNull() ?: continue // Sources list newest first.
        val videos = videosOf(source, episode) ?: continue
        if (videos.isEmpty()) println("  no videos")
        videos.take(8).forEach {
            val kind = if (it.videoUrl.contains(".m3u8")) "hls" else "mp4/other"
            val host = runCatching { URI(it.videoUrl).host }.getOrNull()
            println("  ▶ ${it.videoTitle} [$kind] host=$host headers=${it.headers?.names()} subs=${it.subtitleTracks.size}")
        }
    }
}

/**
 * An episode's playable videos the way Aniyomi asks for them. Extensions on lib 16 list
 * servers ("hosters") first and then each server's videos, some of which still need
 * resolving; older ones answer getVideoList(episode) directly.
 */
private fun videosOf(source: AnimeCatalogueSource, episode: SEpisode): List<Video>? {
    val hosters =
        try {
            runBlocking { source.getHosterList(episode) }.also { println("ok   hosters of ${episode.name}: ${it.size}") }
        } catch (error: IllegalStateException) {
            null // "Not used": this extension predates hosters.
        } catch (error: Throwable) {
            step("hosters of ${episode.name}") { throw error }
            return null
        }
    if (hosters == null) {
        return step("videos of ${episode.name}") { runBlocking { source.getVideoList(episode) } }
    }
    return hosters.take(5).flatMap { hoster ->
        val listed =
            hoster.videoList
                ?: step("videos of hoster ${hoster.hosterName}") { runBlocking { source.getVideoList(hoster) } }
                ?: emptyList()
        listed.mapNotNull { video ->
            if (video.initialized || source !is AnimeHttpSource) {
                video
            } else {
                step("resolve ${video.videoTitle}") { runBlocking { source.resolveVideo(video) } }
            }
        }
    }
}

/** Runs one step, printing what failed and the root cause instead of a bare stack trace. */
private fun <T> step(name: String, block: () -> T): T? =
    try {
        block().also { println("ok   $name") }
    } catch (error: Throwable) {
        var root: Throwable = error
        while (root.cause != null && root.cause !== root) root = root.cause!!
        println("FAIL $name: ${error::class.qualifiedName}: ${error.message}")
        if (root !== error) println("     root cause: ${root::class.qualifiedName}: ${root.message}")
        null
    }

/** Suwayomi's own start-up (as in its ApplicationTest), minus the database and web server. */
private fun bootstrap(work: Path) {
    System.setProperty("$CONFIG_PREFIX.server.rootDir", (work / "data").absolutePathString())
    SettingsRegistry.clear()
    ConfigTypeRegistration.registerCustomTypes()
    GlobalConfigManager.registerModule(ServerConfig.register { GlobalConfigManager.config })
    val dirs = ApplicationDirs()
    listOf(dirs.dataRoot, dirs.extensionsRoot, dirs.tempThumbnailCacheRoot).forEach { Path.of(it).createDirectories() }
    val app = App()
    startKoin { modules(createAppModule(app), androidCompatModule(), configManagerModule(), serverModule(dirs)) }
    AndroidCompatInitializer().init()
    androidCompat.startApp(app)
    Injekt.get<NetworkHelper>()
}
