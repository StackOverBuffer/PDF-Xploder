import {
  BookmarkPlus, ListTree, ListOrdered, FileText, FileType2, CaseSensitive, Replace, TextCursorInput, Combine, Unlink, ShieldCheck,
  Download, ArrowDownWideNarrow, TableOfContents, Trash2, ChevronUp, ChevronDown, Heading, Link2,
} from 'lucide-react';
import { useStore } from '../store/store';
import { useCan, useDeniedReason } from '../store/permissions';
import * as bc from '../store/bookmarkCommands';
import { useDialog } from './Dialogs';
import { Btn, Group, I, L, SidebarBtn, Stack } from './ribbonParts';
import { addBookmarkAt } from '../store/contentActions';
import { currentViewTarget } from '../store/viewActions';
import { useTextBox } from './TextBoxSelect';

/** The Bookmarks ("Lesezeichen") ribbon tab. */
export function BookmarksTab() {
  const show = useDialog((d) => d.show);
  const hasDoc = useStore((s) => !!s.pdf);
  const canModify = useCan('modify');
  const whyModify = useDeniedReason('modify');
  const canAssemble = useCan('assemble');
  const whyAssemble = useDeniedReason('assemble');
  const noEdit = !canModify;
  const canAnnotate = useCan('annotate');
  const whyAnnotate = useDeniedReason('annotate');
  return (
    <>
      <Group label="Bookmarks">
        <SidebarBtn tab="outline" icon={<ListTree size={L} />} label="Bookmarks" />
        <Btn icon={<BookmarkPlus size={L} />} label="Add" title="Add a bookmark for the current view" keys="Ctrl+Shift+B" disabled={noEdit} why={whyModify} onClick={() => {
          const s = useStore.getState();
          s.setSidebar('outline');
          addBookmarkAt(s.currentPage, currentViewTarget().y, useTextBox.getState().sel?.text.split('\n')[0] ?? '');
        }} />
        <Stack>
          <Btn size="small" icon={<ChevronUp size={I} />} label="Previous bookmark" keys="Alt+PgUp" disabled={!hasDoc} onClick={() => bc.goToBookmark(-1)} />
          <Btn size="small" icon={<ChevronDown size={I} />} label="Next bookmark" keys="Alt+PgDn" disabled={!hasDoc} onClick={() => bc.goToBookmark(1)} />
        </Stack>
      </Group>
      <Group label="Generate">
        <Btn icon={<Heading size={L} />} label="From page text" title="Generate bookmarks from headings" disabled={noEdit} why={whyModify} onClick={() => show('bmHeadings')} />
        <Btn icon={<TableOfContents size={L} />} label="From table of contents" disabled={noEdit} why={whyModify} onClick={() => show('bmToc')} />
        <Stack>
          <Btn size="small" icon={<ListOrdered size={I} />} label="Every nth page" disabled={noEdit} why={whyModify} onClick={() => show('bmEveryNth')} />
          <Btn size="small" icon={<FileText size={I} />} label="From text file" disabled={noEdit} why={whyModify} onClick={() => show('bmText')} />
        </Stack>
      </Group>
      <Group label="Titles">
        <Btn icon={<Replace size={L} />} label="Find and replace" disabled={noEdit} why={whyModify} onClick={() => show('bmReplace')} />
        <Stack>
          <Btn size="small" icon={<CaseSensitive size={I} />} label="Change case" disabled={noEdit} why={whyModify} onClick={() => show('bmCase')} />
          <Btn size="small" icon={<TextCursorInput size={I} />} label="Add text" disabled={noEdit} why={whyModify} onClick={() => show('bmAddText')} />
        </Stack>
      </Group>
      <Group label="Tools">
        <Btn icon={<ShieldCheck size={L} />} label="Validate" disabled={!hasDoc} onClick={() => show('bmValidate')} />
        <Stack>
          <Btn size="small" icon={<Combine size={I} />} label="Merge duplicates" disabled={noEdit} why={whyModify} onClick={bc.mergeDuplicates} />
          <Btn size="small" icon={<Unlink size={I} />} label="Remove actions" disabled={noEdit} why={whyModify} onClick={bc.removeActions} />
          <Btn size="small" icon={<Trash2 size={I} />} label="Delete all" disabled={noEdit} why={whyModify} onClick={bc.deleteAllBookmarks} />
        </Stack>
      </Group>
      <Group label="Links">
        <Btn icon={<Link2 size={L} />} label="From web addresses" title="Turn the web and e-mail addresses written in the text into clickable links" disabled={!canAnnotate} why={whyAnnotate} onClick={() => show('textLinks')} />
      </Group>
      <Group label="Pages">
        <Btn icon={<ListOrdered size={L} />} label="Build table of contents" disabled={!canAssemble} why={whyAssemble} onClick={() => show('bmBuildToc')} />
        <Btn icon={<ArrowDownWideNarrow size={L} />} label="Sort pages by bookmarks" disabled={!canAssemble} why={whyAssemble} onClick={bc.sortPagesByBookmarks} />
      </Group>
      <Group label="Export">
        <Stack>
          <Btn size="small" icon={<Download size={I} />} label="As text file" disabled={!hasDoc} onClick={() => bc.exportBookmarks('txt')} />
          <Btn size="small" icon={<FileType2 size={I} />} label="As HTML" disabled={!hasDoc} onClick={() => bc.exportBookmarks('html')} />
        </Stack>
      </Group>
    </>
  );
}
