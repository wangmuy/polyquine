package io.github.wangmuy.dshhumerlauncher

import android.app.Activity
import android.util.Log
import com.didi.hummer.context.HummerContext
import com.didi.hummer.core.engine.base.ICallback
import org.mozilla.javascript.Function
import org.mozilla.javascript.RhinoException
import org.mozilla.javascript.Scriptable
import org.mozilla.javascript.ScriptableObject
import org.mozilla.javascript.Wrapper
import org.mozilla.javascript.NativeArray

/** Bridges Hummer page functions to callbacks implemented by a Rhino page script. */
class RhinoPageBridge(
    private val executor: ScriptExecutor,
    private val activity: Activity,
) {
    companion object { private const val TAG = "RhinoPageBridge" }
    fun register(context: HummerContext, name: String, function: Function) {
        Log.i(TAG, "register name=$name function=${function.javaClass.name}")
        context.registerJSFunction(name, object : ICallback {
            override fun call(args: Array<out Any>?): Any? {
                Log.i(TAG, "callback enter name=$name args=${args?.size ?: 0}")
                val result = executor.callFunction(function, args ?: emptyArray())
                Log.i(TAG, "callback exit name=$name result=${describe(result)}")
                return result
            }
        })
    }

    private fun describe(value: Any?): String = when (value) {
        null -> "null"
        is org.mozilla.javascript.Undefined -> "Undefined"
        else -> value.javaClass.name
    }

    fun call(function: Function, vararg args: Any?): Any? =
        executor.callFunction(function, args)

    fun activity(): Activity = activity

    fun put(name: String, value: Any?) = executor.put(name, value)
}
