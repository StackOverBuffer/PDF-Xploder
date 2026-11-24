import { expect, it } from 'vitest';
import { classifyPath, pathPointsOf, vmlPath, decorateLines } from '../src/lib/office/art';
import type { PositionedLine } from '../src/lib/textLines';

const line = (text: string, size = 11, page = 0, y = 700, x = 20, w = 100): PositionedLine => ({ text, size, page, y, x, w });

it('turns raw path operators into user-space segments', () => {
  // A 100x50 rectangle drawn at (10, 20) with a 2x scale ctm [2,0,0,2,10,10].
  const segs = pathPointsOf([
    { op: 're', args: [5, 5, 50, 25] },
    { op: 'f', args: [] },
  ], [2, 0, 0, 2, 10, 10]);
  expect(segs).toEqual([{ kind: 'rect', x: 20, y: 20, w: 100, h: 50, pts: [] }]);
});

it('classifies paths as rect, line or poly', () => {
  expect(classifyPath([{ kind: 'rect', x: 0, y: 0, w: 30, h: 10, pts: [] }])).toBe('rect');
  expect(classifyPath([{ kind: 'M', pts: [{ x: 0, y: 0 }] }, { kind: 'L', pts: [{ x: 30, y: 0 }] }])).toBe('line');
  expect(classifyPath([
    { kind: 'M', pts: [{ x: 0, y: 0 }] },
    { kind: 'L', pts: [{ x: 30, y: 0 }] },
    { kind: 'L', pts: [{ x: 30, y: 10 }] },
    { kind: 'Z', pts: [] },
  ])).toBe('poly');
});

it('builds a VML path string for polylines', () => {
  const p = vmlPath([
    { kind: 'M', pts: [{ x: 0, y: 10 }] },
    { kind: 'L', pts: [{ x: 30, y: 10 }] },
    { kind: 'Z', pts: [] },
  ], { x: 0, y: 0, w: 30, h: 10 });
  expect(p).toBe('m0,0l30,0xe');
});

it('decorates lines with color and weight from the content objects they sit in', () => {
  const decorated = decorateLines(
    [line('Title in colour', 20, 0, 700, 40, 300), line('grey body', 11, 0, 640, 40, 480)],
    [
      { id: 0, kind: 'text', bbox: { x: 40, y: 690, w: 300, h: 24 }, text: 'Title in colour', fill: '#1a3c6e', fontName: 'ABCDEF+NotoSans-Bold' },
      { id: 1, kind: 'text', bbox: { x: 40, y: 630, w: 480, h: 14 }, text: 'grey body', fill: '#555555', fontName: 'NotoSans' },
    ] as never[],
  );
  expect(decorated[0]).toMatchObject({ color: '#1a3c6e', bold: true });
  expect(decorated[1]).toMatchObject({ color: '#555555', bold: false });
});
