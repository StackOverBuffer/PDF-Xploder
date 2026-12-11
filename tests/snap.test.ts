import { describe, expect, it } from 'vitest';
import { boxLines, defaultUnit, POINTS_PER, rulerLabel, rulerSteps, snapBox, snapPoint } from '../src/lib/snap';
import { translate } from '../src/lib/i18n';

describe('snapping', () => {
  const targets = { xs: [100, 300], ys: [50], grid: 0 };

  it('moves a box so its nearest edge or middle lines up with a line nearby', () => {
    // Left edge 3 pt from the line at 100.
    expect(snapBox({ left: 97, top: 0, width: 40, height: 20 }, targets, 5)).toMatchObject({ dx: 3, dy: 0, x: 100, y: undefined });
    // Right edge (198 + 100 = 298) 2 pt from 300.
    expect(snapBox({ left: 198, top: 0, width: 100, height: 20 }, targets, 5)).toMatchObject({ dx: 2, x: 300 });
    // The middle (39 + 20 / 2 = 49) 1 pt above 50.
    expect(snapBox({ left: 0, top: 39, width: 10, height: 20 }, targets, 5)).toMatchObject({ dy: 1, y: 50 });
  });

  it('leaves a box alone when nothing is within reach', () => {
    expect(snapBox({ left: 150, top: 150, width: 10, height: 10 }, targets, 5)).toEqual({ dx: 0, dy: 0, x: undefined, y: undefined });
  });

  it('snaps edges, but not middles, to the grid', () => {
    const grid = { xs: [], ys: [], grid: 10 };
    expect(snapBox({ left: 21, top: 38, width: 7, height: 7 }, grid, 3)).toMatchObject({ dx: -1, dy: 2, x: 20, y: 40 });
    // The middle (20) is on a grid line, but the edges are 3.5 pt from one: nothing snaps across.
    expect(snapBox({ left: 16.5, top: 0.5, width: 7, height: 0 }, grid, 2)).toMatchObject({ dx: 0, x: undefined, dy: -0.5, y: 0 });
    expect(snapPoint({ x: 18.5, y: 3 }, grid, 2)).toMatchObject({ dx: 1.5, x: 20, dy: 0, y: undefined });
  });

  it('prefers a guide or object to the grid at the same distance', () => {
    expect(snapPoint({ x: 11, y: 0 }, { xs: [12], ys: [], grid: 10 }, 3)).toMatchObject({ dx: 1, x: 12 });
  });

  it('lists the edges and middles of boxes', () => {
    expect(boxLines([{ left: 10, top: 20, width: 30, height: 40 }])).toEqual({ xs: [10, 25, 40], ys: [20, 40, 60] });
  });
});

describe('rulers', () => {
  it('chooses millimetres, or inches in the US', () => {
    expect(defaultUnit('de-DE')).toBe('mm');
    expect(defaultUnit('en-GB')).toBe('mm');
    expect(defaultUnit('en-US')).toBe('in');
    expect(defaultUnit(undefined)).toBe('mm');
  });

  it('spaces labels at least 48 px apart and ticks at least 4 px', () => {
    for (const unit of ['mm', 'cm', 'in', 'pt'] as const) {
      for (const scale of [0.1, 0.5, 1, 2, 8]) {
        const s = rulerSteps(unit, scale);
        expect(s.major * scale, `${unit} ${scale}`).toBeGreaterThanOrEqual(48);
        expect(s.minor * scale, `${unit} ${scale}`).toBeGreaterThanOrEqual(4);
        expect(s.major).toBeCloseTo(s.labelStep * POINTS_PER[unit]);
      }
    }
    // At 100 %, millimetres are labelled every 2 cm with a tick per 2 mm.
    expect(rulerSteps('mm', 1)).toMatchObject({ labelStep: 20 });
  });

  it('writes labels in the interface language', () => {
    expect(rulerLabel(1.5, 'de')).toBe('1,5');
    expect(rulerLabel(1.5, 'en')).toBe('1.5');
    expect(rulerLabel(1000, 'en')).toBe('1,000');
  });

  it('is in German too', () => {
    expect(translate('de', 'Rulers')).toBe('Lineale');
    expect(translate('de', 'Snap')).toBe('Einrasten');
  });
});
