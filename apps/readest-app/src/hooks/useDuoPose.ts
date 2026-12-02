import { useEffect, useState } from 'react';
import { useSettingsStore } from '@/store/settingsStore';
import { useThemeStore } from '@/store/themeStore';
import { ViewSettings } from '@/types/book';
import type { DuoFoldState } from '@/utils/bridge';
import { DuoPose, getDuoPose, getHingePose, getRendererLayout, RendererLayout } from '@/utils/duo';
import { getReadingScreenInsets, getRecordedScreenInsets } from '@/utils/insets';

/** iPhone Duo 按窗口尺寸；安卓折叠屏按折痕方向。两者都没有时为 off。 */
const readPose = (isIPhoneDuo: boolean, duoFold: DuoFoldState | null | undefined): DuoPose => {
  if (isIPhoneDuo) return getDuoPose(true, window.innerWidth, window.innerHeight);
  return getHingePose(duoFold, window.innerWidth, window.innerHeight);
};

/**
 * The width the page lays out in: the viewport inside the side insets the
 * reading page keeps (see getReadingScreenInsets), so showing the toolbar and
 * its status strip does not change the layout.
 */
const readPageWidth = () => {
  const { safeAreaInsets, statusBarHiddenInsets, isIPhoneDuo } = useThemeStore.getState();
  const { alwaysShowStatusBar } = useSettingsStore.getState().settings;
  const insets =
    safeAreaInsets &&
    getReadingScreenInsets(
      safeAreaInsets,
      isIPhoneDuo && !alwaysShowStatusBar
        ? getRecordedScreenInsets(statusBarHiddenInsets, window.innerWidth, window.innerHeight)
        : null,
      window.innerWidth,
      window.innerHeight,
    );
  return window.innerWidth - (insets?.left ?? 0) - (insets?.right ?? 0);
};

/**
 * The renderer layout for the current iPhone Duo pose, read at call time for
 * imperative callers. Off the Duo it is the reader's own settings.
 */
export const getCurrentRendererLayout = (viewSettings: ViewSettings): RendererLayout => {
  const { isIPhoneDuo, duoFold } = useThemeStore.getState();
  return getRendererLayout(viewSettings, readPose(isIPhoneDuo, duoFold), readPageWidth(), duoFold);
};

/**
 * 当前折叠姿势。iPhone Duo 随折合、旋转更新；安卓在有折痕时同样更新。
 * 普通手机没有折痕，保持 off，不订阅 resize。
 */
export const useDuoPose = (): DuoPose => {
  const isIPhoneDuo = useThemeStore((s) => s.isIPhoneDuo);
  const duoFold = useThemeStore((s) => s.duoFold);
  const [pose, setPose] = useState<DuoPose>(() => readPose(isIPhoneDuo, duoFold));

  useEffect(() => {
    setPose(readPose(isIPhoneDuo, duoFold));
    if (!isIPhoneDuo && !duoFold?.region) return;
    const handleResize = () => setPose(readPose(isIPhoneDuo, duoFold));
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [isIPhoneDuo, duoFold]);

  return pose;
};
