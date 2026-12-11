import {
  Hand, TextSelect, Wrench, MousePointer2, Camera, ZoomIn, SquareDashedMousePointer, FilePlus2, FileInput, ImagePlus, ClipboardPaste,
  Trash2, FileX2, FileOutput, ArrowRightLeft, Combine, Split, Copy, Replace, Repeat2, Layers, Shrink, CopyCheck, ArrowDownUp, RotateCcw,
  RotateCw, RefreshCcw, Crop, ScanLine, Scaling, Frame, Droplets, Eraser, PaintBucket, PanelTop, Hash, ListOrdered, Files, Bookmark,
  FileStack, SquareSplitVertical, Shuffle, Columns2,
} from 'lucide-react';
import { useStore } from '../store/store';
import { useCan, useDeniedReason } from '../store/permissions';
import * as cmd from '../store/commands';
import * as oc from '../store/organizeCommands';
import { useDialog, type DialogName } from './Dialogs';
import { Btn, Group, I, L, Stack, ToolBtn, type MenuItem } from './ribbonParts';
import type { Tool } from '../lib/types';

const S = useStore.getState;
const M = 14; // menu icon size

/** The Organize ("Dokumentaufbau") ribbon tab, laid out like PDF-XChange Editor's. */
export function OrganizeTab() {
  const show = useDialog((d) => d.show);
  const tool = useStore((s) => s.tool);
  const hasDoc = useStore((s) => !!s.pdf);
  const canModify = useCan('modify');
  const whyModify = useDeniedReason('modify');
  const canAssemble = useCan('assemble');
  const whyAssemble = useDeniedReason('assemble');
  const canCopy = useCan('copy');
  const whyCopy = useDeniedReason('copy');
  const open = (d: DialogName, payload?: unknown) => () => show(d, payload);

  const toolItem = (t: Tool, label: string, icon: JSX.Element, hint?: string, disabled = !hasDoc): MenuItem => ({ label, icon, hint, disabled, checked: tool === t, onClick: () => S().setTool(t) });
  const otherTools: MenuItem[] = [
    toolItem('select', 'Edit comments', <MousePointer2 size={M} />, 'V'),
    toolItem('snapshot', 'Snapshot', <Camera size={M} />, 'G', !canCopy),
    toolItem('zoom', 'Zoom tool', <ZoomIn size={M} />),
    toolItem('content', 'Edit objects', <SquareDashedMousePointer size={M} />),
  ];
  const marks = (add: () => void, addLabel: string, remove: () => void, removeLabel: string): MenuItem[] => [
    { label: addLabel, onClick: add, disabled: !canModify, unavailable: whyModify ?? undefined },
    { label: removeLabel, icon: <Eraser size={M} />, onClick: remove, disabled: !canModify, unavailable: whyModify ?? undefined },
  ];

  return (
    <>
      <Group label="Tools">
        <Stack>
          <ToolBtn tool="hand" size="small" icon={<Hand size={I} />} label="Hand" keys="H" />
          <ToolBtn tool="selectText" size="small" icon={<TextSelect size={I} />} label="Select text" keys="X" />
          <Btn size="small" icon={<Wrench size={I} />} label="Other tools" active={['select', 'snapshot', 'zoom', 'content'].includes(tool)} disabled={!hasDoc} menu={otherTools} />
        </Stack>
      </Group>
      <Group label="Pages">
        <Btn icon={<FilePlus2 size={L} />} label="Insert" disabled={!canAssemble} why={whyAssemble} menu={[
          { label: 'Blank pages…', icon: <FilePlus2 size={M} />, onClick: open('orgInsertBlank') },
          { label: 'Pages from file…', icon: <FileInput size={M} />, onClick: open('orgInsertFile') },
          { label: 'Images as pages…', icon: <ImagePlus size={M} />, onClick: open('orgImagePages') },
          { label: 'Page from clipboard image', icon: <ClipboardPaste size={M} />, onClick: () => oc.insertClipboardImage() },
        ]} />
        <Btn icon={<Trash2 size={L} />} label="Delete" disabled={!canAssemble} why={whyAssemble} onClick={open('orgDelete')} menu={[
          { label: 'Delete pages…', icon: <Trash2 size={M} />, onClick: open('orgDelete') },
          { label: 'Delete blank pages', icon: <FileX2 size={M} />, onClick: oc.deleteBlankPages },
        ]} />
        <Btn icon={<FileOutput size={L} />} label="Extract pages" disabled={!canCopy} why={whyCopy} onClick={open('orgExtract')} />
        <Btn icon={<ArrowRightLeft size={L} />} label="Move pages" disabled={!canAssemble} why={whyAssemble} onClick={open('orgMove')} />
        <Stack>
          <Btn size="small" icon={<Combine size={I} />} label="Merge files" title="Insert all pages of other PDF files into this document" disabled={!canAssemble} why={whyAssemble} onClick={open('orgMerge')} />
          <Btn size="small" icon={<Split size={I} />} label="Split document" title="Save parts of this document as separate PDF files" disabled={!canCopy} why={whyCopy} menu={[
            { label: 'By number of pages…', icon: <FileStack size={M} />, onClick: open('orgSplit', 'pages') },
            { label: 'Into single pages…', icon: <Files size={M} />, onClick: open('orgSplit', 'single') },
            { label: 'By page ranges…', icon: <SquareSplitVertical size={M} />, onClick: open('orgSplit', 'ranges') },
            { label: 'By bookmarks…', icon: <Bookmark size={M} />, onClick: open('orgSplit', 'bookmarks') },
            { label: 'By file size…', onClick: open('orgSplit', 'size') },
          ]} />
          <Btn size="small" icon={<Copy size={I} />} label="Duplicate pages" title="Insert copies of the selected pages" disabled={!canAssemble} why={whyAssemble} onClick={open('orgDuplicate')} />
        </Stack>
        <Stack>
          <Btn size="small" icon={<Replace size={I} />} label="Replace pages" title="Replace pages with pages from another PDF file" disabled={!canAssemble} why={whyAssemble} onClick={open('orgReplace')} />
          <Btn size="small" icon={<Repeat2 size={I} />} label="Swap pages" title="Swap the places of two pages or groups of pages" disabled={!canAssemble} why={whyAssemble} onClick={open('orgSwap')} />
          <Btn size="small" icon={<Shuffle size={I} />} label="Interleave pages" title="Combine this document page by page, alternately, with another PDF file, e.g. separately scanned front and back sides" disabled={!canAssemble} why={whyAssemble} onClick={open('orgInterleave')} />
          <Btn size="small" icon={<Layers size={I} />} label="Overlay pages" title="Place the pages of another PDF file in front of or behind the pages, e.g. a letterhead" disabled={!canModify} why={whyModify} onClick={open('orgOverlay')} />
        </Stack>
        <Stack>
          <Btn size="small" icon={<Shrink size={I} />} label="Normalize pages" title="Tidy up page geometry: page boxes, page rotation and, optionally, one common page size" disabled={!canModify} why={whyModify} onClick={open('orgNormalize')} />
          <Btn size="small" icon={<CopyCheck size={I} />} label="Find duplicates" title="Find identical or similar-looking pages and delete them if you like" disabled={!hasDoc} onClick={open('orgFindDuplicates')} />
          <Btn size="small" icon={<ArrowDownUp size={I} />} label="Reverse page order" title="Reverse the order of the selected pages (or of all pages)" disabled={!canAssemble} why={whyAssemble} onClick={() => oc.reversePages(S().selectedPages)} />
        </Stack>
      </Group>
      <Group label="Page shape">
        <Btn icon={<RotateCw size={L} />} label="Rotate" disabled={!canAssemble} why={whyAssemble} onClick={open('orgRotate')} menu={[
          { label: 'Rotate left', icon: <RotateCcw size={M} />, onClick: () => cmd.rotate(-90) },
          { label: 'Rotate right', icon: <RotateCw size={M} />, onClick: () => cmd.rotate(90) },
          { label: 'Rotate 180°', icon: <RefreshCcw size={M} />, onClick: () => cmd.rotate(180) },
          null,
          { label: 'Rotate pages…', onClick: open('orgRotate') },
          { label: 'Rotate by any angle…', onClick: open('turnPages'), disabled: !canModify, unavailable: whyModify ?? undefined },
        ]} />
        <Btn icon={<Crop size={L} />} label="Crop" disabled={!canModify} why={whyModify} onClick={open('orgCrop')} menu={[
          { label: 'Crop pages…', icon: <Crop size={M} />, onClick: open('orgCrop') },
          { label: 'Remove white margins…', icon: <ScanLine size={M} />, onClick: open('orgAutoCrop') },
        ]} />
        <Stack>
          <Btn size="small" icon={<Scaling size={I} />} label="Resize pages" disabled={!canModify} why={whyModify} onClick={open('orgResize')} />
          <Btn size="small" icon={<Frame size={I} />} label="Margins" title="Add page margins" disabled={!canModify} why={whyModify} onClick={open('orgMargins')} />
          <Btn size="small" icon={<Columns2 size={I} />} label="Divide pages" title="Cut pages into parts, such as the two pages of a scanned spread" disabled={!canAssemble} why={whyAssemble} onClick={open('orgDivide')} />
        </Stack>
      </Group>
      <Group label="Page marks">
        <Btn icon={<Droplets size={L} />} label="Watermark" disabled={!canModify} why={whyModify} onClick={open('orgWatermark')}
          menu={marks(open('orgWatermark'), 'Add watermark…', () => oc.removeMarks(['Watermark']), 'Remove watermarks')} />
        <Btn icon={<PaintBucket size={L} />} label="Background" disabled={!canModify} why={whyModify} onClick={open('orgBackground')}
          menu={marks(open('orgBackground'), 'Add background…', () => oc.removeMarks(['Background']), 'Remove backgrounds')} />
        <Btn icon={<PanelTop size={L} />} label="Headers & footers" disabled={!canModify} why={whyModify} onClick={open('orgHeaderFooter')}
          menu={marks(open('orgHeaderFooter'), 'Add headers & footers…', () => oc.removeMarks(['Header', 'Footer']), 'Remove headers & footers')} />
        <Btn icon={<Hash size={L} />} label="Bates numbering" disabled={!canModify} why={whyModify} onClick={open('orgBates')}
          menu={marks(open('orgBates'), 'Add Bates numbering…', () => oc.removeMarks(['BatesN']), 'Remove Bates numbering')} />
        <Btn icon={<ListOrdered size={L} />} label="Number pages" title="Page labels: the page numbers viewers show" disabled={!canModify} why={whyModify} onClick={open('orgPageLabels')} />
      </Group>
    </>
  );
}
