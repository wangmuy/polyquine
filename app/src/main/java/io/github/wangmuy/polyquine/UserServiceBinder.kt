package io.github.wangmuy.polyquine

import android.content.ComponentName
import android.content.ServiceConnection
import android.os.IBinder
import android.util.Log
import java.util.concurrent.atomic.AtomicReference

/**
 * Binds [KeepAliveService] as a Shizuku **UserService**, so it runs with shell or root identity.
 *
 * ## The deadlock this class exists to avoid
 *
 * The first version called `Shizuku.bindUserService(...)` and then waited on a latch for
 * `onServiceConnected`. That **cannot work**: the callback is delivered on the **main thread**, and
 * the caller here is Rhino running an `onCreate` — also the main thread. Measured symptom: the
 * privileged process started fine and as root,
 *
 *     root  10758  io.github.wangmuy.polyquine:virtdisp
 *     ShizukuServiceStarter: starting service .../KeepAliveService
 *     ShizukuServiceStarter: send binder to moe.shizuku.privileged.api in user 0
 *
 * and then nothing — a 15 s timeout with the process alive and no binder. Blocking the very thread the
 * callback needs is a self-inflicted timeout that looks exactly like a broken bind.
 *
 * So binding is **asynchronous and non-blocking**: [request] returns immediately, the binder arrives
 * when it arrives, and callers read [Binding.service]. Nothing on the main thread ever waits.
 *
 * ## Why the bind lives in Kotlin rather than in the JS library
 *
 * A `ServiceConnection` is a callback interface, and a JS implementation of it would have to enter a
 * Rhino scope from Shizuku's thread. This project has measured that two threads entering one scope
 * silently lose writes, so the scope must not be entered from a foreign thread. Keeping the
 * connection on the Java side means the JS side only ever calls methods on an already-bound
 * `IKeepAlive`, on its own thread.
 *
 * ## Contract details taken from the upstream demo
 *
 * `UserServiceArgs` order is component, then `.daemon()`/`.processNameSuffix()`/`.debuggable()`/
 * `.version()`; the service class must extend the generated `Stub` and expose a no-arg constructor;
 * and a `destroy()` method with transaction id `16777114` is reserved by the Shizuku server.
 */
object UserServiceBinder {

    private const val TAG = "UserServiceBinder"

    /** One binding attempt and its eventually-arriving service. */
    class Binding(val args: Any, val connection: ServiceConnection) {
        /** The service once connected, else null. A plain field the caller polls. */
        val service = AtomicReference<IKeepAlive?>(null)

        /** Transport state, for diagnostics. Never used to decide correctness. */
        @Volatile var state: String = "binding"

        val connected: Boolean get() = service.get() != null
    }

    /** The binding per tag, so repeated calls reuse one attempt instead of stacking processes. */
    private val byTag = java.util.concurrent.ConcurrentHashMap<String, Binding>()

    /**
     * Start binding (or return the existing attempt). Returns immediately.
     *
     * `tag` is what lets Shizuku recognise "the same service" — without it a second call would start
     * a second privileged process. `version` makes an app upgrade rebuild that process rather than
     * reuse one still running old code, which matters because the code it runs is a file this app
     * owns.
     */
    fun request(context: android.content.Context, tag: String, version: Int): Binding? {
        byTag[tag]?.let { existing ->
            // A disconnected binding is retried; anything else is reused.
            if (existing.state != "disconnected") return existing
            byTag.remove(tag)
        }

        try {
            if (!rikka.shizuku.Shizuku.pingBinder()) {
                Log.w(TAG, "request($tag): no Shizuku binder")
                return null
            }
            val component = ComponentName(context.packageName, KeepAliveService::class.java.name)
            val args = rikka.shizuku.Shizuku.UserServiceArgs(component)
                .daemon(false)
                .processNameSuffix(tag)
                .debuggable(false)
                .version(version)

            // The connection refers to its own binding, which cannot be captured before it is
            // constructed. An array holder is the least clever way to break that cycle.
            val holder = arrayOfNulls<Binding>(1)
            val connection = object : ServiceConnection {
                override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
                    Log.i(TAG, "onServiceConnected($tag) name=$name binder=${binder != null}")
                    if (binder == null) {
                        holder[0]?.state = "no-binder"
                        return
                    }
                    // `pingBinder()` is the honest liveness check: a binder object can exist and
                    // already be dead, and `asInterface` would happily wrap a corpse.
                    if (!binder.pingBinder()) {
                        holder[0]?.state = "binder-dead"
                        Log.w(TAG, "onServiceConnected($tag): binder did not ping")
                        return
                    }
                    val svc = IKeepAlive.Stub.asInterface(binder)
                    if (svc == null) {
                        holder[0]?.state = "wrong-interface"
                        Log.w(TAG, "onServiceConnected($tag): binder is not IKeepAlive")
                        return
                    }
                    holder[0]?.service?.set(svc)
                    holder[0]?.state = "connected"
                }

                override fun onServiceDisconnected(name: ComponentName?) {
                    Log.i(TAG, "onServiceDisconnected($tag) name=$name")
                    holder[0]?.service?.set(null)
                    holder[0]?.state = "disconnected"
                }
            }
            val binding = Binding(args, connection)
            holder[0] = binding

            byTag[tag] = binding
            rikka.shizuku.Shizuku.bindUserService(args, binding.connection)
            Log.i(TAG, "request($tag): bindUserService issued (version=$version)")
            return binding
        } catch (t: Throwable) {
            Log.e(TAG, "request($tag) failed", t)
            return null
        }
    }

    /** Current state of a tag, for error messages. */
    fun stateOf(tag: String): String = byTag[tag]?.state ?: "not-requested"

    /** The connected service for a tag, or null. */
    fun serviceOf(tag: String): IKeepAlive? = byTag[tag]?.service?.get()

    /** Release a binding. `kill=true` asks Shizuku to stop the privileged process as well. */
    fun unbind(tag: String, kill: Boolean = false) {
        val binding = byTag.remove(tag) ?: return
        try {
            rikka.shizuku.Shizuku.unbindUserService(
                binding.args as rikka.shizuku.Shizuku.UserServiceArgs,
                binding.connection,
                kill,
            )
            binding.service.set(null)
            binding.state = "unbound"
            Log.i(TAG, "unbind($tag) kill=$kill")
        } catch (t: Throwable) {
            Log.w(TAG, "unbind($tag) failed", t)
        }
    }
}
