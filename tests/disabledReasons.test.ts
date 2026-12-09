import { describe, expect, it } from 'vitest';
import { ALL_PERMISSIONS } from '../src/lib/security';
import { deniedReason, disabledReason } from '../src/store/permissions';
import { tooltip } from '../src/lib/i18n';

// Only `pdf` being set matters to these functions, not what it holds.
const doc = {} as never;
const state = (over: Partial<Parameters<typeof deniedReason>[0]> = {}) => ({ pdf: doc, editable: true, permissions: ALL_PERMISSIONS, ownerAccess: true, ...over });

describe('why a button is greyed out', () => {
  it('asks for a document while none is open', () => {
    expect(deniedReason(state({ pdf: null }), 'modify')).toBe('Open a document first');
    expect(disabledReason(state({ pdf: null }))).toBe('Open a document first');
  });

  it('gives no reason while the action is allowed', () => {
    expect(deniedReason(state(), 'modify')).toBeNull();
    expect(disabledReason(state())).toBeNull();
  });

  it('names the read-only state', () => {
    expect(deniedReason(state({ editable: false }), 'annotate')).toBe('This document is read-only.');
    expect(disabledReason(state({ editable: false }))).toBe('This document is read-only.');
  });

  it('names the restricted action', () => {
    const restricted = state({ permissions: { ...ALL_PERMISSIONS, modifying: false, printing: false }, ownerAccess: false });
    expect(deniedReason(restricted, 'modify')).toBe('Changing the document is not allowed by this document’s security settings.');
    expect(deniedReason(restricted, 'print')).toBe('Printing is not allowed by this document’s security settings.');
    expect(deniedReason(restricted, 'annotate')).toBeNull();
    expect(deniedReason(restricted, 'security')).toBe('Open the document with its permissions password to change its security.');
    expect(disabledReason(restricted)).toBe('Not allowed by this document’s security settings.');
  });

  it('puts the reason on its own tooltip line', () => {
    expect(tooltip('Save', 'Ctrl+S', 'Open a document first')).toBe('Save (Ctrl+S)\nOpen a document first');
    expect(tooltip('Save', 'Ctrl+S', false)).toBe('Save (Ctrl+S)');
    expect(tooltip('Crop')).toBe('Crop');
  });
});
