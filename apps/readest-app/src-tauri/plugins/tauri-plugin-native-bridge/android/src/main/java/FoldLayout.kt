package com.readest.native_bridge

/**
 * 折叠屏折痕，坐标是 CSS 像素（物理像素除以 density），和阅读器里的窗口坐标系一致。
 *
 * 华为 Mate X5 是书本式内折：内屏约 2224×2496，竖屏时折痕竖直，左右各一页；
 * 外屏约 1080×2504，没有折痕，按普通手机排。
 */
data class FoldRect(
    val x: Double,
    val y: Double,
    val width: Double,
    val height: Double,
)

data class FoldSnapshot(
    /** `closed`、`partial`、`open` 或 `unknown`，和 iPhone Duo 的 fold.status 相同。 */
    val status: String,
    /** 折痕当前是否把画面分成两块（半折为 true，完全展平多为 false）。 */
    val regionActive: Boolean,
    val region: FoldRect?,
)

/** Jetpack WindowManager 的 FoldingFeature，已经换成窗口像素，方便单测。 */
data class FoldFeaturePx(
    val flat: Boolean,
    val halfOpen: Boolean,
    val vertical: Boolean,
    val separating: Boolean,
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int,
)

/** 华为/荣耀 HwFoldScreenManagerEx.getDisplayMode：1 内屏展开，2 外屏。 */
const val HUAWEI_DISPLAY_MODE_FULL = 1
const val HUAWEI_DISPLAY_MODE_MAIN = 2

/** 华为/荣耀 getFoldableState：1 展开，2 折叠，3 半折。 */
const val HUAWEI_FOLD_STATE_EXPAND = 1
const val HUAWEI_FOLD_STATE_FOLDED = 2
const val HUAWEI_FOLD_STATE_HALF = 3

/** 系统没报折痕宽度时，给书脊留出的厚度（CSS 像素）。Mate X5 折痕大约几毫米。 */
const val SYNTHESIZED_HINGE_CSS_PX = 24.0

fun foldSnapshotFromFeature(feature: FoldFeaturePx, density: Float): FoldSnapshot {
    val scale = if (density > 0f) density.toDouble() else 1.0
    val status = when {
        feature.halfOpen -> "partial"
        feature.flat -> "open"
        else -> "unknown"
    }
    return FoldSnapshot(
        status = status,
        regionActive = feature.separating,
        region = FoldRect(
            x = feature.left / scale,
            y = feature.top / scale,
            width = (feature.right - feature.left) / scale,
            height = (feature.bottom - feature.top) / scale,
        ),
    )
}

/**
 * 窗口扩展没有折痕时，用华为折叠状态补一条居中折痕。
 * 外屏或已折叠返回 null，阅读器保持单页。两个接口都读不到也返回 null（普通手机）。
 */
fun foldSnapshotFromHuawei(
    displayMode: Int?,
    foldState: Int?,
    widthPx: Int,
    heightPx: Int,
    density: Float,
): FoldSnapshot? {
    if (displayMode == null && foldState == null) return null
    val expanded = when {
        displayMode == HUAWEI_DISPLAY_MODE_MAIN -> false
        foldState == HUAWEI_FOLD_STATE_FOLDED && displayMode != HUAWEI_DISPLAY_MODE_FULL -> false
        displayMode == HUAWEI_DISPLAY_MODE_FULL -> true
        foldState == HUAWEI_FOLD_STATE_EXPAND || foldState == HUAWEI_FOLD_STATE_HALF -> true
        else -> false
    }
    if (!expanded || widthPx <= 0 || heightPx <= 0) return null
    val half = foldState == HUAWEI_FOLD_STATE_HALF
    return synthesizedHinge(
        status = if (half) "partial" else "open",
        regionActive = half,
        widthPx = widthPx,
        heightPx = heightPx,
        density = density,
    )
}

/**
 * 书本式（内屏接近正方形，Mate X5）竖屏折痕竖直；翻盖式（展开后仍是细长屏）竖屏折痕水平。
 */
fun hingeIsVertical(widthPx: Int, heightPx: Int): Boolean {
    val longSide = maxOf(widthPx, heightPx).toDouble()
    val shortSide = minOf(widthPx, heightPx).toDouble()
    if (longSide <= 0.0) return true
    val nearSquare = shortSide / longSide > 0.75
    val portrait = heightPx >= widthPx
    return if (nearSquare) portrait else !portrait
}

fun synthesizedHinge(
    status: String,
    regionActive: Boolean,
    widthPx: Int,
    heightPx: Int,
    density: Float,
): FoldSnapshot {
    val scale = if (density > 0f) density.toDouble() else 1.0
    val width = widthPx / scale
    val height = heightPx / scale
    val region = if (hingeIsVertical(widthPx, heightPx)) {
        FoldRect(
            x = (width - SYNTHESIZED_HINGE_CSS_PX) / 2.0,
            y = 0.0,
            width = SYNTHESIZED_HINGE_CSS_PX,
            height = height,
        )
    } else {
        FoldRect(
            x = 0.0,
            y = (height - SYNTHESIZED_HINGE_CSS_PX) / 2.0,
            width = width,
            height = SYNTHESIZED_HINGE_CSS_PX,
        )
    }
    return FoldSnapshot(status, regionActive, region)
}
