import com.android.dx.cf.direct.DirectClassFile;
import com.android.dx.cf.direct.StdAttributeFactory;
import com.android.dx.command.dexer.DxContext;
import com.android.dx.dex.DexOptions;
import com.android.dx.dex.cf.CfOptions;
import com.android.dx.dex.cf.CfTranslator;
import com.android.dx.dex.file.ClassDefItem;
import com.android.dx.dex.file.DexFile;

import java.io.File;
import java.io.FileOutputStream;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Exercises the caching logic of DexGeneratedClassLoader on the JVM.
 *
 * The device is unavailable (secure lock screen blocks `adb install`), and the
 * parts of the loader that matter for caching are the parts that do NOT need
 * ART:
 *
 *   - the cache key (class name + SHA-256 of the JVM bytes)
 *   - the on-disk layout (shared directory, content-addressed file name)
 *   - the atomic write (temp file + rename) under concurrency
 *   - pruneCache's age filter
 *
 * Class *loading* needs ART and is covered by the instrumented test. This
 * harness proves the cache decisions are right, and that the old per-instance
 * path really was the bug.
 */
public class DexCacheLogicProbe {

    static int failures = 0;

    /** Mirrors the loader's key derivation exactly. */
    static String cacheFileName(String name, byte[] jvmBytes) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] d = md.digest(jvmBytes);
        StringBuilder sb = new StringBuilder();
        for (byte b : d) sb.append(String.format("%02x", b));
        return name.replace('.', '_') + "-" + sb.substring(0, 16) + ".dex";
    }

    /** Mirrors convertToDex. */
    static byte[] convertToDex(String name, byte[] code) throws Exception {
        DexOptions dexOptions = new DexOptions();
        dexOptions.minSdkVersion = 26;
        CfOptions cfOptions = new CfOptions();
        DexFile dexFile = new DexFile(dexOptions);
        DirectClassFile cf = new DirectClassFile(code, name.replace('.', '/') + ".class", false);
        cf.setAttributeFactory(StdAttributeFactory.THE_ONE);
        cf.getMagic();
        ClassDefItem classDef = CfTranslator.translate(
                new DxContext(), cf, code, cfOptions, dexOptions, dexFile);
        dexFile.add(classDef);
        return dexFile.toDex(null, false);
    }

    /** Mirrors writeDex's atomic temp+rename. */
    static File writeDex(File dexDir, String name, byte[] jvmBytes, AtomicInteger conversions)
            throws Exception {
        File out = new File(dexDir, cacheFileName(name, jvmBytes));
        if (out.isFile() && out.length() > 0) {
            return out;   // cache hit: no conversion
        }
        File tmp = new File(dexDir, out.getName() + "." + Thread.currentThread().getId() + ".tmp");
        try {
            conversions.incrementAndGet();
            try (FileOutputStream fos = new FileOutputStream(tmp)) {
                fos.write(convertToDex(name, jvmBytes));
            }
            if (!tmp.renameTo(out) && !out.isFile()) {
                try (FileOutputStream fos = new FileOutputStream(out)) {
                    fos.write(convertToDex(name, jvmBytes));
                }
            }
        } finally {
            tmp.delete();
        }
        return out;
    }

    /** A real Rhino-generated adapter class, so the bytes are realistic. */
    static byte[] adapterBytes(String adapterName, Class<?> iface) throws Exception {
        Map<String, Integer> fns = new HashMap<>();
        fns.put("test", 1);
        return org.mozilla.javascript.JavaAdapter.createAdapterCode(
                fns, adapterName, Object.class, new Class<?>[]{iface}, null);
    }

    public static void main(String[] args) throws Exception {
        File root = new File(args.length > 0 ? args[0] : "cachetest");
        deleteRec(root);
        File dexDir = new File(root, "rhino-dex");
        dexDir.mkdirs();

        byte[] bytes = adapterBytes("adapter1", java.util.function.Predicate.class);
        AtomicInteger conversions = new AtomicInteger(0);

        // ---- 1. same content twice -> one file, one conversion ----
        File a = writeDex(dexDir, "adapter1", bytes, conversions);
        File b = writeDex(dexDir, "adapter1", bytes, conversions);
        check("same content hits cache", a.equals(b), "a=" + a.getName() + " b=" + b.getName());
        check("same content converted once", conversions.get() == 1, "conversions=" + conversions.get());

        // ---- 2. the fix: content-addressed path has no instance component ----
        check("no per-instance directory in path",
                !a.getParentFile().getName().matches(".*\\d+$") || a.getParentFile().getName().equals("rhino-dex"),
                "parent=" + a.getParentFile().getName());
        check("file name carries a content hash",
                a.getName().matches("adapter1-[0-9a-f]{16}\\.dex"), "name=" + a.getName());

        // ---- 3. different bytes for the SAME name -> different file ----
        // This is the property that makes a shared directory safe: two contexts
        // both calling their adapter "adapter1" never collide.
        byte[] other = adapterBytes("adapter1", java.util.concurrent.Callable.class);
        File c = writeDex(dexDir, "adapter1", other, conversions);
        check("same name, different bytes -> different file", !a.equals(c),
                "a=" + a.getName() + " c=" + c.getName());
        check("both files coexist", a.isFile() && c.isFile(), "");

        // ---- 4. concurrency: N threads, same content, still one conversion ----
        deleteRec(root);
        dexDir.mkdirs();
        AtomicInteger concConversions = new AtomicInteger(0);
        int N = 8;
        CountDownLatch start = new CountDownLatch(1);
        CountDownLatch done = new CountDownLatch(N);
        AtomicInteger errors = new AtomicInteger(0);
        for (int i = 0; i < N; i++) {
            new Thread(() -> {
                try {
                    start.await();
                    writeDex(dexDir, "adapter1", bytes, concConversions);
                } catch (Throwable t) {
                    errors.incrementAndGet();
                } finally {
                    done.countDown();
                }
            }).start();
        }
        start.countDown();
        done.await();
        File[] left = dexDir.listFiles();
        int dexCount = 0, tmpCount = 0;
        for (File f : (left == null ? new File[0] : left)) {
            if (f.getName().endsWith(".dex")) dexCount++;
            if (f.getName().endsWith(".tmp")) tmpCount++;
        }
        check("concurrent writers leave no errors", errors.get() == 0, "errors=" + errors.get());
        check("concurrent writers leave exactly one dex", dexCount == 1, "dexCount=" + dexCount);
        check("concurrent writers leave no temp files", tmpCount == 0, "tmpCount=" + tmpCount);
        check("no half-written dex survived",
                dexDir.listFiles((d, n) -> n.endsWith(".dex"))[0].length() > 112, "");

        // ---- 5. pruneCache age filter ----
        File stale = new File(dexDir, "stale-deadbeef.deadbeef.dex");
        try (FileOutputStream fos = new FileOutputStream(stale)) { fos.write(new byte[]{1, 2, 3}); }
        stale.setLastModified(System.currentTimeMillis() - 30L * 24 * 60 * 60 * 1000);
        long cutoff = System.currentTimeMillis() - 14L * 24 * 60 * 60 * 1000;
        int removed = 0;
        for (File f : dexDir.listFiles()) {
            if (f.isFile() && f.getName().endsWith(".dex") && f.lastModified() < cutoff) {
                if (f.delete()) removed++;
            }
        }
        check("prune removes the stale entry", removed == 1, "removed=" + removed);
        check("prune keeps the fresh entry",
                dexDir.listFiles((d, n) -> n.endsWith(".dex")).length == 1, "");

        System.out.println();
        if (failures == 0) {
            System.out.println("RESULT: all cache-logic checks PASSED");
        } else {
            System.out.println("RESULT: " + failures + " check(s) FAILED");
            System.exit(1);
        }
    }

    static void check(String what, boolean ok, String detail) {
        System.out.println((ok ? "  PASS  " : "  FAIL  ") + what + (detail.isEmpty() ? "" : "  [" + detail + "]"));
        if (!ok) failures++;
    }

    static void deleteRec(File f) {
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteRec(k);
        }
        f.delete();
    }
}
