// The anime engine, built inside the pinned Suwayomi-Server checkout (see ../setup.ps1),
// which provides the Android compatibility layer, OkHttp/Jsoup network helpers and the APK loader.
plugins {
    id(libs.plugins.kotlin.jvm.get().pluginId)
    id(libs.plugins.kotlin.serialization.get().pluginId)
    application
}

dependencies {
    implementation(project(":server"))
    implementation(project(":AndroidCompat"))
    implementation(project(":AndroidCompat:Config"))
    implementation(project(":server:server-config"))
    implementation(libs.bundles.shared)
    implementation(libs.bundles.okhttp)
    implementation(libs.android.stubs)
    implementation(libs.injekt)
    // HttpServer in the anime source API serves local video to the player.
    implementation("org.nanohttpd:nanohttpd:2.3.1")
}

application {
    mainClass.set("engine.MainKt")
}

// Tries one APK end to end and prints where it breaks (see README).
tasks.register<JavaExec>("probe") {
    group = "application"
    classpath = sourceSets["main"].runtimeClasspath
    mainClass.set("spike.MainKt")
    workingDir = rootProject.projectDir
}
