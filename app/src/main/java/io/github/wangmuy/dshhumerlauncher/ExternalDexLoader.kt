package io.github.wangmuy.dshhumerlauncher

import android.content.Context
import android.util.Log
import dalvik.system.DexClassLoader
import org.mozilla.javascript.Context as RhinoContext
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Runtime loading of external `.dex` files into Rhino's view of the JVM.
 *
 * ## Why this exists
 *
 * Normally a Hummer app's Java dependencies are ordinary Gradle `implementation`
 * dependencies, compiled into the APK's dex, and a script reaches them through
 * `Packages.*` for free. That is the right default.
 *
 * This class is for the case where the dex must **not** be — or cannot be — in the APK's
 * own dex at build time: a library only one app needs (so the app's own dex does not grow
 * for everyone), or, the reason this exists at all, **a dex fetched at runtime**. The
 * mechanism is the same either way: a dex file on disk, loaded when the app runs.
 *
 * ## How it works
 *
 * Rhino resolves `Packages.com.foo.Bar` by asking
 * `Context.getApplicationClassLoader()`, which falls back to the factory's loader and
 * then to the app's own. That chain was read out of Rhino 1.9.1's bytecode rather than
 * assumed:
 *
 *     NativeJavaTopPackage.<init>(String)
 *       -> Context.getApplicationClassLoader()
 *     Context.getApplicationClassLoader()
 *       -> this.applicationClassLoader ?: factory.getApplicationClassLoader() ?: ...
 *
 * So installing a [DexClassLoader] on the **context** makes the dex's classes visible to
 * `Packages.*` with no other change. `Context.setApplicationClassLoader` is used rather
 * than `ContextFactory.initApplicationClassLoader` for two measured reasons: the factory
 * setter is **one-shot** (a second call throws `IllegalStateException`), and it is global,
 * whereas the context setter is per-context and re-settable — which is what a registry
 * that grows over a session needs.
 *
 * ## What was verified on device
 *
 *  - A class in the external dex becomes reachable: `Packages.com.reandroid.apk.ApkModule`
 *    renders as `[JavaClass com.reandroid.apk.ApkModule]` instead of
 *    `[JavaPackage ...]`, and a static call on it really executes (it got as far as
 *    `FileNotFoundException` for a nonexistent input, i.e. the class was fully usable).
 *  - **The dex does not have to be copied to `codeCacheDir`.** Both `filesDir` and
 *    `codeCacheDir` work, so callers may use either; see [install].
 *  - `java.lang.Class.forName` still fails for the same class. That is expected and not a
 *    bug: `Class.forName` uses the **boot** loader and ignores this context's
 *    application classloader. Code that needs reflection must use
 *    [loaderFor] / `Packages.*`, not `Class.forName`.
 *
 * ## What this is NOT
 *
 * It is not a general classloader replacement. Rhino's adapter generation still goes
 * through [DexGeneratedClassLoader], and this only widens *name resolution* for
 * `Packages.*`. In particular a class from an external dex that the host code itself must
 * reference (implement, cast to) still belongs in the APK's own dex.
 */
object ExternalDexLoader {

    private const val TAG = "ExternalDexLoader"

    /** dex dir name under an app's extracted directory. */
    const val DEX_DIR = "dex"

    /**
     * Non-class jar entries (copied at build time) that sit under [DEX_DIR].
     *
     * Exposed to the classloader as a resource root; see [loaderFor].
     */
    const val RESOURCES_DIR = "resources"

    /**
     * Loaders keyed by dex-file path, so repeated calls do not rebuild (and re-optimize)
     * the same loader. `DexClassLoader` construction is cheap but the first class load
     * triggers ART optimization, which is not.
     */
    private val loaders = ConcurrentHashMap<String, ClassLoader>()

    /**
     * Every dex file activated this process, and where ART may write its output.
     *
     * ## Why this is process-wide rather than a per-call argument
     *
     * Installing on one context is **not enough**, and the failure is silent. Measured
     * on device: two `Context.enter()` calls on the same thread return *different*
     * objects, so a loader installed on the context that evaluated the script is absent
     * from the context that later invokes the script's functions. `Packages.com.foo.Bar`
     * then degrades to a lazy `JavaPackage` object, and the script fails with
     * `"[JavaPackage com.reandroid.apk.ApkBundle] 不是函数，它是 object"` — a message that
     * names the class correctly and gives no hint that resolution was the problem.
     *
     * This is the same hazard [RhinoContextFactory] already handles for the dx-backed
     * `SecurityController`, and it is handled the same way: the set of dex files is
     * recorded here, and the factory installs it on **every** context Rhino creates, so
     * whichever context ends up resolving a name has the loader.
     *
     * A union across activations is deliberate: two apps may each contribute dex files,
     * and over-including a dex is harmless (the loader is only consulted by name).
     */
    private val activeDexFiles = ConcurrentHashMap.newKeySet<File>()

    @Volatile
    private var odexDir: File? = null

