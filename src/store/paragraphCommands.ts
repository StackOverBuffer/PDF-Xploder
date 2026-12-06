/**
 * Paragraph editing in the Edit Objects tool: which text objects form the paragraph to edit.
 */
import { useStore } from './store';
import { pageObjects } from './content';
import { findParagraph, type LineGeom } from '../lib/content/paragraph';
import type { ObjectInfo } from '../lib/content/page';

/** The baselines of the text objects among `objects`, for finding paragraphs. */
export const textLines = (objects: ObjectInfo[]): LineGeom[] =>
  objects.flatMap((o) => (o.kind === 'text' && o.baseline ? [{ id: o.id, text: o.text ?? '', ...o.baseline }] : []));

/**
 * The text objects to edit as one paragraph: the selected text objects when there are
 * several, otherwise the paragraph around the one.
 */
export function paragraphIds(objects: ObjectInfo[], ids: number[]): number[] {
  const text = ids.filter((id) => objects.some((o) => o.id === id && o.kind === 'text' && o.baseline));
  if (text.length !== 1) return text;
  return findParagraph(textLines(objects), text[0]);
}

/**
 * Start editing text as a paragraph (see paragraphIds). With `lineIfAlone`, a line that
 * has no paragraph around it opens the one-line editor instead.
 */
export async function editParagraph(page: number, ids: number[], opts: { lineIfAlone?: boolean } = {}) {
  const objects = await pageObjects(page);
  const para = paragraphIds(objects, ids);
  if (!para.length) return;
  if (opts.lineIfAlone && para.length === 1) {
    useStore.setState({ contentEditing: { page, id: para[0] }, contentSelection: { page, ids: para } });
    return;
  }
  useStore.setState({ contentEditing: { page, paragraph: para }, contentSelection: { page, ids: para } });
}
