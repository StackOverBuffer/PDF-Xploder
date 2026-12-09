import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import DE_UI from '../src/locales/de/ui';
import DE from '../src/locales/de';
import { translate } from '../src/lib/i18n';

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
    ['src/components/RepairDialog.tsx', /\b(?:t|tf)\('([^']+)'/g],
    ['src/store/repairCommands.ts', /run\('([^']+)'/g],
    ['src/lib/undoSteps.ts', /\b(?:tr|tf)\('([^']+)'|'(\{\w+\} [^']+)'/g],
    ['src/lib/offline/index.ts', /\b(?:tr|tf)\('([^']+)'|label: '([^']+)'|'(English \([^']+\)|German)'/g],
    ['src/lib/offline/notice.ts', /\b(?:tr|tf)\('([^']+)'|\? '([^']+)' : '([^']+)'/g],
    ['src/components/OfflinePrefs.tsx', /\b(?:t|tf)\('([^']+)'|label: '([^']+)'/g],
    ['src/store/store.ts', /\b(?:tr|tf)\('(This (?:file was|document is) damaged[^']+)'/g],
    // Why a button is greyed out: the second line of its tooltip.
    ['src/store/permissions.ts', /\b(?:tr|tf)\('([^']+)'/g],
    ['src/components/Ribbon.tsx', /\bwhy=(?:"([^"]+)"|\{[^}']*'([^']+)'\})|unavailable: [^,']*'([^']+)'|t\(noDoc \? '([^']+)' : '([^']+)'\)/g],
    ['src/components/contextMenus.tsx', /unavailable: [^,]*?'([A-Z][^']+)'/g],
    ['src/components/SearchPanel.tsx', /\bt\('([^']+)'/g],
    ['src/components/CommentsPanel.tsx', /\bt\('([^']+)'/g],
    ['src/components/CompareDialog.tsx', /\b(?:t|tf|tr)\('([^']+)'|\], '([^']+)', 'cmp-/g],
    ['src/lib/compareDocs.ts', /\bt\('([^']+)'/g],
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
