package io.github.wangmuy.dshhumerlauncher

import java.util.concurrent.ConcurrentHashMap

/**
 * A generic process-wide singleton registry.
 *
 * Scripted components (and any host code) can park a long-lived object — such
 * as a running proot sandbox process — under a stable key, so that "only one of
 * X ever runs" is enforced across Activity lifecycles and re-launches. The
 * registry is intentionally untyped per-key: each key's owner decides what its
 * value is.
 *
 * Thread-safe; [getOrPut] uses [ConcurrentHashMap.computeIfAbsent] so the
 * factory runs at most once per key.
 */
object SingletonRegistry {

    private val registry = ConcurrentHashMap<String, Any>()

    /** Return the value under [key], or create+store it via [factory] exactly once. */
    @JvmStatic
    fun <T> getOrPut(key: String, factory: () -> T): T {
        @Suppress("UNCHECKED_CAST")
        return registry.computeIfAbsent(key) { factory() as Any } as T
    }

    /** Return the value under [key], or null when absent. */
    @JvmStatic
    @Suppress("UNCHECKED_CAST")
    fun <T> get(key: String): T? = registry[key] as? T

    /** Store [value] under [key], overwriting any previous value. */
    @JvmStatic
    fun put(key: String, value: Any) {
        registry[key] = value
    }

    /** Remove the value under [key]. */
    @JvmStatic
    fun remove(key: String) {
        registry.remove(key)
    }

    /** Whether [key] has a value. */
    @JvmStatic
    fun contains(key: String): Boolean = registry.containsKey(key)

    /** Drop every registered singleton. */
    @JvmStatic
    fun clear() {
        registry.clear()
    }
}
