import { describe, expect, it } from 'vitest';
import { tablistTarget } from '../src/lib/tablistKeys';

describe('ribbon tab keys', () => {
  it('moves with Left and Right and wraps around at the ends', () => {
    expect(tablistTarget('ArrowRight', 0, 5)).toBe(1);
    expect(tablistTarget('ArrowLeft', 3, 5)).toBe(2);
    expect(tablistTarget('ArrowRight', 4, 5)).toBe(0);
    expect(tablistTarget('ArrowLeft', 0, 5)).toBe(4);
  });

  it('jumps to the first and last tab with Home and End', () => {
    expect(tablistTarget('Home', 3, 5)).toBe(0);
    expect(tablistTarget('End', 1, 5)).toBe(4);
  });

  it('ignores other keys and empty rows', () => {
    expect(tablistTarget('ArrowDown', 2, 5)).toBeNull();
    expect(tablistTarget('Enter', 2, 5)).toBeNull();
    expect(tablistTarget('ArrowRight', 0, 0)).toBeNull();
  });
});
