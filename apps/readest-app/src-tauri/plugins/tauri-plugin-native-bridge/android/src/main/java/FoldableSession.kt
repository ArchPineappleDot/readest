package com.readest.native_bridge

import android.app.Activity
import android.content.ComponentCallbacks
import android.content.res.Configuration
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.core.util.Consumer
import androidx.window.java.layout.WindowInfoTrackerCallbackAdapter
import androidx.window.layout.FoldingFeature
import androidx.window.layout.WindowInfoTracker
import androidx.window.layout.WindowLayoutInfo
import java.lang.reflect.Proxy

/**
 * 跟踪当前窗口的折痕。Jetpack WindowManager 优先；
 * 华为 Mate X5 / 荣耀机型若没有上报 FoldingFeature，再用 HwFoldScreenManagerEx 判断内外屏。
 */
class FoldableSession(
    private val activity: Activity,
    private val onChanged: (FoldSnapshot?) -> Unit,
) {
    private var adapter: WindowInfoTrackerCallbackAdapter? = null
    private var consumer: Consumer<WindowLayoutInfo>? = null
    private var huaweiClass: Class<*>? = null
    private var huaweiListener: Any? = null
    private var lastFeature: FoldFeaturePx? = null
    private var snapshot: FoldSnapshot? = null

    private val componentCallbacks = object : ComponentCallbacks {
        override fun onConfigurationChanged(newConfig: Configuration) {
            // 折合会改窗口尺寸。等这一帧布局完再读宽高，避免读到外屏尺寸配内屏折痕。
            activity.window.decorView.post { publish(resolve()) }
        }

        override fun onLowMemory() {}
    }

    fun current(): FoldSnapshot? = snapshot

    fun start() {
        huaweiClass = findFoldClass()
        publish(resolve())
        activity.registerComponentCallbacks(componentCallbacks)
        registerHuaweiListener()
        try {
            val tracker = WindowInfoTrackerCallbackAdapter(WindowInfoTracker.getOrCreate(activity))
            val listener = Consumer<WindowLayoutInfo> { info ->
                lastFeature = info.displayFeatures.filterIsInstance<FoldingFeature>().firstOrNull()?.toPx()
                publish(resolve())
            }
            tracker.addWindowLayoutInfoListener(
                activity,
                ContextCompat.getMainExecutor(activity),
                listener,
            )
            adapter = tracker
            consumer = listener
        } catch (error: Throwable) {
            Log.w(TAG, "WindowInfoTracker 不可用: ${error.message}")
        }
    }

    fun stop() {
        consumer?.let { adapter?.removeWindowLayoutInfoListener(it) }
        adapter = null
        consumer = null
        runCatching { activity.unregisterComponentCallbacks(componentCallbacks) }
        unregisterHuaweiListener()
    }

    private fun resolve(): FoldSnapshot? {
        lastFeature?.let { return foldSnapshotFromFeature(it, density()) }
        return readHuawei()
    }

    private fun readHuawei(): FoldSnapshot? {
        val clazz = huaweiClass ?: return null
        val (width, height) = windowSize()
        return foldSnapshotFromHuawei(
            displayMode = invokeInt(clazz, "getDisplayMode"),
            foldState = invokeInt(clazz, "getFoldableState"),
            widthPx = width,
            heightPx = height,
            density = density(),
        )
    }

    private fun publish(next: FoldSnapshot?) {
        if (next == snapshot) return
        snapshot = next
        onChanged(next)
    }

    private fun density(): Float = activity.resources.displayMetrics.density

    private fun windowSize(): Pair<Int, Int> {
        val view = activity.window.decorView
        val metrics = activity.resources.displayMetrics
        val width = if (view.width > 0) view.width else metrics.widthPixels
        val height = if (view.height > 0) view.height else metrics.heightPixels
        return width to height
    }

    private fun registerHuaweiListener() {
        val clazz = huaweiClass ?: return
        val listenerClass = runCatching {
            Class.forName("${clazz.name}\$FoldDisplayModeListener")
        }.getOrNull() ?: return
        if (!listenerClass.isInterface) return
        val proxy = Proxy.newProxyInstance(listenerClass.classLoader, arrayOf(listenerClass)) { proxy, method, args ->
            when (method.name) {
                "onScreenDisplayModeChange" -> {
                    activity.runOnUiThread {
                        lastFeature = null
                        publish(resolve())
                    }
                    null
                }
                "equals" -> proxy === args?.getOrNull(0)
                "hashCode" -> System.identityHashCode(proxy)
                "toString" -> "FoldDisplayModeListener"
                else -> if (method.returnType == java.lang.Boolean.TYPE) false else null
            }
        }
        huaweiListener = proxy
        runCatching {
            clazz.getMethod("registerFoldDisplayMode", listenerClass).invoke(null, proxy)
        }.onFailure { Log.w(TAG, "registerFoldDisplayMode 失败: ${it.message}") }
    }

    private fun unregisterHuaweiListener() {
        val clazz = huaweiClass
        val listener = huaweiListener
        if (clazz != null && listener != null) {
            runCatching {
                val listenerClass = Class.forName("${clazz.name}\$FoldDisplayModeListener")
                clazz.getMethod("unregisterFoldDisplayMode", listenerClass).invoke(null, listener)
            }
        }
        huaweiListener = null
    }

    private fun FoldingFeature.toPx() = FoldFeaturePx(
        flat = state == FoldingFeature.State.FLAT,
        halfOpen = state == FoldingFeature.State.HALF_OPENED,
        vertical = orientation == FoldingFeature.Orientation.VERTICAL,
        separating = isSeparating,
        left = bounds.left,
        top = bounds.top,
        right = bounds.right,
        bottom = bounds.bottom,
    )

    companion object {
        private const val TAG = "FoldableSession"

        private fun findFoldClass(): Class<*>? {
            val names = listOf(
                "com.huawei.android.fsm.HwFoldScreenManagerEx",
                "com.hihonor.android.fsm.HwFoldScreenManagerEx",
            )
            return names.firstNotNullOfOrNull { name -> runCatching { Class.forName(name) }.getOrNull() }
        }

        private fun invokeInt(clazz: Class<*>, name: String): Int? = try {
            when (val value = clazz.getMethod(name).invoke(null)) {
                is Int -> value
                is Number -> value.toInt()
                else -> null
            }
        } catch (_: Throwable) {
            null
        }
    }
}
