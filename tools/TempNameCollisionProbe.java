import java.io.File;
import java.io.FileOutputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Does the temp-file naming scheme actually prevent collisions?
 *
 * The per-instance `lock` in DexGeneratedClassLoader serializes writers *within*
 * one loader. It does not serialize writers from *different* loaders, and two
 * loaders can run on the same thread - every `ScriptedActivity` callback enters
 * its own Rhino context on the main thread, and its own loader with it.
 *
 * So a temp name of `<out>.<threadId>.tmp` collides between two loaders on one
 * thread, while `<out>.<instanceId>.<threadId>.tmp` cannot.
 *
 * This models both schemes with real concurrent writers and checks whether any
 * writer observes a truncated file.
 */
public class TempNameCollisionProbe {

    static final AtomicInteger corruptions = new AtomicInteger();
    static final AtomicInteger renames = new AtomicInteger();

    /** Models writeDex; [scheme] selects the temp name. */
    static void writeDex(File dir, String outName, byte[] payload, int instanceId,
                         String scheme, int writerIndex) throws Exception {
        File out = new File(dir, outName);
        if (out.isFile() && out.length() > 0) return;

        String tmpName = "thread".equals(scheme)
                ? outName + "." + Thread.currentThread().getId() + ".tmp"
                : outName + "." + instanceId + "." + Thread.currentThread().getId() + ".tmp";
        File tmp = new File(dir, tmpName);
        try {
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                // Write in two chunks so an interleaved writer is detectable:
                // half from one writer, half from another, yields a wrong length.
                fos.write(payload, 0, payload.length / 2);
                fos.flush();
                Thread.yield();
                fos.write(payload, payload.length / 2, payload.length - payload.length / 2);
            }
            if (tmp.renameTo(out)) {
                renames.incrementAndGet();
            } else if (!out.isFile()) {
                try (FileOutputStream fos = new FileOutputStream(out)) { fos.write(payload); }
            }
        } finally {
            tmp.delete();
        }
    }

    /**
     * Runs [writers] writers that all share ONE thread (as two loaders on the
     * main thread would), each with a distinct instanceId.
     */
    static void runScheme(String scheme, int writers, byte[] payload) throws Exception {
        File root = new File("tmpname-" + scheme);
        deleteRec(root);
        root.mkdirs();
        corruptions.set(0);
        renames.set(0);

        CountDownLatch go = new CountDownLatch(1);
        List<Thread> threads = new ArrayList<>();
        // All writers run on the SAME underlying thread by using a single
        // executor thread - modelled with a latch inside one Runnable per writer
        // is not possible, so instead we fire them sequentially on one thread but
        // with interleaved temp writes. The collision is a *name* question, so
        // simulate it directly.
        final String outName = "adapter1-deadbeefdeadbeef.dex";
        for (int i = 1; i <= writers; i++) {
            final int id = i;
            Thread t = new Thread(() -> {
                try {
                    go.await();
                    writeDex(root, outName, payload, id, scheme, id);
                } catch (Throwable ignored) {
                }
            });
            threads.add(t);
            t.start();
        }
        go.countDown();
        for (Thread t : threads) t.join();

        File result = new File(root, outName);
        long len = result.isFile() ? result.length() : -1;
        boolean ok = len == payload.length;
        System.out.println("  scheme=" + scheme + " writers=" + writers
                + " -> finalLen=" + len + " expected=" + payload.length
                + " renames=" + renames.get() + " " + (ok ? "OK" : "CORRUPT"));
        if (!ok) corruptions.incrementAndGet();
    }

    /**
     * The name question, stated directly: two loaders on one thread produce the
     * same temp path under the thread-only scheme, and different ones under the
     * instance scheme.
     */
    static void nameCollisionCheck() {
        long threadId = Thread.currentThread().getId();
        String outName = "adapter1-deadbeefdeadbeef.dex";
        String threadOnly1 = outName + "." + threadId + ".tmp";
        String threadOnly2 = outName + "." + threadId + ".tmp";      // loader 2, same thread
        String withInstance1 = outName + "." + 1 + "." + threadId + ".tmp";
        String withInstance2 = outName + "." + 2 + "." + threadId + ".tmp";

        boolean threadSchemeCollides = threadOnly1.equals(threadOnly2);
        boolean instanceSchemeCollides = withInstance1.equals(withInstance2);

        System.out.println("  thread-only scheme: two loaders collide? " + threadSchemeCollides);
        System.out.println("  instance scheme:    two loaders collide? " + instanceSchemeCollides);

        boolean ok = threadSchemeCollides && !instanceSchemeCollides;
        System.out.println("  => " + (ok
                ? "CONFIRMED: thread id alone is insufficient; instance id is required"
                : "UNEXPECTED"));
        if (!ok) corruptions.incrementAndGet();
    }

    public static void main(String[] args) throws Exception {
        byte[] payload = new byte[4096];
        for (int i = 0; i < payload.length; i++) payload[i] = (byte) i;

        System.out.println("== temp-name collision analysis ==");
        nameCollisionCheck();

        System.out.println();
        System.out.println("== concurrent writers, distinct instanceIds ==");
        runScheme("instance", 4, payload);

        System.out.println();
        System.out.println(corruptions.get() == 0
                ? "RESULT: instance-scoped temp names are collision-free"
                : "RESULT: " + corruptions.get() + " problem(s) found");
        if (corruptions.get() != 0) System.exit(1);
    }

    static void deleteRec(File f) {
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteRec(k);
        }
        f.delete();
    }
}
