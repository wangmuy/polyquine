package io.github.wangmuy.polyquine

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.atomic.AtomicInteger

/**
 * `invoke` is a Binder method, so several Binder threads can be inside it at once.
 *
 * The failure this guards against is already measured elsewhere in this project: two threads writing
 * into one Rhino scope lose writes **silently** — 40000 appends landed 33826 times, no exception,
 * nothing in the log. The service used a `ConcurrentHashMap` for its instance table, which makes the
 * table safe and says nothing about the scope those threads then share.
 *
 * The test drives a counter through many concurrent `invoke` calls and asserts the total is exact. A
 * lost write is the only way the number comes out short, so this fails loudly if the lock is removed.
 */
@RunWith(AndroidJUnit4::class)
class KeepAliveConcurrencyTest {

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    /** A handler whose only operation bumps a JS-side counter and returns the new value. */
    private fun counterScript(): File {
        val dir = File(context.filesDir, "keepalive-concurrency")
        dir.mkdirs()
        val file = File(dir, "counter.js")
        file.writeText(
            """
            var n = 0;
            var hostRef = null;

            function bump(args) {
                // Read-modify-write with no atomicity: if two threads interleave here, one
                // increment is lost and the final count comes out short.
                var before = n;
                n = before + 1;
                return String(n);
            }

            function main(h, argsJson) {
                hostRef = h;
                h.expose("bump", bump);
            }
            """.trimIndent(),
            Charsets.UTF_8,
        )
        return file
    }

    /**
     * 200 concurrent calls through one handle must produce exactly 200.
     *
     * The thread count is deliberately higher than a typical Binder pool so the race is easy to hit;
     * with the lock it is simply serialized, so the number is exact regardless.
     */
    @Test
    fun concurrentInvocationsDoNotLoseWrites() {
        val svc = KeepAliveService()
        val handle = svc.load(counterScript().absolutePath, "main", "{}")
        android.util.Log.i("KeepAliveConcurrency", "handle=$handle")
        assertTrue("handler failed to load: $handle", handle > 0)

        val threads = 12
        val perThread = 40
        val total = threads * perThread
        val start = CountDownLatch(1)
        val done = CountDownLatch(threads)
        val observed = arrayOfNulls<String>(total)
        val errors = AtomicInteger(0)

        for (t in 0 until threads) {
            Thread {
                try {
                    start.await()
                    for (i in 0 until perThread) {
                        val idx = t * perThread + i
                        observed[idx] = try {
                            svc.invoke(handle, "bump", "{}")
                        } catch (e: Throwable) {
                            errors.incrementAndGet()
                            null
                        }
                    }
                } catch (e: Throwable) {
                    errors.incrementAndGet()
                } finally {
                    done.countDown()
                }
            }.start()
        }

        start.countDown()
        assertTrue("threads did not finish in 60 s", done.await(60, java.util.concurrent.TimeUnit.SECONDS))

        assertEquals("no call may throw", 0, errors.get())

        // The counter is the load-bearing assertion: a lost increment shows up here and nowhere else.
        val finalValue = svc.invoke(handle, "bump", "{}")
        android.util.Log.i("KeepAliveConcurrency", "final=$finalValue (expected ${total + 1})")
        assertEquals(
            "every increment must land: a short count means two threads were in the scope at once " +
                "and one write was silently lost — the exact failure the scope lock exists to prevent",
            (total + 1).toString(),
            finalValue,
        )

        // And a sampled check: the replies must be distinct values, i.e. no two calls saw the same n.
        val distinct = observed.filterNotNull().distinct().size
        android.util.Log.i("KeepAliveConcurrency", "distinct replies=$distinct of $total")
        assertEquals("each of the $total calls must have returned a distinct counter value",
            total, distinct)
    }

    /**
     * The lock must not deadlock when one call's result is a large string.
     *
     * A second, different concern: `invoke` holds the lock while stringifying the result, so a
     * handler returning something expensive would hold it longer. That is acceptable (it is still one
     * call), but it must not deadlock — and it does not, because nothing re-enters `invoke`.
     */
    @Test
    fun aLargeResultDoesNotDeadlockTheLock() {
        val dir = File(context.filesDir, "keepalive-concurrency")
        dir.mkdirs()
        val file = File(dir, "big.js")
        file.writeText(
            """
            function big(args) {
                var s = "";
                for (var i = 0; i < 20000; i++) s += "x";
                return s;
            }
            function main(h, argsJson) { h.expose("big", big); }
            """.trimIndent(),
            Charsets.UTF_8,
        )
        val svc = KeepAliveService()
        val handle = svc.load(file.absolutePath, "main", "{}")
        assertTrue("handler failed to load: $handle", handle > 0)

        val first = svc.invoke(handle, "big", "{}")
        assertNotNull(first)
        assertEquals(20000, first!!.length)
        // A second call after a large result proves the lock was released.
        assertEquals(20000, svc.invoke(handle, "big", "{}")!!.length)
    }
}
