import { describe, expect, it } from 'vitest';
import { eraseFromPaths, eraserSteps } from '../src/lib/eraser';

const line = [{ x: 0, y: 0 }, { x: 100, y: 0 }];

describe('eraser', () => {
  it('leaves strokes it does not touch alone', () => {
    expect(eraseFromPaths([line], { x: 50, y: 20 }, 5)).toBeNull();
  });

  it('cuts a stroke it crosses in two, at the eraser\'s edge', () => {
    const out = eraseFromPaths([line], { x: 50, y: 0 }, 5)!;
    expect(out).toHaveLength(2);
    expect(out[0][0]).toEqual({ x: 0, y: 0 });
    expect(out[0].at(-1)!.x).toBeCloseTo(45);
    expect(out[1][0].x).toBeCloseTo(55);
    expect(out[1].at(-1)).toEqual({ x: 100, y: 0 });
  });

  it('shortens a stroke at its end and drops what is rubbed out completely', () => {
    const out = eraseFromPaths([line, [{ x: 200, y: 0 }, { x: 201, y: 0 }]], { x: 100, y: 0 }, 10)!;
    expect(out).toHaveLength(2);
    expect(out[0].at(-1)!.x).toBeCloseTo(90);
    // The other stroke, out of reach, as it was.
    expect(out[1]).toEqual([{ x: 200, y: 0 }, { x: 201, y: 0 }]);
    expect(eraseFromPaths([[{ x: 0, y: 0 }, { x: 3, y: 0 }]], { x: 1, y: 0 }, 10)).toEqual([]);
  });

  it('keeps the points of a bent stroke outside the eraser', () => {
    const bent = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 20, y: 10 }];
    const out = eraseFromPaths([bent], { x: 10, y: 5 }, 2)!;
    expect(out).toHaveLength(2);
    expect(out[0].slice(0, 2)).toEqual([{ x: 0, y: 0 }, { x: 10, y: 0 }]);
    expect(out[1].slice(-2)).toEqual([{ x: 10, y: 10 }, { x: 20, y: 10 }]);
  });

  it('fills the gaps of a quick stroke', () => {
    const steps = eraserSteps({ x: 0, y: 0 }, { x: 40, y: 0 }, 4);
    expect(steps.at(-1)).toEqual({ x: 40, y: 0 });
    for (let i = 1; i < steps.length; i++) expect(steps[i].x - steps[i - 1].x).toBeLessThanOrEqual(2);
  });
});
