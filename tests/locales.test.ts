import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import DE_UI from '../src/locales/de/ui';
import DE from '../src/locales/de';
import { fill, keyLabel, translate } from '../src/lib/i18n';

describe('German UI strings', () => {
  it('maps trimmed English keys to non-empty strings', () => {
    const entries = Object.entries(DE_UI);
    expect(entries.length).toBeGreaterThan(0);
    for (const [key, value] of entries) {
      expect(key, `key ${JSON.stringify(key)}`).toBe(key.trim());
      expect(key.length).toBeGreaterThan(0);
      expect(typeof value, `value of ${JSON.stringify(key)}`).toBe('string');
      expect(value.trim().length, `value of ${JSON.stringify(key)}`).toBeGreaterThan(0);
    }
  });

  it('keeps placeholders intact', () => {
    const vars = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
    for (const [key, value] of Object.entries(DE_UI)) expect(vars(value), key).toEqual(vars(key));
  });

  it('is used for German and not for English', () => {
    expect(translate('de', 'Try a sample')).toBe('Beispiel ausprobieren');
    expect(translate('en', 'Try a sample')).toBe('Try a sample');
  });
});

describe('every translated string has a German entry', () => {
  // Tooltip titles are plain English literals; Btn and ToolBtn translate them themselves
  // (ribbonParts). tr/tf in these lib files localise at the throw, so each key must be in
  // the German tables, or the UI shows English.
  const sources: [file: string, re: RegExp][] = [
    ['src/components/Ribbon.tsx', /\btitle="([^"]+)"/g],
    ['src/components/OrganizeTab.tsx', /\btitle="([^"]+)"/g],
    ['src/components/Ribbon.tsx', /\bt\('([^']+)'/g],
    ['src/lib/pageTree.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/lib/signature.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/lib/pdfOps.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/lib/batch.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/store/batchCommands.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/components/BatchDialog.tsx', /\bt\('([^']+)'/g],
    ['src/components/FieldDetect.tsx', /\b(?:t|tf)\('([^']+)'/g],
    ['src/components/TurnPagesDialog.tsx', /\b(?:t|tf)\('([^']+)'|label="([^"]+)"|why=\{[^}']*'([^']+)'/g],
    ['src/components/OrganizeTab.tsx', /label: '([^']+)'/g],
    ['src/components/ScanCleanupDialog.tsx', /\b(?:t|tf)\('([^']+)'|slider\('\w+', '([^']+)'\)/g],
    ['src/components/PdfADialog.tsx', /\bt\('([^']+)'/g],
    ['src/components/PageScope.tsx', /\b(?:t|tf)\('([^']+)'/g],
    ['src/store/pdfaCommands.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/store/fieldDetect.ts', /(?:\btf\(|notify\(|run\(|: )'([^']+)'/g],
    ['src/store/dropCommands.ts', /\b(?:tr|tf)\('([^']+)'|run\('([^']+)'/g],
    ['src/components/FileDrop.tsx', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/components/HiddenContentDialog.tsx', /\b(?:t|tf)\('([^']+)'|^\s+\w+: \['([^']+)', '([^']+)'\]/gm],
    ['src/store/hiddenContentCommands.ts', /\b(?:tr|tf)\('([^']+)'|run\('([^']+)'/g],
    ['src/lib/repair.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/lib/ocr/engine.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/store/ocrCommands.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/components/RepairDialog.tsx', /\b(?:t|tf)\('([^']+)'/g],
    ['src/store/repairCommands.ts', /run\('([^']+)'/g],
    ['src/lib/undoSteps.ts', /\b(?:tr|tf)\('([^']+)'|'(\{\w+\} [^']+)'/g],
    ['src/lib/offline/index.ts', /\b(?:tr|tf)\('([^']+)'|label: '([^']+)'|'(English \([^']+\)|German)'/g],
    ['src/lib/offline/notice.ts', /\b(?:tr|tf)\('([^']+)'|\? '([^']+)' : '([^']+)'/g],
    ['src/components/OfflinePrefs.tsx', /\b(?:t|tf)\('([^']+)'|label: '([^']+)'/g],
    ['src/lib/imageUrl.ts', /: return '([^']+)'/g],
    ['src/components/ImageUrlDialog.tsx', /\bt\('([^']+)'/g],
    ['src/lib/pdfUrl.ts', /: return '([^']+)'/g],
    ['src/components/OpenUrlDialog.tsx', /\bt\('([^']+)'/g],
    ['src/lib/share.ts', /download\('([^']+)'/g],
    ['src/store/extras.ts', /\btf\('(“\{name\}” is ready[^']+)'/g],
    ['src/store/store.ts', /\b(?:tr|tf)\('(This (?:file was|document is) damaged[^']+)'/g],
    // Why a button is greyed out: the second line of its tooltip.
    ['src/store/permissions.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/components/Ribbon.tsx', /\bwhy=(?:"([^"]+)"|\{[^}']*'([^']+)'\})|unavailable: [^,']*'([^']+)'|t\(noDoc \? '([^']+)' : '([^']+)'\)/g],
    ['src/components/contextMenus.tsx', /unavailable: [^,]*?'([A-Z][^']+)'/g],
    ['src/components/SearchPanel.tsx', /\bt\('([^']+)'/g],
    ['src/components/CommentsPanel.tsx', /\bt\('([^']+)'/g],
    ['src/components/CompareDialog.tsx', /\b(?:t|tf|tr)\('([^']+)'|\], '([^']+)', 'cmp-/g],
    ['src/lib/compareDocs.ts', /\bt\('([^']+)'/g],
    ['src/components/StatisticsDialog.tsx', /\b(?:t|tf)\('([^']+)'|\['([^']+)', (?:num|stats)/g],
    ['src/store/statsCommands.ts', /\b(?:tr|tf)\('([^']+)'|run\('([^']+)'/g],
    ['src/components/TabOrderPanel.tsx', /\b(?:t|tf)\('([^']+)'|\['\w+', '([^']+)'\]/g],
    ['src/components/WidgetLayer.tsx', /\bt\('([^']+)'|\? '(Click[^']+)' : '([^']+)'/g],
    ['src/components/FieldProperties.tsx', /\bt\('([^']+)'|\? '([^']+…)' : '([^']+…)'/g],
    ['src/components/FormsPanel.tsx', /\bt\('([^']+)'|\? '([^']+…)' : '([^']+…)'|^\s+\w+: '([^']+)',$/gm],
    ['src/store/formScripts.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/components/PrefsDialog.tsx', /\bt\('([^']+)'/g],
    ['src/components/Rulers.tsx', /\bt\('([^']+)'|label: '([^']+)'|: '(\w+metres|Inches|Points)'|, '(Drag [^']+)'\)/g],
    ['src/components/GuideLayer.tsx', /\bt\('([^']+)'|label: '([^']+)'|: '(\w+metres|Inches|Points)'|, '(Drag [^']+)'\)/g],
    ['src/components/PageGuides.tsx', /\bt\('([^']+)'|label: '([^']+)'|: '(\w+metres|Inches|Points)'|, '(Drag [^']+)'\)/g],
    ['src/components/LayersPanel.tsx', /\bt(?:ip)?\('([^']+)'|\? '(Hide layer)' : '(Show layer)'/g],
    ['src/store/layerCommands.ts', /\btr\('([^']+)'|'((?:Showing|Hiding|Moving|Renaming|Adding)[^']*…)'/g],
    ['src/components/BookmarksTab.tsx', /\b(?:label|title)="([^"]+)"/g],
    ['src/components/TextLinksDialog.tsx', /\bt\('([^']+)'/g],
    ['src/store/textLinkCommands.ts', /\b(?:tr|tf)\('([^']+)'|run\('([^']+)'/g],
    ['src/components/StraightenDialog.tsx', /\b(?:t|tf)\('([^']+)'/g],
    ['src/store/photoCommands.ts', /\b(?:tr|tf)\('([^']+)'|run\('([^']+)'/g],
  ];
  for (const [file, re] of sources) {
    it(file, () => {
      const keys = [...readFileSync(file, 'utf8').matchAll(re)].flatMap((m) => m.slice(1).filter((k): k is string => !!k));
      expect(keys.length, `scan found nothing in ${file}`).toBeGreaterThan(0);
      for (const key of keys) {
        expect(key, key).toBe(key.trim());
        expect(DE[key], key).toBeTypeOf('string');
        expect(DE[key].length, key).toBeGreaterThan(0);
      }
    });
  }
});

describe('one German translation per English string', () => {
  // The German tables are merged into one; a key in two files with different translations
  // silently loses one of them (Check became "Prüfen" for the check mark tool, for example).
  it('no two German files translate the same key differently', async () => {
    const files = import.meta.glob('../src/locales/de/*.ts', { eager: true }) as Record<string, { default: Record<string, string>; DE_MAIN?: Record<string, string> }>;
    const seen = new Map<string, [file: string, value: string]>();
    const conflicts: string[] = [];
    for (const [file, mod] of Object.entries(files)) {
      // index.ts merges the others and adds its own table (DE_MAIN).
      const table = file.endsWith('/index.ts') ? mod.DE_MAIN! : mod.default;
      for (const [key, value] of Object.entries(table)) {
        const before = seen.get(key);
        if (before && before[1] !== value) conflicts.push(`${JSON.stringify(key)}: ${before[0]} “${before[1]}” vs ${file} “${value}”`);
        else seen.set(key, [file, value]);
      }
    }
    expect(conflicts).toEqual([]);
  });

  it('keeps distinct German labels for commands that do different things', () => {
    const de = (s: string) => translate('de', s);
    // The check mark tool, validating signatures and the accessibility check group.
    expect(de('Check mark')).not.toBe(de('Validate'));
    // Share (tab), Split view and Divide pages.
    expect(new Set([de('Share'), de('Split view'), de('Divide pages'), de('Split document')]).size).toBe(4);
    // Exporting pages as pictures and turning pages into pictures in the document.
    expect(de('To image')).not.toBe(de('Rasterize'));
    // Flattening comments and collapsing the bookmark tree.
    expect(de('Flatten all')).not.toBe(de('Collapse all'));
  });
});

describe('counts in messages', () => {
  it('settles page(s) and [singular|plural] by the number before them', () => {
    expect(fill('{n} page(s) recovered.', { n: 1 })).toBe('1 page recovered.');
    expect(fill('{n} page(s) recovered.', { n: 3 })).toBe('3 pages recovered.');
    expect(fill('{n} object(s) could not be read and [was|were] left out.', { n: 1 })).toBe('1 object could not be read and was left out.');
    expect(fill('{n} object(s) could not be read and [was|were] left out.', { n: 2 })).toBe('2 objects could not be read and were left out.');
    expect(fill('{n} Datei(en), {m} Seite(n)', { n: 1, m: 4 })).toBe('1 Datei, 4 Seiten');
    expect(fill('{n} versteckte[s|] Element(e)', { n: 1 })).toBe('1 verstecktes Element');
    expect(fill('{n} versteckte[s|] Element(e)', { n: 5 })).toBe('5 versteckte Elemente');
    // No number before it: left as written.
    expect(fill('Delete page(s) {from}–{to}?', { from: 2, to: 4 })).toBe('Delete page(s) 2–4?');
  });

  it('writes shortcuts the way German keyboards label them', () => {
    expect(keyLabel('Ctrl+Shift+B', 'de')).toBe('Strg+Umschalt+B');
    expect(keyLabel('Ctrl+Shift+B', 'en')).toBe('Ctrl+Shift+B');
  });
});
