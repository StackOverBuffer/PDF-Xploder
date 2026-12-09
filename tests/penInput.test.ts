import { describe, expect, it } from 'vitest';
import { PEN_GRACE, PenState, pinchFrame, pinchScale } from '../src/lib/penInput';

describe('palm rejection', () => {
  it('passes touches through when no pen is in use', () => {
    const s = new PenState();
    expect(s.touchDown(1, 0)).toBe('pass');
    expect(s.isBlocked(1)).toBe(false);
    expect(s.seen).toBe(false);
  });

  it('rejects touches while the pen touches the screen and shortly after', () => {
    const s = new PenState();
    s.pen(9, 'down', 100);
    expect(s.touchDown(1, 5000)).toBe('palm');
    expect(s.isBlocked(1)).toBe(true);
    s.pen(9, 'up', 6000);
    expect(s.touchDown(2, 6000 + PEN_GRACE - 1)).toBe('palm');
    expect(s.touchDown(3, 6000 + PEN_GRACE + 1)).toBe('pass');
    s.touchUp(1);
    expect(s.isBlocked(1)).toBe(false);
  });

  it('rejects touches while the pen hovers', () => {
    const s = new PenState();
    s.pen(9, 'move', 1000);
    expect(s.seen).toBe(true);
    expect(s.touchDown(1, 1200)).toBe('palm');
    expect(s.touchDown(2, 1000 + PEN_GRACE + 1)).toBe('pass');
  });

  it('treats fingers already down as the palm when the pen lands', () => {
    const s = new PenState();
    expect(s.touchDown(1, 0)).toBe('pass');
    expect(s.pen(9, 'down', 10)).toBe(true);
    expect(s.isBlocked(1)).toBe(true);
    // No finger left: nothing more to abandon.
    s.pen(9, 'up', 20);
    expect(s.pen(9, 'down', 30)).toBe(false);
  });

  it('makes a second finger part of a gesture', () => {
    const s = new PenState();
    expect(s.touchDown(1, 0)).toBe('pass');
    expect(s.touchDown(2, 5)).toBe('gesture');
    expect(s.isBlocked(2)).toBe(true);
    expect(s.isBlocked(1)).toBe(false);
    s.touchUp(1);
    s.touchUp(2);
    expect(s.touchDown(3, 50)).toBe('pass');
  });

  it('remembers palm touches until they end', () => {
    const s = new PenState();
    s.palmTouch(4);
    expect(s.isPalmTouch(4)).toBe(true);
    s.touchEnded(4);
    expect(s.isPalmTouch(4)).toBe(false);
  });
});

describe('pinch', () => {
  it('finds the midpoint and the spread of two fingers', () => {
    expect(pinchFrame({ clientX: 0, clientY: 0 }, { clientX: 30, clientY: 40 })).toEqual({ x: 15, y: 20, dist: 50 });
  });

  it('zooms by how far the fingers spread, within the limits', () => {
    expect(pinchScale(1, 100, 200)).toBe(2);
    expect(pinchScale(1.5, 100, 50)).toBe(0.75);
    expect(pinchScale(4, 100, 1000)).toBe(8);
    expect(pinchScale(0.2, 100, 10)).toBe(0.1);
    expect(pinchScale(1.25, 0, 100)).toBe(1.25);
  });
});
