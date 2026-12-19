import type { DenoiseOptions, SampleMode } from '@aipindou/core';
import {
  BEAD_UNITS,
  DEFAULT_PALETTE_ID,
  DEFAULT_UNIT_ID,
  describeSize,
  type BeadUnitId,
} from '@aipindou/registry';
import { defineStore } from 'pinia';
import { computed, ref } from 'vue';
import { KEYS, read, write } from '../lib/storage.js';

export interface EditorPrefs {
  paletteId: string;
  unitId: BeadUnitId;
  cols: number;
  rows: number;
  /** 细节程度 0–100：越高越贴近原图色彩（保留更多碎色号与小色块） */
  detail: number;
  /** 保真模式：跳过简化、限色和相近色合并，尽可能保留匹配结果 */
  preserveDetails: boolean;
  sampleMode: SampleMode;
  maxColors: number;
  removeBackground: boolean;
  dither: boolean;
}

export interface CanvasViewPrefs {
  showOutline: boolean;
  mirrorPreview: boolean;
  /** 格内显示色号。默认开：对照参考图纸，一眼看到每格是哪号豆 */
  showCodes: boolean;
  /** 给外轮廓凸角做轻微倒角，柔化阶梯感（仅预览，不改图纸） */
  smoothContour: boolean;
}

const CANVAS_DEFAULTS: CanvasViewPrefs = {
  showOutline: false,
  mirrorPreview: false,
  showCodes: true,
  smoothContour: true,
};

const DEFAULTS: EditorPrefs = {
  paletteId: DEFAULT_PALETTE_ID,
  unitId: DEFAULT_UNIT_ID,
  cols: 104,
  rows: 104,
  // 细节 0 表示尽量简化，100 表示尽量还原原图色彩。默认 75：
  // 新手拿到一张一格一个色号的图纸会直接放弃，而细节丢一点还能接着做。
  detail: 75,
  preserveDetails: false,
  sampleMode: 'auto',
  maxColors: 0,
  // 白底插画是拼豆素材的常态，默认清掉纯色背景，避免满屏背景豆挤占图纸
  removeBackground: true,
  dither: false,
};

/** 存量配置的一次性迁移标记 */
const BG_DEFAULT_MIGRATION = 'remove-background-default-on';
const SIZE_DEFAULT_MIGRATION = 'default-size-104';
const DETAIL_RANGE_MIGRATION = 'detail-range-v2';

