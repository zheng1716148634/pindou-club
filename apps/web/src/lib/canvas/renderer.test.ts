import { describe, expect, it } from 'vitest';
import { detailLevelFor } from './renderer.js';

describe('detailLevelFor', () => {
  it('格子到 10px 就开始画色号，默认视口不必再放大一层', () => {
    expect(detailLevelFor(9)).toBe('major');
    expect(detailLevelFor(10)).toBe('codes');
    expect(detailLevelFor(18)).toBe('codes');
  });
});
