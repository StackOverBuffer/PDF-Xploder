import { describe, expect, it } from 'vitest';
import { isAllText, rangePages } from '../src/components/PageScope';

describe('page ranges typed in dialogs', () => {
  it('reads "all", nothing and page lists', () => {
    expect(isAllText('')).toBe(true);
    expect(isAllText(' All ')).toBe(true);
    expect(isAllText('1-3')).toBe(false);
    expect(rangePages('all', 3)).toEqual([0, 1, 2]);
    expect(rangePages('3, 1-2', 5)).toEqual([0, 1, 2]);
  });

  it('drops pages the document does not have', () => {
    expect(rangePages('4-9', 5)).toEqual([3, 4]);
    expect(rangePages('7', 5)).toEqual([]);
    expect(rangePages('x', 5)).toEqual([]);
  });
});