    /**
     * Record [dexFiles] as active for this process and install them on [cx].
     *
     * Call this from the context that is about to evaluate an app's script, so that the
     * scope's `Packages` object is built with the loader already in place; the factory
     * hook covers every context created afterwards.
     */
    fun activate(
        appContext: Context,
        cx: RhinoContext,
        dexFiles: List<File>,
        odex: File,
    ): ClassLoader? {
        if (dexFiles.isEmpty()) return null
        odexDir = odex
        activeDexFiles.addAll(dexFiles)
        odex.mkdirs()
        return install(appContext, cx, dexFiles, odex)
    }

    /**
     * Install every activated dex on [cx]. Called by [RhinoContextFactory] for each
     * context Rhino creates, including ones this app never entered.
     *
     * Best-effort by design, matching the SecurityController install: a context that
     * cannot take the loader should still run scripts, and the failure would otherwise
     * take down whatever thread Rhino happened to be creating a context on.
     */
    fun installOnContext(appContext: Context, cx: RhinoContext) {
        val files = activeDexFiles.toList()
        if (files.isEmpty()) return
        val odex = odexDir ?: File(appContext.codeCacheDir, "external-dex")
        try {
            install(appContext, cx, files.sortedBy { it.absolutePath }, odex)
        } catch (t: Throwable) {
            Log.e(TAG, "could not install external dex on a Rhino context", t)
        }
    }

    /** Whether anything has been activated; lets callers skip the factory round trip. */
    fun hasActiveDex(): Boolean = activeDexFiles.isNotEmpty()

    /**
     * Build (or reuse) a loader over [dexFiles] and install it on [cx].
     *
     * The parent is deliberately **the app's classloader**: the dexed classes reference
     * Rhino, AndroidX and JDK types, and a loader built on the boot loader resolves the
     * class but then fails at first use with `NoClassDefFoundError`.
     *
     * @param odexDir where ART writes optimized output. Must be an app-private, writable
     *   directory; `codeCacheDir` is conventional, but `filesDir` was measured to work
     *   equally well, so the caller decides. One directory serves all the dex files here.
     * @return the installed loader.
     */
    fun install(
        appContext: Context,
        cx: RhinoContext,
        dexFiles: List<File>,
        odexDir: File,
    ): ClassLoader? {
        if (dexFiles.isEmpty()) return null
        odexDir.mkdirs()

        val loader = loaderFor(appContext, dexFiles, odexDir)
        cx.setApplicationClassLoader(loader)
        Log.i(
            TAG,
            "installed ${dexFiles.size} dex file(s) into Rhino context: " +
                dexFiles.joinToString { "${it.name}(${it.length()}B)" } +
                " odex=${odexDir.absolutePath}",
        )
        return loader
    }

    /**
     * A loader over [dexFiles], cached by their absolute paths.
     *
     * Exposed so host code can resolve a class by name when it cannot go through
     * `Packages.*` (and cannot use `Class.forName`, see the class KDoc).
     *
     * ## Why a resources directory is appended to the dex path
     *
     * `d8` emits **classes only**, so a library whose jar carries data files loses them.
     * ARSCLib is exactly that case: it loads the Android framework APKs it needs with
     * `Class.getResourceAsStream("/frameworks/android/android-3x.apk")`, and without them
     * manifest decoding fails with `IOException: No resource found for version: 0`.
     *
     * `DexPathList` treats a **directory** entry as a resource root (its `findResource`
     * resolves the name relative to it), so the extracted `dex/resources` directory is
     * appended to the path and the jar's data files become reachable through the same
     * classloader the classes come from — no extra plumbing, and the library's own
     * `getResourceAsStream` call works unchanged.
     */
    fun loaderFor(appContext: Context, dexFiles: List<File>, odexDir: File): ClassLoader {
        val key = dexFiles.joinToString(":") { it.absolutePath }
        return loaders.getOrPut(key) {
            val entries = ArrayList<String>(dexFiles.size + 1)
            dexFiles.forEach { entries.add(it.absolutePath) }
            // d8 drops non-class entries; expose the copies as a resource root. Appended
            // last so real dex files are never shadowed, and only when present — a
            // library with no data files ships no such directory.
            val resources = dexFiles.firstOrNull()?.parentFile?.let { File(it, RESOURCES_DIR) }
            if (resources != null && resources.isDirectory) {
                entries.add(resources.absolutePath)
            }
            val path = entries.joinToString(File.pathSeparator)
            // Parent = the app's loader. `context.classLoader` is the app's classloader,
            // which is what Rhino itself uses by default.
            DexClassLoader(path, odexDir.absolutePath, null, appContext.classLoader)
        }
    }

    /**
     * The dex files an app ships, from its extracted directory.
     *
     * Convention: every `dex` file directly under `<appDir>/dex/`, sorted by name so a
     * multi-dex set loads deterministically. An absent directory (the common case — most
     * apps' dependencies are ordinary Gradle ones) yields an empty list, not an error.
     */
    fun appDexFiles(appDir: File): List<File> {
        val dir = File(appDir, DEX_DIR)
        if (!dir.isDirectory) return emptyList()
        return dir.listFiles { f -> f.isFile && f.name.endsWith(".dex") }
            ?.sortedBy { it.name }
            ?: emptyList()
    }

    /** Drop a cached loader. For tests, and for re-loading after a dex is replaced. */
    fun clearCache() {
        loaders.clear()
    }
}