export const useSettingsStore = defineStore('settings', () => {
  const saved = read<Partial<EditorPrefs> & { simplify?: number }>(KEYS.editorPrefs, {});
  const merged: EditorPrefs = { ...DEFAULTS, ...saved };
  // 旧版本存的是「简化程度」（越大越简化），这里换算成反方向的「细节程度」
  if (saved.detail === undefined && typeof saved.simplify === 'number') {
    merged.detail = Math.max(0, Math.min(100, 100 - saved.simplify));
  }
  delete (merged as unknown as Record<string, unknown>).simplify;
  // 旧版本默认不清背景，新版本改为默认清除：对存量配置做一次迁移，
  // 否则老用户升级后看到的仍是满屏背景色号。
  const migrations = read<string[]>(KEYS.migrations, []);
  if (!migrations.includes(BG_DEFAULT_MIGRATION)) {
    if (saved.removeBackground === false) merged.removeBackground = true;
    migrations.push(BG_DEFAULT_MIGRATION);
  }
  // 细节滑块的有效幅度加宽了，按等效简化力度换算存量数值，避免升级后观感突变
  if (!migrations.includes(DETAIL_RANGE_MIGRATION)) {
    if (typeof saved.detail === 'number') {
      merged.detail = Math.round(100 - (100 - saved.detail) * 0.5);
    }
    migrations.push(DETAIL_RANGE_MIGRATION);
  }
  // 默认尺寸从 58 改为 104，存量里仍是旧默认值的配置一并升级
  if (!migrations.includes(SIZE_DEFAULT_MIGRATION)) {
    if (saved.cols === 58 && saved.rows === 58) {
      merged.cols = DEFAULTS.cols;
      merged.rows = DEFAULTS.rows;
    }
    migrations.push(SIZE_DEFAULT_MIGRATION);
  }
  write(KEYS.migrations, migrations);
  const prefs = ref<EditorPrefs>(merged);
  const savedView = read<Partial<CanvasViewPrefs>>(KEYS.canvasView, {});
  const canvasView = ref<CanvasViewPrefs>({
    ...CANVAS_DEFAULTS,
    ...savedView,
    showCodes: savedView.showCodes ?? true,
  });

  const unit = computed(() => BEAD_UNITS[prefs.value.unitId]);

  /** 尺寸的三个口径。UI 上必须并列展示，不能只给格数。 */
  const sizeInfo = computed(() =>
    describeSize(prefs.value.cols, prefs.value.rows, unit.value),
  );

  /**
   * 把一根「细节程度」滑块展开成具体的算法参数。
   *
   * 用户不关心什么是连通域最小尺寸、什么是碎色阈值，他们只知道
   * 「这张图太碎了」或者「细节被吃掉了」。把三个互相牵制的参数收敛成
   * 一个有方向感的量，比摊开三个滑块让人反复试要好得多；
   * 需要精细控制的高级用户仍可在展开面板里单独覆盖。
   */
  const denoise = computed<DenoiseOptions>(() => {
    if (prefs.value.preserveDetails) {
      return { minRegionSize: 0, minColorCount: 0, maxMergeDeltaE: 0 };
    }
    // 细节越高，简化程度越低：100 → 完全不做降噪/并色，逐格还原
    const t = Math.max(0, Math.min(100, 100 - prefs.value.detail)) / 100;
    return {
      // 0 到 6 格：简化程度越高，越激进地抹掉孤立小块
      minRegionSize: Math.round(t * 6),
      // 0 到 40 颗：用量低于此数的色号会被合并。
      // 拼豆按整袋买，只出现十几颗的色号同样不划算，所以默认档位的门槛
      // 比「三五颗」更高一档。
      minColorCount: Math.round(t * 40),
      // 允许的替代色差随简化程度放宽，但始终有上限——
      // 再怎么简化也不该把红色并进蓝色
      maxMergeDeltaE: 8 + t * 28,
    };
  });

  /**
   * 细节滑块联动色数上限。
   *
   * 只靠降噪/碎色治理时，合并掉的往往是相近的零星色号，滑到高细节端几乎看不出变化；
   * 这里让细节同时约束总色号数：细节越低允许的色号越少（明信片式压平），
   * 拉到 100 则不设上限、完全保留匹配到的所有色号；与用户手填的最大色数取更严者。
   */
  const effectiveMaxColors = computed<number>(() => {
    if (prefs.value.preserveDetails) return 0;
    const detail = Math.max(0, Math.min(100, prefs.value.detail));
    const detailCap =
      detail >= 100 ? 0 : Math.max(3, Math.round(Math.pow(detail / 100, 1.5) * 52));
    const manual = prefs.value.maxColors;
    if (manual > 0 && detailCap > 0) return Math.min(manual, detailCap);
    return manual > 0 ? manual : detailCap;
  });

  /** 细节拉满或保真模式下完全关闭相近色合并。 */
  const maxSimilarDeltaE = computed<number>(() => {
    if (prefs.value.preserveDetails || prefs.value.detail >= 100) return 0;
    // 细节越低，越愿意把相近色并成一个：默认档 8，最低档 16。
    // 浅色主体（米白 / 淡粉 / 奶油）的邻近色号色差只有 5–8，阈值太小会留下
    // 一片「一格一个色号」的花斑，所以基准从 6 提到 8。
    const t = Math.max(0, Math.min(100, 100 - prefs.value.detail)) / 100;
    return Math.round(6 + t * 10);
  });

  /** 相邻近似色收拢：同样在保真模式下关闭，避免把用户想保留的分块抹平。 */
  const maxAdjacentDeltaE = computed<number>(() => {
    if (prefs.value.preserveDetails || prefs.value.detail >= 100) return 0;
    const t = Math.max(0, Math.min(100, 100 - prefs.value.detail)) / 100;
    return Math.round(10 + t * 10);
  });

  function persist() {
    write(KEYS.editorPrefs, prefs.value);
  }

  function setSize(cols: number, rows: number) {
    prefs.value.cols = Math.max(1, Math.round(cols));
    prefs.value.rows = Math.max(1, Math.round(rows));
    persist();
  }

  function setPalette(id: string) {
    prefs.value.paletteId = id;
    persist();
  }

  function setUnit(id: BeadUnitId) {
    prefs.value.unitId = id;
    persist();
  }

  function persistCanvasView() {
    write(KEYS.canvasView, canvasView.value);
  }

  function reset() {
    prefs.value = { ...DEFAULTS };
    persist();
  }

  return {
    prefs,
    canvasView,
    unit,
    sizeInfo,
    denoise,
    effectiveMaxColors,
    maxSimilarDeltaE,
    maxAdjacentDeltaE,
    persist,
    persistCanvasView,
    setSize,
    setPalette,
    setUnit,
    reset,
  };
});
