package com.readest.native_bridge

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Mate X5：外屏 1080×2504，内屏 2224×2496，density 约 2.66（426dpi）。
 * 竖屏内屏折痕应竖直，横屏内屏折痕应水平。
 */
class FoldLayoutTest {
    private val density = 2.66f

    @Test fun mateX5InnerPortraitSynthesizesAVerticalHinge() {
        val fold = foldSnapshotFromHuawei(
            displayMode = HUAWEI_DISPLAY_MODE_FULL,
            foldState = HUAWEI_FOLD_STATE_EXPAND,
            widthPx = 2224,
            heightPx = 2496,
            density = density,
        )
        assertNotNull(fold)
        val region = fold!!.region!!
        assertEquals("open", fold.status)
        assertTrue(region.height > region.width)
        assertEquals(24.0, region.width, 0.01)
        assertTrue(region.x > region.width)
    }

    @Test fun mateX5InnerLandscapeSynthesizesAHorizontalHinge() {
        val fold = foldSnapshotFromHuawei(
            displayMode = HUAWEI_DISPLAY_MODE_FULL,
            foldState = HUAWEI_FOLD_STATE_EXPAND,
            widthPx = 2496,
            heightPx = 2224,
            density = density,
        )
        val region = fold!!.region!!
        assertTrue(region.width > region.height)
        assertEquals(24.0, region.height, 0.01)
    }

    @Test fun mateX5CoverHasNoHinge() {
        assertNull(
            foldSnapshotFromHuawei(
                displayMode = HUAWEI_DISPLAY_MODE_MAIN,
                foldState = HUAWEI_FOLD_STATE_FOLDED,
                widthPx = 1080,
                heightPx = 2504,
                density = density,
            ),
        )
    }

    @Test fun halfFoldMarksTheRegionActive() {
        val fold = foldSnapshotFromHuawei(
            displayMode = HUAWEI_DISPLAY_MODE_FULL,
            foldState = HUAWEI_FOLD_STATE_HALF,
            widthPx = 2224,
            heightPx = 2496,
            density = density,
        )
        assertEquals("partial", fold!!.status)
        assertTrue(fold.regionActive)
    }

    @Test fun aPhoneWithNoFoldApiIsUnchanged() {
        assertNull(foldSnapshotFromHuawei(null, null, 1080, 2400, density))
    }

    @Test fun windowManagerFeatureKeepsItsOwnBounds() {
        val fold = foldSnapshotFromFeature(
            FoldFeaturePx(
                flat = true,
                halfOpen = false,
                vertical = true,
                separating = false,
                left = 1088,
                top = 0,
                right = 1136,
                bottom = 2496,
            ),
            density,
        )
        assertEquals("open", fold.status)
        // region 来自另一个模块，不能智能转型，先取成局部变量。
        val region = fold.region!!
        assertEquals(1088 / 2.66, region.x, 0.01)
        assertTrue(region.height > region.width)
    }
}
