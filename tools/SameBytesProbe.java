import java.util.HashMap;
import java.util.Map;

/**
 * The load-bearing question for the fix: do two independent contexts produce the
 * SAME adapter bytes for the same script?
 *
 * If yes, a content-addressed cache in a shared directory serves the second
 * context from disk (the fix works, and the regression test is valid).
 * If no, the cache can never hit across contexts no matter where files live, and
 * the fix would be pointless.
 */
public class SameBytesProbe {

    public static void main(String[] args) throws Exception {
        byte[] a = bytesFromFreshContext();
        byte[] b = bytesFromFreshContext();
        System.out.println("context1 len=" + a.length + " sha=" + sha(a));
        System.out.println("context2 len=" + b.length + " sha=" + sha(b));
        System.out.println("identical? " + java.util.Arrays.equals(a, b));

        // Also: does the SAME context asked twice produce the same bytes?
        // (Rhino's ClassCache should return the same class, so this may not even
        // reach createAdapterCode - that is the layer-1 cache.)
        System.out.println();
        System.out.println("conclusion: " + (java.util.Arrays.equals(a, b)
                ? "cross-context bytes are identical -> content-addressed cache CAN hit"
                : "cross-context bytes differ -> cache can never hit across contexts"));
    }

    /**
     * Replicates what DexGeneratedClassLoader.define receives: Rhino calls
     * createAdapterCode with the name it chose from the per-scope counter.
     */
    static byte[] bytesFromFreshContext() throws Exception {
        org.mozilla.javascript.Context cx = org.mozilla.javascript.Context.enter();
        try {
            cx.setInterpretedMode(true);
            org.mozilla.javascript.Scriptable scope = cx.initStandardObjects(null, true);
            // Drive JavaAdapter the same way a script does, and capture the name
            // Rhino picks by asking for it from a fresh ClassCache-equivalent path.
            Object adapter = cx.evaluateString(scope,
                    "new JavaAdapter(java.util.function.Predicate, {test: function(o){return true;}})",
                    "probe", 1, null);
            Object unwrapped = adapter instanceof org.mozilla.javascript.Wrapper
                    ? ((org.mozilla.javascript.Wrapper) adapter).unwrap() : adapter;
            String name = unwrapped.getClass().getName();

            Map<String, Integer> fns = new HashMap<>();
            fns.put("test", 1);
            return org.mozilla.javascript.JavaAdapter.createAdapterCode(
                    fns, name, Object.class,
                    new Class<?>[]{java.util.function.Predicate.class}, null);
        } finally {
            org.mozilla.javascript.Context.exit();
        }
    }

    static String sha(byte[] d) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256");
        StringBuilder s = new StringBuilder();
        for (byte x : md.digest(d)) s.append(String.format("%02x", x));
        return s.substring(0, 16);
    }
}
