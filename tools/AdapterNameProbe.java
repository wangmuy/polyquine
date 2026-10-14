import java.util.HashMap;
import java.util.Map;

/**
 * Establishes what Rhino actually names adapters, per context.
 *
 * This matters for the dex cache: the adapter name is embedded in the generated
 * bytecode (verified separately), so the cache file name depends on it. If two
 * contexts both produce `adapter1` with identical bytes, a content-addressed
 * cache can serve the second from disk. If they produce different names, the
 * bytes differ and the cache legitimately misses.
 *
 * `ClassCache.generatedClassSerial` is a per-instance field, so the question is
 * whether Rhino reuses the ClassCache for a fresh Context or builds a new one.
 */
public class AdapterNameProbe {

    public static void main(String[] args) throws Exception {
        // Two independent contexts, as two ScriptExecutor.loadSource calls would be.
        System.out.println("== two separate Rhino contexts ==");
        String n1 = nameInFreshContext();
        String n2 = nameInFreshContext();
        System.out.println("  context 1 -> " + n1);
        System.out.println("  context 2 -> " + n2);
        System.out.println("  same name? " + n1.equals(n2));

        // And two adapters within ONE context.
        System.out.println("== two adapters in one context ==");
        org.mozilla.javascript.Context cx = org.mozilla.javascript.Context.enter();
        try {
            cx.setInterpretedMode(true);
            org.mozilla.javascript.Scriptable scope = cx.initStandardObjects(null, true);
            Object a = cx.evaluateString(scope,
                    "new JavaAdapter(java.util.function.Predicate, {test: function(o){return true;}})",
                    "p1", 1, null);
            Object b = cx.evaluateString(scope,
                    "new JavaAdapter(java.util.function.Consumer, {accept: function(o){}})",
                    "p2", 1, null);
            System.out.println("  first  -> " + className(a));
            System.out.println("  second -> " + className(b));
        } finally {
            org.mozilla.javascript.Context.exit();
        }
    }

    static String nameInFreshContext() {
        org.mozilla.javascript.Context cx = org.mozilla.javascript.Context.enter();
        try {
            cx.setInterpretedMode(true);
            org.mozilla.javascript.Scriptable scope = cx.initStandardObjects(null, true);
            Object o = cx.evaluateString(scope,
                    "new JavaAdapter(java.util.function.Predicate, {test: function(o){return true;}})",
                    "probe", 1, null);
            return className(o);
        } finally {
            org.mozilla.javascript.Context.exit();
        }
    }

    static String className(Object adapter) {
        Object unwrapped = adapter;
        if (adapter instanceof org.mozilla.javascript.Wrapper) {
            unwrapped = ((org.mozilla.javascript.Wrapper) adapter).unwrap();
        }
        return unwrapped == null ? "(null)" : unwrapped.getClass().getName();
    }
}
