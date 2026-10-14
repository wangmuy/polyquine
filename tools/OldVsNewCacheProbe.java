import java.io.File;
import java.io.FileOutputStream;
import java.security.MessageDigest;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Demonstrates that the OLD per-instance directory defeated the cache.
 *
 * Both layouts use the same content-addressed *file name*; the only difference is
 * whether the instance id is part of the *path*. If that single change flips the
 * result from "converts every time" to "converts once", it was the bug.
 *
 * No ART needed: the cache decision is a filesystem question, so a stand-in for
 * the conversion (a counter) is sufficient.
 */
public class OldVsNewCacheProbe {

    static final AtomicInteger conversions = new AtomicInteger();

    static String fileName(String name, byte[] bytes) throws Exception {
        MessageDigest md = MessageDigest.getInstance("SHA-256");
        byte[] d = md.digest(bytes);
        StringBuilder sb = new StringBuilder();
        for (byte b : d) sb.append(String.format("%02x", b));
        return name.replace('.', '_') + "-" + sb.substring(0, 16) + ".dex";
    }

    /** Returns true when a conversion happened. */
    static boolean write(File dir, String name, byte[] bytes) throws Exception {
        File out = new File(dir, fileName(name, bytes));
        if (out.isFile() && out.length() > 0) return false;
        conversions.incrementAndGet();
        try (FileOutputStream fos = new FileOutputStream(out)) { fos.write(new byte[256]); }
        return true;
    }

    public static void main(String[] args) throws Exception {
        byte[] bytes = new byte[64];
        for (int i = 0; i < bytes.length; i++) bytes[i] = (byte) i;

        File root = new File("oldvsnew");
        deleteRec(root);

        // ---- OLD: rhino-dex/<instanceId>/adapter1-<hash>.dex ----
        conversions.set(0);
        for (int instance = 1; instance <= 3; instance++) {
            File dir = new File(root, "old/rhino-dex/" + instance);
            dir.mkdirs();
            write(dir, "adapter1", bytes);
        }
        int oldConversions = conversions.get();
        int oldFiles = countDex(new File(root, "old"));

        // ---- NEW: rhino-dex/adapter1-<hash>.dex ----
        conversions.set(0);
        for (int instance = 1; instance <= 3; instance++) {
            File dir = new File(root, "new/rhino-dex");
            dir.mkdirs();
            write(dir, "adapter1", bytes);
        }
        int newConversions = conversions.get();
        int newFiles = countDex(new File(root, "new"));

        System.out.println("3 contexts, identical adapter:");
        System.out.println("  OLD (per-instance dir): conversions=" + oldConversions + " dexFiles=" + oldFiles);
        System.out.println("  NEW (shared dir):       conversions=" + newConversions + " dexFiles=" + newFiles);

        boolean ok = (oldConversions == 3 && newConversions == 1 && newFiles == 1);
        System.out.println();
        System.out.println(ok
                ? "CONFIRMED: the per-instance directory was the bug; sharing fixes it"
                : "UNEXPECTED: old=" + oldConversions + " new=" + newConversions);
        if (!ok) System.exit(1);
    }

    static int countDex(File root) {
        int n = 0;
        File[] kids = root.listFiles();
        if (kids == null) return 0;
        for (File f : kids) {
            if (f.isDirectory()) n += countDex(f);
            else if (f.getName().endsWith(".dex")) n++;
        }
        return n;
    }

    static void deleteRec(File f) {
        if (f.isDirectory()) {
            File[] kids = f.listFiles();
            if (kids != null) for (File k : kids) deleteRec(k);
        }
        f.delete();
    }
}
