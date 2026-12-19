export * from './color/index.js';

export { generate } from './generate.js';
export type {
  GenerateOptions,
  GenerateReport,
  GenerateResult,
} from './generate.js';

export { computeBom } from './bom.js';
export type { Bom, BomEntry } from './bom.js';

export { EMPTY_CELL, matchToPalette } from './pipeline/match.js';
export type { MatchOptions, MatchResult } from './pipeline/match.js';

export { ALPHA_THRESHOLD, looksLikePixelArt, sampleCells } from './pipeline/sample.js';
export type { CellSamples, SampleMode } from './pipeline/sample.js';

export { collectProtectedColors, detectDetails } from './pipeline/detail.js';
export type { DetailMasks } from './pipeline/detail.js';
export { refillIsolatedCells } from './pipeline/spatial.js';
export type { SpatialOptions, SpatialResult } from './pipeline/spatial.js';
export { CELL_ERROR, CELL_FILLED, CELL_TRANSPARENT, validateLayout } from './pipeline/validate.js';
export type { LayoutCheck } from './pipeline/validate.js';

export { resampleLanczos, toLinear } from './pipeline/resample.js';
export type { LinearImage, SourceImage } from './pipeline/resample.js';

export {
  DEFAULT_DENOISE,
  mergeAdjacentSimilarColors,
  mergeRareColors,
  removeSmallRegions,
} from './pipeline/denoise.js';
export type {
  AdjacentMergeResult,
  DenoiseOptions,
  MergeRareResult,
} from './pipeline/denoise.js';

export {
  DEFAULT_BG_TOLERANCE,
  removeBackgroundPixels,
} from './pipeline/background.js';

export { limitColors } from './pipeline/limit.js';
export type { LimitResult } from './pipeline/limit.js';
