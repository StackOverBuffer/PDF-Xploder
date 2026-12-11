/** Bookmarks › Links from web addresses: turn the web and e-mail addresses in the text into links. */
import { allowCancel, checkCancelled, reportProgress, useStore } from './store';
import { requirePermission } from './permissions';
import { addLinks, type NewLink } from '../lib/navigation';
import { alreadyLinked, findTextLinks, type LinkTextItem, type TextLinkOptions } from '../lib/textLinks';
import { tf, tr } from '../lib/i18n';
import type { Rect } from '../lib/types';

const S = () => useStore.getState();

const toRect = (r: number[]): Rect => ({ x: Math.min(r[0], r[2]), y: Math.min(r[1], r[3]), w: Math.abs(r[2] - r[0]), h: Math.abs(r[3] - r[1]) });

/** What a run found: links added, addresses that already had one, pages with new links. */
export interface TextLinkResult {
  added: number;
  skipped: number;
  pages: number;
}

/**
 * Put a link over every web (and e-mail) address written on the given pages (0-based).
 * Addresses that already have a link are left as they are, so running it twice adds nothing.
 */
export async function linkTextAddresses(pages: readonly number[], o: TextLinkOptions): Promise<TextLinkResult | null> {
  if (!requirePermission('annotate')) return null;
  let result: TextLinkResult | null = null;
  await S().run('Creating links…', async () => {
    allowCancel();
    const pdf = S().pdf!;
    const links: NewLink[] = [];
    let skipped = 0;
    let addresses = 0;
    const withLinks = new Set<number>();
    for (let i = 0; i < pages.length; i++) {
      reportProgress(i, pages.length);
      const page = pages[i];
      let found;
      let existing: Rect[] = [];
      try {
        const pg = await pdf.getPage(page + 1);
        const tc = await pg.getTextContent();
        found = findTextLinks(tc.items.filter((it) => 'str' in it) as LinkTextItem[], o);
        if (!found.length) continue;
        const annots = (await pg.getAnnotations({ intent: 'any' })) as { subtype?: string; rect?: number[] }[];
        existing = annots.filter((a) => a.subtype === 'Link' && a.rect).map((a) => toRect(a.rect!));
      } catch {
        continue; // a damaged page has no text to link
      }
      for (const f of found) {
        if (alreadyLinked(f, existing)) {
          skipped++;
          continue;
        }
        for (const rect of f.rects) links.push({ page, rect, target: { url: f.url }, contents: f.text });
        // Links added on this page count as existing for the rest of it (an address written twice over itself).
        existing.push(...f.rects);
        withLinks.add(page);
        addresses++;
      }
    }
    checkCancelled();
    result = { added: addresses, skipped, pages: withLinks.size };
    if (links.length) await S().commitBytes(await addLinks(S().bytes!, links));
  });
  const r = result as TextLinkResult | null;
  if (r) S().notify(message(r), 'info', { undo: r.added > 0 });
  return r;
}

function message(r: TextLinkResult): string {
  if (r.added) {
    const made = tf('{n} link(s) created on {pages} page(s).', { n: r.added, pages: r.pages });
    return r.skipped ? `${made} ${tf('{n} address(es) already had a link.', { n: r.skipped })}` : made;
  }
  if (r.skipped) return tf('Every address already has a link ({n}).', { n: r.skipped });
  return tr('No web addresses found on the chosen pages. Scanned pages need OCR first (Convert › OCR Pages).');
}
