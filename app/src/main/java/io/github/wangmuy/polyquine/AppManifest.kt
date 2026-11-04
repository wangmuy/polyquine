package io.github.wangmuy.polyquine

import android.content.Context
import android.util.Log
import java.io.File

/**
 * The dependency-relevant fields of an app's `polyapp.json`.
 *
 * Only the parts that describe the dependency graph are modelled here. The same file also carries
 * build-time and launch-time fields (`schemaVersion`, `app.version`, `render`, `library`,
 * `java.*`, `assets.root`, `stream`), which `HummerAppLoader`, `ScriptExecutor` and the Gradle
 * packaging task read on their own — see `design.md` D6 for why the whole file is not modelled as
 * one unit.
 *
 * Three lists, deliberately separate:
 *
 *  - [dependencies] names **apps** that must be installed. It imposes load order and is what the
 *    existing depth-first loader walks.
 *  - [inject] names **services** this app needs at runtime, in cordis's own vocabulary.
 *  - [provides] names **services** this app's `lib/` scripts define.
 *
 * The distinction matters because they say different things: an app can depend on another app
 * without needing any particular service from it (`tui` → `proot`, with no `inject` at all), and a
 * service can be needed from an app that is not listed in `dependencies`.
 */
data class AppManifest(
    val name: String,
    val dependencies: List<String> = emptyList(),
    val inject: List<String> = emptyList(),
    val provides: List<String> = emptyList(),
) {
    companion object {
        private const val TAG = "AppManifest"

        /**
         * Read the manifest of the app in [appDir], or null when there is none.
         *
         * Every field defaults to empty rather than failing the read: a manifest with only `app`
         * is legal, and a malformed one is reported by whoever needs the field to be present
         * ([DependencyResolver] turns an unreadable manifest into a diagnostic). Failing the whole
         * read here would make a single typo look like a missing app.
         */
        fun read(appDir: File, fallbackName: String = appDir.name): AppManifest? {
            val manifest = File(appDir, HummerAppLoader.MANIFEST)
            if (!manifest.isFile) return null
            return try {
                read(manifest.readText(Charsets.UTF_8), fallbackName)
            } catch (e: Exception) {
                Log.w(TAG, "cannot read manifest at ${manifest.absolutePath}", e)
                null
            }
        }

        /** Parse manifest [text]. Exposed so tests can exercise parsing without touching disk. */
        fun read(text: String, fallbackName: String): AppManifest {
            val json = org.json.JSONObject(text)
            val declared = json.optJSONObject("app")?.optString("name", "") ?: ""
            return AppManifest(
                name = declared.ifEmpty { fallbackName },
                dependencies = strings(json, "dependencies"),
                inject = strings(json, "inject"),
                provides = strings(json, "provides"),
            )
        }

        /**
         * A string array from [json], tolerating absence and non-string entries.
         *
         * A missing array and an empty array mean the same thing, so both yield an empty list. A
         * non-string entry is skipped rather than throwing: the resolver reports what it can see,
         * and one bad entry should not hide the rest of the graph.
         */
        private fun strings(json: org.json.JSONObject, key: String): List<String> {
            val arr = json.optJSONArray(key) ?: return emptyList()
            val out = ArrayList<String>(arr.length())
            for (i in 0 until arr.length()) {
                arr.optString(i).takeIf { it.isNotEmpty() }?.let { out.add(it) }
            }
            return out
        }
    }
}

/**
 * One app directory that could take part in a launch.
 *
 * [isLaunchable] mirrors what the home page offers: an app with an `index.js` that is not
 * library-only. It is *not* used to filter the dependency graph — a library-only app such as
 * `filetransfer` provides services while never appearing on the home page, so excluding it would
 * report every consumer's `inject` as missing.
 */
data class InstalledApp(
    val name: String,
    val manifest: AppManifest?,
    val isLaunchable: Boolean,
)

/** Enumerates app directories on disk, independently of `listApps`' home-page filtering. */
object InstalledApps {
    private const val TAG = "InstalledApps"

    /**
     * Every app directory under [HummerAppLoader.getAppsDir].
     *
     * Deliberately not [HummerAppLoader.listApps]: that one exists to populate the home page and
     * skips the home app, apps without an entry script, and library-only apps. The last of those is
     * fatal for dependency resolution — `filetransfer` and `webkit` are library-only and provide the
     * very services other apps inject. Sorted by name so results are stable across runs.
     */
    fun all(context: Context): List<InstalledApp> {
        val root = HummerAppLoader.getAppsDir(context)
        val children = root.listFiles() ?: return emptyList()
        return children
            .filter { it.isDirectory }
            .map { dir ->
                val manifest = AppManifest.read(dir)
                InstalledApp(
                    name = dir.name,
                    manifest = manifest,
                    isLaunchable = File(dir, "index.js").isFile &&
                            !HummerAppLoader.isLibraryOnly(context, dir.name),
                )
            }
            .sortedBy { it.name }
    }
}
