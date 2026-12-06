import { describe, expect, it } from 'vitest';
import { autoscrollStep, nextSpeed, readingKey, SPEEDS, speedStep } from '../src/lib/reading';

describe('reading keys', () => {
  const full = { full: true, auto: false };
  const auto = { full: false, auto: true };
  const both = { full: true, auto: true };
  it('turns pages in full screen', () => {
    for (const k of ['ArrowRight', 'ArrowDown', 'PageDown', 'Enter', ' ']) expect(readingKey(k, false, full), k).toBe('next');
    for (const k of ['ArrowLeft', 'ArrowUp', 'PageUp', 'Backspace']) expect(readingKey(k, false, full), k).toBe('prev');
    expect(readingKey(' ', true, full)).toBe('prev');
    expect(readingKey('Home', false, full)).toBe('first');
    expect(readingKey('End', false, full)).toBe('last');
    expect(readingKey('Escape', false, full)).toBe('exit');
  });
  it('controls autoscroll, and leaves other keys alone outside full screen', () => {
    expect(readingKey(' ', false, auto)).toBe('pause');
    expect(readingKey(' ', false, both)).toBe('pause');
    expect(readingKey('+', false, auto)).toBe('faster');
    expect(readingKey('=', false, auto)).toBe('faster');
    expect(readingKey('-', false, auto)).toBe('slower');
    expect(readingKey('Escape', false, auto)).toBe('stop');
    expect(readingKey('Escape', false, both)).toBe('exit');
    expect(readingKey('ArrowDown', false, auto)).toBeNull();
    expect(readingKey('PageDown', false, auto)).toBeNull();
    expect(readingKey('+', false, full)).toBeNull();
    expect(readingKey('Escape', false, { full: false, auto: false })).toBeNull();
  });
});

describe('autoscroll speed', () => {
  it('steps through the speeds and stops at the ends', () => {
    expect(nextSpeed(40, 1)).toBe(60);
    expect(nextSpeed(40, -1)).toBe(30);
    expect(nextSpeed(45, -1)).toBe(40);
    expect(nextSpeed(SPEEDS[0], -1)).toBe(SPEEDS[0]);
    expect(nextSpeed(SPEEDS[SPEEDS.length - 1], 1)).toBe(SPEEDS[SPEEDS.length - 1]);
    expect(speedStep(SPEEDS[0])).toBe(1);
    expect(speedStep(40)).toBe(5);
  });
});

describe('autoscroll steps', () => {
  it('scrolls by speed × time, never past the end', () => {
    expect(autoscrollStep({ top: 100, max: 1000, view: 600 }, 40, 250, 0, true)).toEqual({ top: 110, dwell: 0, action: 'scroll' });
    expect(autoscrollStep({ top: 995, max: 1000, view: 600 }, 40, 500, 0, true).top).toBe(1000);
    // A long pause (a background tab) does not jump far.
    expect(autoscrollStep({ top: 0, max: 1000, view: 600 }, 40, 10_000, 0, true).top).toBe(10);
  });
  it('stops at the end of a continuous document', () => {
    expect(autoscrollStep({ top: 1000, max: 1000, view: 600 }, 40, 16, 0, false).action).toBe('end');
  });
  it('waits at the end of a page before turning it', () => {
    // A page that fits the screen: wait as long as scrolling a screen height would take.
    let s = { top: 0, dwell: 0, action: 'scroll' as string };
    let t = 0;
    while (s.action === 'scroll' && t < 100_000) {
      s = autoscrollStep({ top: 0, max: 0, view: 600 }, 100, 100, s.dwell, true);
      t += 100;
    }
    expect(s.action).toBe('turn');
    expect(t).toBe(6000);
    // After scrolling down a long page, a third of the screen.
    expect(autoscrollStep({ top: 900, max: 900, view: 600 }, 100, 100, 190, true).action).toBe('turn');
    expect(autoscrollStep({ top: 900, max: 900, view: 600 }, 100, 100, 50, true)).toEqual({ top: 900, dwell: 60, action: 'scroll' });
  });
});
