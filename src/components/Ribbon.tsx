import { createElement, lazy, Suspense, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import {
  MonitorDown, Globe, QrCode, Ruler, LandPlot, Scale, FileSpreadsheet, History, Archive, ArchiveRestore, FileText, Trash2, Replace, SearchCheck, FilePlus, FolderOpen, Save, SaveAll, Printer, Image as ImageIcon, Info, X, Undo2, Redo2, Hand, MousePointer2,
  ZoomIn, ZoomOut, MoveHorizontal, Maximize, Highlighter, Underline, Strikethrough, Pencil, Square, Circle, Minus, Check, CalendarDays, PenLine,
  MoveUpRight, Type, StickyNote, Stamp, MessageSquare, Layers, Layers2, RotateCcw, RotateCw,
  ImagePlus, ListOrdered, Signature, FormInput, EraserIcon, ShieldCheck, Pentagon, Spline, Cloud,
  Lock, LockOpen, PencilLine, ListChecks, SquareDashedMousePointer, TypeOutline, PencilRuler, TextCursorInput, SquareCheck,
  CircleDot, ChevronDownSquare, List, KeyRound, FileSignature, FileKey2, PanelLeft, PanelRight, Keyboard, Search, ListTree,
  LayoutGrid, ChevronDown, TextSelect, Camera, Clipboard, ClipboardCopy, ClipboardPaste, Bookmark, Paperclip, SquarePlus,
  MessageSquareText, MessageSquareOff, File as FileIcon, GalleryVertical, BookOpen, BookOpenText, Book, Columns2,
  Code, Settings, Sun, Moon, SunMoon, ChevronsRight, BoxSelect, Share2, Accessibility, Volume2, VolumeX, Contrast, Scan, Languages, FileImage, ChevronUp, ScanText, FileArchive, Wrench, Frame,
  Images, SprayCan, ScanEye, Blend, SpellCheck, Files, Fullscreen, ChevronsDown, FileInput, FileOutput, GitCompareArrows, ChartColumn, FileType,
  Grid3x3, Magnet, Eraser, MessageSquareQuote, SquareDashed, UserRound,
} from 'lucide-react';
import { undoStepNames, useStore } from '../store/store';
import { useTabNumbers } from '../store/tabOrderView';
import { setAllPopups } from '../store/popups';
import { setSplit, usePanes } from '../store/panes';
import { isFacing } from '../lib/viewLayout';
import { useCan, useDeniedReason } from '../store/permissions';
import * as cmd from '../store/commands';
import { newFromImages } from '../store/drop';
import * as extra from '../store/extras';
import { selectContent, type ContentFilter } from '../store/content';
import { useDialog } from './Dialogs';
import { STAMPS } from '../lib/fillSign';
import { goToHit, openSearch } from './SearchPanel';
import { customStamps, deleteCustomStamp, placeCustomStamp, usePendingStamp } from '../store/contentActions';
import { formatDate, tf, tooltip, tr, useLang, useT } from '../lib/i18n';
import { installApp, usePwa } from '../lib/pwa';
import { CommandSearch } from './CommandSearch';
import { exportMeasurementsCsv } from '../store/measureCommands';
import { clearGuides, toggleGrid, toggleRulers, toggleSnap, useGuides, useLayoutAids } from '../store/layoutAids';
import { gridMenu } from './GuideLayer';
import { forgetRecent, setSessionEnabled, useSession, type RecentFile } from '../store/session';
import { Menu, rectAnchor } from './Menu';
import { setTheme, useTheme } from '../lib/theme';
import { ask } from '../lib/ask';
import { Btn, Group, I, L, Row, SidebarBtn, Stack, ToolBtn, ZoomBox, useToolState, type MenuItem } from './ribbonParts';
import type { Tool } from '../lib/types';
import { setPrefs, usePrefs } from '../lib/prefs';
import { toggleAutoscroll, toggleFullScreen, useReading } from '../store/reading';
import { SOURCE_URL } from '../lib/project';
import { tablistTarget } from '../lib/tablistKeys';

/**
 * A ribbon tab that loads when first opened, to keep the start-up code small. Once loaded
 * (preload), it renders at once instead of suspending: the command search draws every tab
 * off-screen to list their commands, and a tab still loading would list none.
 */
function lazyTab(load: () => Promise<ComponentType>) {
  let loaded: ComponentType | undefined;
  const preload = () => (loaded ? Promise.resolve(loaded) : load().then((c) => (loaded = c)));
  const Lazy = lazy(() => preload().then((c) => ({ default: c })));
  const Tab = () => createElement(loaded ?? Lazy);
  return { Tab, preload };
}
const organize = lazyTab(() => import('./OrganizeTab').then((m) => m.OrganizeTab));
const bookmarks = lazyTab(() => import('./BookmarksTab').then((m) => m.BookmarksTab));
const OrganizeTab = organize.Tab;
const BookmarksTab = bookmarks.Tab;
/** Loads the tabs that load on first use, so that all of them can be drawn at once. */
export const preloadRibbonTabs = () => Promise.all([organize.preload(), bookmarks.preload()]);

// Greyscale and image extraction (with the image codecs they share with Compress) load on first use.
const cleanup = {
  extractAllImages: () => import('../store/cleanupCommands').then((m) => m.extractAllImages()),
  greyscale: () => import('../store/cleanupCommands').then((m) => m.greyscale()),
};

export type TabName = 'File' | 'Home' | 'View' | 'Comment' | 'Protect' | 'Form' | 'Organize' | 'Convert' | 'Share' | 'Review' | 'Accessibility' | 'Bookmarks' | 'Help';
export const TABS: TabName[] = ['File', 'Home', 'View', 'Comment', 'Protect', 'Form', 'Organize', 'Convert', 'Share', 'Review', 'Accessibility', 'Bookmarks', 'Help'];

const S = useStore.getState;


export function Ribbon({ showProps, toggleProps }: { showProps: boolean; toggleProps: () => void }) {
  const t = useT();
  const lang = useLang((l) => l.lang);
  // The last tab used comes back at the next start (File is a place to pass through).
  const [tab, setTabState] = useState<TabName>(() => {
    const last = usePrefs.getState().ribbonTab as TabName;
    return TABS.includes(last) && last !== 'File' ? last : 'Home';
  });
  const setTab = (n: TabName) => {
    setTabState(n);
    if (n !== 'File') setPrefs({ ribbonTab: n });
  };
  // Like PDF-XChange, squeeze the ribbon when the window is too narrow: first tighter buttons,
  // then small buttons lose their labels group by group, from the right, then whole groups
  // fold up into one button each, from the right.
  const bodyRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    const fits = () => el.scrollWidth <= el.clientWidth + 1;
    const fit = () => {
      const groups = [...el.querySelectorAll<HTMLElement>(':scope > .rgroup')];
      el.dataset.compact = '0';
      groups.forEach((g) => {
        delete g.dataset.icons;
        delete g.dataset.collapsed;
      });
      if (fits()) return;
      el.dataset.compact = '1';
      const fromRight = groups.reverse();
      for (const g of fromRight) {
        if (fits()) return;
        if (g.querySelector('.rbtn.size-small .rlabel')) g.dataset.icons = '';
      }
      for (const g of fromRight) {
        if (fits()) return;
        // Folding a group of one or two buttons gains nothing.
        if (g.querySelector<HTMLElement>('.rgroup-items')!.offsetWidth > 90) g.dataset.collapsed = '';
      }
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    // Organize and Bookmarks load lazily: fit again once their groups are in.
    const mo = new MutationObserver(fit);
    mo.observe(el, { childList: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, [tab, lang]);
  // Tabs that do not fit are reachable from a list at the end of the row.
  const tabsRef = useRef<HTMLElement>(null);
  const [tabsOver, setTabsOver] = useState(false);
  const [tabList, setTabList] = useState<DOMRect | null>(null);
  useLayoutEffect(() => {
    const el = tabsRef.current;
    if (!el) return;
    const check = () => setTabsOver(el.scrollWidth > el.clientWidth + 1);
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    return () => ro.disconnect();
  }, [lang]);
  const showTab = (n: TabName) => {
    setTab(n);
    tabsRef.current?.querySelector(`[data-tab="${n}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };
  const hasDoc = useStore((s) => !!s.pdf);
  const editable = useStore((s) => s.editable);
  const canUndo = useStore((s) => s.past.length > 0);
  const canRedo = useStore((s) => s.future.length > 0);
  const fileName = useStore((s) => s.fileName);
  const dirty = useStore((s) => s.dirty);
  const noDoc = !hasDoc;
  const canPrint = useCan('print');
  const whyPrint = useDeniedReason('print');

  return (
    <header className="ribbon">
      <div className="titlebar">
        <div className="brand">PDF-Xploder</div>
        {import.meta.env.VITE_APP_CHANNEL === 'dev' && (
          <span className="channel-badge" title={t('Development version, built from the dev branch')}>DEV</span>
        )}
        <div className="quick">
          <button title={tooltip(t('Open'), 'Ctrl+O')} onClick={cmd.openFromDialog}><FolderOpen size={16} /></button>
          <button title={tooltip(t('Save'), 'Ctrl+S', noDoc && t('Open a document first'))} disabled={noDoc} onClick={cmd.save}><Save size={16} /></button>
          <button title={tooltip(t('Print'), 'Ctrl+P', whyPrint)} disabled={!canPrint} onClick={cmd.print}><Printer size={16} /></button>
          <button title={tooltip(t('Undo'), 'Ctrl+Z', !canUndo && t(noDoc ? 'Open a document first' : 'Nothing to undo'))} disabled={!canUndo} onClick={() => S().run('Undoing…', () => S().undo())}><Undo2 size={16} /></button>
          <UndoHistory disabled={!canUndo} />
          <button title={tooltip(t('Redo'), 'Ctrl+Y', !canRedo && t(noDoc ? 'Open a document first' : 'Nothing to redo'))} disabled={!canRedo} onClick={() => S().run('Redoing…', () => S().redo())}><Redo2 size={16} /></button>
        </div>
        <div className="doc-title">{fileName ? `${fileName}${dirty ? ' •' : ''}` : ''}{hasDoc && !editable ? ' (read-only)' : ''}</div>
      </div>
      <div className="tabs-bar">
        <nav
          ref={tabsRef}
          className="tabs-row"
          role="tablist"
          aria-label={t('Ribbon')}
          // Too narrow for all tabs: the mouse wheel scrolls them sideways.
          onWheel={(e) => {
            const el = e.currentTarget;
            if (el.scrollWidth > el.clientWidth && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY;
          }}
        >
          {TABS.map((n) => (
            <button
              key={n}
              id={`rtab-${n}`}
              data-tab={n}
              role="tab"
              aria-selected={tab === n}
              aria-controls="ribbon-panel"
              // Tab reaches the active tab only; the arrow keys move between tabs.
              tabIndex={tab === n ? 0 : -1}
              className={`rtab ${tab === n ? 'active' : ''} ${n === 'File' ? 'file' : ''}`}
              onClick={() => showTab(n)}
              onKeyDown={(e) => {
                if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
                const to = tablistTarget(e.key, TABS.indexOf(n), TABS.length);
                if (to === null) return;
                e.preventDefault();
                showTab(TABS[to]);
                tabsRef.current?.querySelector<HTMLElement>(`[data-tab="${TABS[to]}"]`)?.focus();
              }}
            >
              {t(n)}
            </button>
          ))}
        </nav>
        {tabsOver && (
          <button className="rtab-more" title={t('All tabs')} aria-label={t('All tabs')} aria-haspopup="menu" onClick={(e) => setTabList(tabList ? null : e.currentTarget.getBoundingClientRect())}>
            <ChevronsRight size={14} />
          </button>
        )}
        {tabList && <Menu anchor={rectAnchor(tabList)} items={TABS.map((n) => ({ label: n, checked: tab === n, onClick: () => showTab(n) }))} onClose={() => setTabList(null)} />}
        <CommandSearch showProps={showProps} toggleProps={toggleProps} />
      </div>
      <div className="rbody" id="ribbon-panel" role="tabpanel" aria-labelledby={`rtab-${tab}`} ref={bodyRef}>
        <RibbonTab tab={tab} showProps={showProps} toggleProps={toggleProps} />
      </div>
    </header>
  );
}

/** The recent files as menu entries. */
export function recentMenu(recent: RecentFile[]): MenuItem[] {
  if (!recent.length) return [{ label: 'No recent files', disabled: true }];
  return [
    ...recent.map((r): MenuItem => ({ label: r.name, value: '', hint: formatDate(r.openedAt), icon: <FileText size={14} />, onClick: () => cmd.openRecent(r) })),
    null,
    { label: 'Clear list', icon: <Trash2 size={14} />, onClick: () => forgetRecent() },
  ];
}

export interface RibbonTabProps {
  tab: TabName;
  showProps: boolean;
  toggleProps: () => void;
}

/** The buttons of one ribbon tab. Also rendered off-screen by the command search to list every command. */
export function RibbonTab({ tab, showProps, toggleProps }: RibbonTabProps) {
  const lang = useLang((l) => l.lang);
  const setLang = useLang((l) => l.setLang);
  const hasDoc = useStore((s) => !!s.pdf);
  const scale = useStore((s) => s.scale);
  const fit = useStore((s) => s.fit);
  const tool = useStore((s) => s.tool);
  const stampLabel = useStore((s) => s.styles.stamp.stampLabel);
  const lock = useStore((s) => !!s.lock);
  const hits = useStore((s) => s.search.hits.length);
  const hitIndex = useStore((s) => s.search.index);
  const show = useDialog((d) => d.show);
  const reading = extra.useExtras((x) => x.reading);
  const invert = extra.useExtras((x) => x.invert);
  const showText = extra.useExtras((x) => x.showText);
  const theme = useTheme((x) => x.theme);
  const pageLayout = usePrefs((p) => p.pageLayout);
  const coverPage = usePrefs((p) => p.coverPage);
  const split = usePanes((p) => p.split);
  const fullScreen = useReading((r) => r.full);
  const aids = { rulers: useLayoutAids((a) => a.rulers), grid: useLayoutAids((a) => a.grid), snap: useLayoutAids((a) => a.snap) };
  const guides = useGuides();
  const guideCount = guides.x.length + guides.y.length;
  const autoscroll = useReading((r) => r.auto);
  const noDoc = !hasDoc;
  const installPrompt = usePwa((p) => !!p.prompt);
  const measureScale = useStore((s) => s.measureScale);
  const recent = useSession((x) => x.recent);
  const sessionOn = useSession((x) => x.enabled);
  const installed = usePwa((p) => p.installed);
  const canModify = useCan('modify');
  const whyModify = useDeniedReason('modify');
  // A damaged file opens read-only: Repair is what makes it editable again.
  const canRepair = useStore((s) => !!s.pdf && (!s.editable || canModify));
  const canAssemble = useCan('assemble');
  const whyAssemble = useDeniedReason('assemble');
  const canCopy = useCan('copy');
  const whyCopy = useDeniedReason('copy');
  const canPrint = useCan('print');
  const whyPrint = useDeniedReason('print');
  const canAnnotate = useCan('annotate');
  const whyAnnotate = useDeniedReason('annotate');
  const canSign = useCan('fillForms');
  const whySign = useDeniedReason('fillForms');
  const canDesign = useCan('designForms');
  const whyDesign = useDeniedReason('designForms');
  const formDesign = useStore((s) => s.formDesign);
  const contentFilter = useStore((s) => s.contentFilter);
  const highlightFields = useStore((s) => s.highlightFields);

  const editObjects = (f: ContentFilter) => {
    useStore.setState({ contentFilter: f, contentSelection: null });
    S().setTool('content');
  };
  const contentTool = tool === 'content';
  const objectMenu: MenuItem[] = [
    { label: 'All objects', icon: <SquareDashedMousePointer size={14} />, checked: contentTool && contentFilter === 'all', onClick: () => editObjects('all') },
    { label: 'Text objects', icon: <Type size={14} />, checked: contentTool && contentFilter === 'text', onClick: () => editObjects('text') },
    { label: 'Image objects', icon: <ImageIcon size={14} />, checked: contentTool && contentFilter === 'image', onClick: () => editObjects('image') },
    { label: 'Shape objects', icon: <Square size={14} />, checked: contentTool && contentFilter === 'shape', onClick: () => editObjects('shape') },
  ];
  const addMenu: MenuItem[] = [
    { label: 'Text', icon: <TypeOutline size={14} />, disabled: !canModify, unavailable: whyModify ?? undefined, onClick: () => S().setTool('contentText') },
    { label: 'Image', icon: <ImagePlus size={14} />, disabled: !canModify, unavailable: whyModify ?? undefined, onClick: cmd.addContentImage },
    null,
    { label: 'Rectangle', icon: <Square size={14} />, disabled: !canModify, unavailable: whyModify ?? undefined, onClick: () => S().setTool('contentRect') },
    { label: 'Ellipse', icon: <Circle size={14} />, disabled: !canModify, unavailable: whyModify ?? undefined, onClick: () => S().setTool('contentEllipse') },
    { label: 'Line', icon: <Minus size={14} />, disabled: !canModify, unavailable: whyModify ?? undefined, onClick: () => S().setTool('contentLine') },
  ];
  const selectMenu: MenuItem[] = [
    { label: 'Select all', icon: <BoxSelect size={14} />, hint: 'Ctrl+A', onClick: () => selectContent('all') },
    { label: 'Invert selection', onClick: () => selectContent('invert') },
    { label: 'Select none', hint: 'Esc', onClick: () => selectContent('none') },
  ];

  return (
    <>
    {tab === 'File' && (
      <>
        <Group label="Document">
          <Btn icon={<FilePlus size={L} />} label="New" onClick={cmd.newDocument} menu={[
            { label: 'Blank document', icon: <FilePlus size={14} />, onClick: cmd.newDocument },
            { label: 'From Markdown or text file…', icon: <FileText size={14} />, onClick: cmd.newFromTextFiles },
            { label: 'From images…', icon: <ImagePlus size={14} />, onClick: newFromImages },
          ]} />
          <Btn icon={<FolderOpen size={L} />} label="Open" onClick={cmd.openFromDialog} menu={[
            { label: 'Open file…', icon: <FolderOpen size={14} />, hint: 'Ctrl+O', onClick: cmd.openFromDialog },
            { label: 'Open from web address…', icon: <Globe size={14} />, onClick: () => show('openUrl') },
          ]} />
          <Btn icon={<Save size={L} />} label="Save" disabled={noDoc} onClick={cmd.save} />
          <Btn icon={<SaveAll size={L} />} label="Save as" disabled={noDoc} onClick={cmd.saveAs} />
          <Btn icon={<X size={L} />} label="Close" disabled={noDoc} onClick={() => S().closeTab(S().activeTab)} />
        </Group>
        <Group label="Session">
          <Btn icon={<History size={L} />} label="Recent" menu={() => recentMenu(recent)} />
          <Btn
            icon={<ArchiveRestore size={L} />}
            label="Remember documents"
            active={sessionOn}
            title="Keep the open documents, with unsaved changes, in this browser and reopen them at the next start (password-protected documents are not kept)"
            onClick={() => setSessionEnabled(!sessionOn)}
          />
        </Group>
        <Group label="Output">
          <Btn icon={<Printer size={L} />} label="Print" disabled={!canPrint} why={whyPrint} onClick={cmd.print} />
          <Btn icon={<Share2 size={L} />} label="Share file" disabled={noDoc} onClick={extra.shareFile} />
          <Btn icon={<FileArchive size={L} />} label="Compress" title="Make the file smaller: recompress images, remove unused objects" disabled={!canModify} why={whyModify} onClick={() => show('optimize')} />
          <Btn icon={<Wrench size={L} />} label="Repair" title="Rebuild a damaged file’s index and recover what it still holds" disabled={!canRepair} why={whyModify} onClick={() => show('repair')} />
          <Btn icon={<Files size={L} />} label="Batch" title="Process many PDF files at once: OCR, compress, watermark, Bates numbers" onClick={() => show('batch')} />
        </Group>
        <Group label="Info">
          <Btn icon={<Info size={L} />} label="Document properties" disabled={noDoc} onClick={() => show('metadata')} />
          <Btn icon={<ChartColumn size={L} />} label="Statistics" title="Count the words, characters, pages and images of the document or of selected text" disabled={noDoc} onClick={() => show('statistics')} />
          <Btn icon={<Settings size={L} />} label="Preferences" title="Theme, language, zoom when opening, author name…" onClick={() => show('preferences')} />
        </Group>
        {!installed && (
          <Group label="App">
            <Btn
              icon={<MonitorDown size={L} />}
              label="Install app"
              disabled={!installPrompt}
              title={installPrompt ? 'Own window, works offline and opens PDFs from your computer' : undefined}
              why="Your browser does not offer installation here (Chrome and Edge do; on other browsers use “Add to Home Screen” or similar)"
              onClick={() => installApp()}
            />
          </Group>
        )}
      </>
    )}
    {tab === 'Home' && (
      <>
        <Group label="Tools">
          <ToolBtn tool="hand" icon={<Hand size={L} />} label="Hand" keys="H" />
          <ToolBtn tool="selectText" icon={<TextSelect size={L} />} label="Select text" keys="X" title="Drag a box to select text. On a scan the text in the box is recognised (OCR) and copied; hold Alt to recognise any area." />
          <ToolBtn tool="select" icon={<MousePointer2 size={L} />} label="Edit comments" keys="V" />
          <Stack>
            <ToolBtn tool="snapshot" size="small" icon={<Camera size={I} />} label="Snapshot" keys="G" menu={[
              { label: 'Snapshot tool', icon: <Camera size={14} />, hint: 'G', disabled: !canCopy, unavailable: whyCopy ?? undefined, onClick: () => S().setTool('snapshot') },
              { label: 'Copy page as image', icon: <ClipboardCopy size={14} />, disabled: !canCopy, unavailable: whyCopy ?? undefined, onClick: () => extra.copyPageImage() },
              { label: 'Save page as image', icon: <FileImage size={14} />, disabled: !canCopy, unavailable: whyCopy ?? undefined, onClick: () => show('exportImage') },
            ]} />
            <Btn size="small" icon={<Clipboard size={I} />} label="Clipboard" disabled={noDoc} menu={[
              { label: 'Copy selected text', icon: <ClipboardCopy size={14} />, hint: 'Ctrl+C', disabled: !canCopy, unavailable: whyCopy ?? undefined, onClick: extra.copySelectedText },
              { label: 'Copy page as image', icon: <ImageIcon size={14} />, disabled: !canCopy, unavailable: whyCopy ?? undefined, onClick: () => extra.copyPageImage() },
              null,
              { label: 'Paste image as comment', icon: <ClipboardPaste size={14} />, hint: 'Ctrl+V', disabled: !canAnnotate, unavailable: whyAnnotate ?? undefined, onClick: extra.pasteImage },
            ]} />
            <Btn size="small" icon={<Search size={I} />} label="Find" disabled={noDoc} menu={[
              { label: 'Find…', icon: <Search size={14} />, hint: 'Ctrl+F', onClick: () => openSearch('find') },
              { label: 'Find and replace…', icon: <Replace size={14} />, disabled: !canModify, unavailable: whyModify ?? undefined, onClick: () => openSearch('replace') },
              { label: 'Next result', icon: <ChevronDown size={14} />, disabled: !hits, unavailable: hits ? undefined : 'Search for something first', onClick: () => goToHit(hitIndex + 1) },
              { label: 'Previous result', icon: <ChevronUp size={14} />, disabled: !hits, unavailable: hits ? undefined : 'Search for something first', onClick: () => goToHit(hitIndex - 1) },
            ]} />
          </Stack>
        </Group>
        <Group label="View">
          <Stack>
            <Row>
              <Btn size="icon" icon={<ZoomOut size={I} />} label="Zoom out" keys="Ctrl −" disabled={noDoc} onClick={() => S().setScale(scale / 1.2)} />
              <ZoomBox />
              <Btn size="icon" icon={<ZoomIn size={I} />} label="Zoom in" keys="Ctrl +" disabled={noDoc} onClick={() => S().setScale(scale * 1.2)} />
            </Row>
            <Row>
              <Btn size="icon" icon={<span className="one-to-one">1:1</span>} label="Actual size" active={!fit && Math.abs(scale - 1) < 0.001} disabled={noDoc} onClick={() => S().setScale(1)} />
              <Btn size="icon" icon={<Maximize size={I} />} label="Fit page" active={fit === 'page'} disabled={noDoc} onClick={() => S().setScale(scale, 'page')} />
              <Btn size="icon" icon={<MoveHorizontal size={I} />} label="Fit width" keys="Ctrl+0" active={fit === 'width'} disabled={noDoc} onClick={() => S().setScale(scale, 'width')} />
              <Btn size="icon" icon={<RotateCcw size={I} />} label="Rotate view left" disabled={noDoc} onClick={() => S().rotateView(-90)} />
              <Btn size="icon" icon={<RotateCw size={I} />} label="Rotate view right" disabled={noDoc} onClick={() => S().rotateView(90)} />
            </Row>
            <Row>
              <SidebarBtn size="icon" tab="outline" icon={<Bookmark size={I} />} label="Bookmarks" />
              <SidebarBtn size="icon" tab="pages" icon={<LayoutGrid size={I} />} label="Thumbnails" />
              <SidebarBtn size="icon" tab="comments" icon={<MessageSquare size={I} />} label="Comments" />
              <SidebarBtn size="icon" tab="attachments" icon={<Paperclip size={I} />} label="Attachments" />
              <SidebarBtn size="icon" tab="forms" icon={<FormInput size={I} />} label="Form fields" />
            </Row>
          </Stack>
        </Group>
        <Group label="Objects">
          <Btn icon={<Type size={L} />} label="Edit text" active={contentTool && contentFilter === 'text'} disabled={noDoc} onClick={() => editObjects('text')} />
          <Btn icon={<SquareDashedMousePointer size={L} />} label="Edit objects" active={contentTool && contentFilter !== 'text'} disabled={noDoc} onClick={() => editObjects(contentFilter === 'text' ? 'all' : contentFilter)} menu={objectMenu} />
          <Btn icon={<SquarePlus size={L} />} label="Add" active={tool === 'contentText' || tool === 'contentRect' || tool === 'contentEllipse' || tool === 'contentLine'} disabled={!canModify} why={whyModify} menu={addMenu} />
          <Btn icon={<BoxSelect size={L} />} label="Select" disabled={noDoc} menu={selectMenu} />
        </Group>
        <Group label="Proofing">
          <SidebarBtn tab="spelling" icon={<SpellCheck size={L} />} label="Spelling" keys="F7" title="Check the spelling of the page text and the comments" />
        </Group>
      </>
    )}
    {tab === 'View' && (
      <>
        <Group label="Panes">
          <SidebarBtn tab="pages" icon={<LayoutGrid size={L} />} label="Thumbnails" />
          <SidebarBtn tab="outline" icon={<ListTree size={L} />} label="Bookmarks" />
          <SidebarBtn tab="comments" icon={<MessageSquare size={L} />} label="Comments" />
          <SidebarBtn tab="attachments" icon={<Paperclip size={L} />} label="Attachments" />
          <SidebarBtn tab="layers" icon={<Layers2 size={L} />} label="Layers" />
          <SidebarBtn tab="search" icon={<Search size={L} />} label="Search" />
          <SidebarBtn tab="spelling" icon={<SpellCheck size={L} />} label="Spelling" />
          <Stack>
            <Btn size="small" icon={<PanelLeft size={I} />} label="Sidebar" disabled={noDoc} onClick={() => S().setSidebar(S().sidebar ? null : 'pages')} />
            <Btn size="small" icon={<PanelRight size={I} />} label="Properties" active={showProps} onClick={toggleProps} />
          </Stack>
        </Group>
        <Group label="Zoom">
          <Stack>
            <Row>
              <Btn size="icon" icon={<ZoomOut size={I} />} label="Zoom out" disabled={noDoc} onClick={() => S().setScale(scale / 1.2)} />
              <ZoomBox />
              <Btn size="icon" icon={<ZoomIn size={I} />} label="Zoom in" disabled={noDoc} onClick={() => S().setScale(scale * 1.2)} />
            </Row>
            <Btn size="small" icon={<Maximize size={I} />} label="Fit page" active={fit === 'page'} disabled={noDoc} onClick={() => S().setScale(scale, 'page')} />
            <Btn size="small" icon={<MoveHorizontal size={I} />} label="Fit width" active={fit === 'width'} disabled={noDoc} onClick={() => S().setScale(scale, 'width')} />
          </Stack>
        </Group>
        <Group label="Page layout">
          <Btn icon={<FileIcon size={L} />} label="Single page" title="One page at a time; the wheel turns the page at its end" active={pageLayout === 'single'} disabled={noDoc} onClick={() => setPrefs({ pageLayout: 'single' })} />
          <Btn icon={<GalleryVertical size={L} />} label="Continuous" title="All pages one below the other" active={pageLayout === 'continuous'} disabled={noDoc} onClick={() => setPrefs({ pageLayout: 'continuous' })} />
          <Stack>
            <Btn size="small" icon={<BookOpen size={I} />} label="Facing" title="Two pages side by side, one spread at a time" active={pageLayout === 'facing'} disabled={noDoc} onClick={() => setPrefs({ pageLayout: 'facing' })} />
            <Btn size="small" icon={<BookOpenText size={I} />} label="Continuous facing" title="Two pages side by side, all spreads one below the other" active={pageLayout === 'continuousFacing'} disabled={noDoc} onClick={() => setPrefs({ pageLayout: 'continuousFacing' })} />
            <Btn size="small" icon={<Book size={I} />} label="Cover page" title="In the facing layouts, show the first page on its own, as a book's cover" active={coverPage} disabled={noDoc || !isFacing(pageLayout)} why={noDoc ? null : 'Only in the facing layouts'} onClick={() => setPrefs({ coverPage: !coverPage })} />
          </Stack>
          <Btn icon={<Columns2 size={L} />} label="Split view" title="The document in two panes, each with its own zoom and position" active={split !== 'none'} disabled={noDoc} menu={[
            { label: 'No split', checked: split === 'none', onClick: () => setSplit('none') },
            { label: 'Side by side', checked: split === 'sideBySide', onClick: () => setSplit('sideBySide') },
            { label: 'One above the other', checked: split === 'stacked', onClick: () => setSplit('stacked') },
          ]} />
        </Group>
        <Group label="Rotate">
          <Btn icon={<RotateCcw size={L} />} label="Rotate view left" disabled={noDoc} onClick={() => S().rotateView(-90)} />
          <Btn icon={<RotateCw size={L} />} label="Rotate view right" disabled={noDoc} onClick={() => S().rotateView(90)} />
        </Group>
        <Group label="Guides">
          <Btn icon={<Ruler size={L} />} label="Rulers" title="Rulers along the page; drag from a ruler to add a guide" active={aids.rulers} disabled={noDoc} onClick={toggleRulers} />
          <Btn icon={<Grid3x3 size={L} />} label="Grid" title="A grid over the pages, to line things up" active={aids.grid} disabled={noDoc} onClick={toggleGrid} menu={gridMenu} />
          <Stack>
            <Btn size="small" icon={<Magnet size={I} />} label="Snap" title="Comments, fields, stamps and objects snap to guides, the grid, the page and each other; hold Ctrl to place freely" active={aids.snap} onClick={toggleSnap} />
            <Btn size="small" icon={<Eraser size={I} />} label="Clear guides" disabled={noDoc || !guideCount} why={noDoc ? null : 'There are no guides'} onClick={clearGuides} />
          </Stack>
        </Group>
        <Group label="Reading">
          <Btn icon={<Fullscreen size={L} />} label="Full screen" keys="Ctrl+L" title="One page at a time on the whole screen; arrow keys or a click turn the page, Esc leaves" active={fullScreen} disabled={noDoc} onClick={toggleFullScreen} />
          <Btn icon={<ChevronsDown size={L} />} label="Autoscroll" keys="Ctrl+Shift+H" title="Scroll through the document by itself; Space pauses, + and − change the speed" active={autoscroll} disabled={noDoc} onClick={toggleAutoscroll} />
        </Group>
        <Group label="Interface">
          <Btn icon={theme === 'dark' ? <Moon size={L} /> : theme === 'light' ? <Sun size={L} /> : <SunMoon size={L} />} label="Theme" title="Light or dark interface" menu={[
            { label: 'Same as system', icon: <SunMoon size={14} />, checked: theme === 'system', onClick: () => setTheme('system') },
            { label: 'Light', icon: <Sun size={14} />, checked: theme === 'light', onClick: () => setTheme('light') },
            { label: 'Dark', icon: <Moon size={14} />, checked: theme === 'dark', onClick: () => setTheme('dark') },
          ]} />
          <Btn icon={<Languages size={L} />} label={lang === 'de' ? 'Deutsch' : 'English'} searchLabel="Language" menu={[
            { label: 'Deutsch', checked: lang === 'de', onClick: () => setLang('de') },
            { label: 'English', checked: lang === 'en', onClick: () => setLang('en') },
          ]} />
          <Btn icon={<Settings size={L} />} label="Preferences" title="Theme, language, zoom when opening, author name…" onClick={() => show('preferences')} />
        </Group>
        <Group label="Help">
          <Btn icon={<Keyboard size={L} />} label="Shortcuts" onClick={() => show('shortcuts')} />
        </Group>
      </>
    )}
    {tab === 'Comment' && (
      <>
        <Group label="Text markup">
          <ToolBtn tool="highlight" icon={<Highlighter size={L} />} label="Highlight" />
          <ToolBtn tool="underline" icon={<Underline size={L} />} label="Underline" />
          <ToolBtn tool="strikeout" icon={<Strikethrough size={L} />} label="Strikeout" />
        </Group>
        <Group label="Drawing">
          <Stack>
            <ToolBtn size="small" tool="ink" icon={<Pencil size={I} />} label="Pencil" />
            <ToolBtn size="small" tool="eraser" icon={<Eraser size={I} />} label="Eraser" title="Rub out parts of pencil drawings" />
          </Stack>
          <ToolBtn tool="rect" icon={<Square size={L} />} label="Rectangle" />
          <ToolBtn tool="ellipse" icon={<Circle size={L} />} label="Ellipse" />
          <Stack>
            <ToolBtn size="small" tool="line" icon={<Minus size={I} />} label="Line" />
            <ToolBtn size="small" tool="arrow" icon={<MoveUpRight size={I} />} label="Arrow" />
          </Stack>
          <Stack>
            <ToolBtn size="small" tool="polygon" icon={<Pentagon size={I} />} label="Polygon" />
            <ToolBtn size="small" tool="polyline" icon={<Spline size={I} />} label="Polyline" />
            <ToolBtn size="small" tool="cloud" icon={<Cloud size={I} />} label="Cloud" />
          </Stack>
        </Group>
        <Group label="Text">
          <ToolBtn tool="text" icon={<Type size={L} />} label="Text box" />
          <ToolBtn tool="callout" icon={<MessageSquareQuote size={L} />} label="Callout" title="A text box with an arrow pointing at something" />
          <ToolBtn tool="note" icon={<StickyNote size={L} />} label="Note" />
        </Group>
        <Group label="Stamp">
          <ToolBtn tool="stamp" icon={<Stamp size={L} />} label="Stamp" menu={() => {
            const custom = customStamps();
            return [
              ...STAMPS.map((l): MenuItem => ({ label: l, checked: stampLabel === l, onClick: () => { usePendingStamp.setState({ stamp: null }); S().setStyle('stamp', { stampLabel: l }); S().setTool('stamp'); } })),
              ...['Approved', 'Reviewed', 'Received'].map((l): MenuItem => ({ label: `${l} (dynamic)`, checked: stampLabel === `dynamic:${l}`, onClick: () => { usePendingStamp.setState({ stamp: null }); S().setStyle('stamp', { stampLabel: `dynamic:${l}` }); S().setTool('stamp'); } })),
              null,
              ...(custom.length
                ? custom.map((c): MenuItem => ({ label: c.name, icon: <img className="stamp-thumb" src={c.src} alt="" />, disabled: !canAnnotate, unavailable: whyAnnotate ?? undefined, onClick: () => placeCustomStamp(c) }))
                : [{ label: 'No custom stamps yet', disabled: true, hint: 'Right-click objects › New Stamp from Selection' } as MenuItem]),
              ...(custom.length ? [{ label: 'Delete custom stamp', submenu: custom.map((c): MenuItem => ({ label: c.name, onClick: async () => (await ask({ title: 'Delete custom stamp', message: `${tr('Delete')} “${c.name}”?`, ok: 'Delete', danger: true })) && deleteCustomStamp(c.id) })) } as MenuItem] : []),
            ];
          }} />
          <Stack>
            <Btn size="small" icon={<ImagePlus size={I} />} label="Image" disabled={!canAnnotate} why={whyAnnotate} onClick={cmd.insertImageFromFile} menu={[
              { label: 'Image from file…', icon: <FileImage size={14} />, onClick: cmd.insertImageFromFile },
              { label: 'Image from web address…', icon: <Globe size={14} />, onClick: () => show('imageUrl') },
            ]} />
            <Btn size="small" icon={<Signature size={I} />} label="Signature" disabled={!canAnnotate} why={whyAnnotate} onClick={() => show('signature')} />
            <Btn size="small" icon={<QrCode size={I} />} label="QR / Barcode" title="Insert a QR code or barcode (Code 128, EAN-13)" disabled={!canAnnotate} why={whyAnnotate} onClick={() => show('insertBarcode')} />
          </Stack>
        </Group>
        <Group label="Fill & Sign">
          <Stack>
            <ToolBtn size="small" tool="signCheck" icon={<Check size={I} />} label="Check mark" />
            <ToolBtn size="small" tool="signCross" icon={<X size={I} />} label="Cross" />
            <ToolBtn size="small" tool="signDate" icon={<CalendarDays size={I} />} label="Date" />
          </Stack>
          <ToolBtn tool="signInitials" icon={<PenLine size={L} />} label="Initials" />
          <PlaceholderBtn />
        </Group>
        <Group label="Measure">
          <ToolBtn tool="measureDistance" icon={<Ruler size={L} />} label="Distance" keys="M" title="Drag to measure a distance (Shift: straight angles)" />
          <Stack>
            <ToolBtn size="small" tool="measurePerimeter" icon={<Spline size={I} />} label="Perimeter" title="Click the points, double-click to finish" />
            <ToolBtn size="small" tool="measureArea" icon={<LandPlot size={I} />} label="Area" title="Click the corners, double-click to finish" />
            <Btn size="small" icon={<Scale size={I} />} label="Scale" title={`${tr('Measurement scale')}: ${measureScale.label} (${measureScale.unit})`} disabled={noDoc} onClick={() => show('measureScale')} />
          </Stack>
          <Btn icon={<FileSpreadsheet size={L} />} label="Export" title="Export the measurements as a CSV file (for spreadsheets)" disabled={noDoc} onClick={exportMeasurementsCsv} />
        </Group>
        <Group label="Manage">
          <SidebarBtn tab="comments" icon={<MessageSquare size={L} />} label="Comments" />
          <Stack>
            <Btn size="small" icon={<MessageSquareText size={I} />} label="Open all popups" title="Open the popups of all comments that contain text" disabled={noDoc} onClick={() => setAllPopups(true)} />
            <Btn size="small" icon={<MessageSquareOff size={I} />} label="Close all popups" disabled={noDoc} onClick={() => setAllPopups(false)} />
          </Stack>
          <Btn icon={<Layers size={L} />} label="Flatten comments" disabled={!canModify} why={whyModify} onClick={cmd.flattenAnnotations} />
        </Group>
      </>
    )}
    {tab === 'Protect' && (
      <>
        <Group label="Redaction">
          <ToolBtn tool="redact" icon={<EraserIcon size={L} />} label="Mark area" />
          <Btn icon={<SearchCheck size={L} />} label="Search & redact" title="Find text and mark every match for redaction" disabled={!canAnnotate} why={whyAnnotate} onClick={() => openSearch('redact')} />
          <Btn icon={<ShieldCheck size={L} />} label="Apply" title="Apply redactions: remove what lies under the marks for good" disabled={!canModify} why={whyModify} onClick={cmd.applyRedactions} />
          <Btn icon={<ScanEye size={L} />} label="Hidden content" title="Find text the pages do not show (under boxes, white, tiny, off the page) and older versions left in the file" disabled={noDoc} onClick={() => show('hiddenContent')} />
        </Group>
        <Group label="Security">
          <Btn icon={<Lock size={L} />} label="Password" disabled={noDoc} title="Passwords and encryption" onClick={() => show('security')} />
          <Btn icon={<ListChecks size={L} />} label="Permissions" disabled={noDoc} title="What others may do with the document" onClick={() => show('permissions')} />
          <Btn icon={<SprayCan size={L} />} label="Sanitize" disabled={!canModify} why={whyModify} title="Remove scripts, form submission, attachments, metadata and hidden data" onClick={() => show('sanitize')} />
          {lock && <Btn icon={<KeyRound size={L} />} label="Unlock" onClick={() => show('security')} />}
        </Group>
        <Group label="Digital signatures">
          <ToolBtn tool="sign" icon={<FileSignature size={L} />} label="Sign" />
          <Btn icon={<FileKey2 size={L} />} label="Sign invisibly" disabled={!canSign} why={whySign} onClick={() => show('sign')} />
          <SidebarBtn tab="signatures" icon={<ShieldCheck size={L} />} label="Signatures" />
        </Group>
      </>
    )}
    {tab === 'Form' && (
      <>
        <Group label="Fill">
          <SidebarBtn tab="forms" icon={<FormInput size={L} />} label="Form fields" />
          <Btn icon={<Highlighter size={L} />} label="Highlight" active={highlightFields} disabled={noDoc} onClick={() => useStore.setState({ highlightFields: !highlightFields })} />
        </Group>
        <Group label="Design">
          <Btn icon={<PencilRuler size={L} />} label="Edit form" active={formDesign} disabled={!canDesign} why={whyDesign} title="Select, move and change form fields" onClick={() => useStore.setState({ formDesign: !formDesign, selectedField: null })} />
          <Btn icon={<ScanText size={L} />} label="Detect fields" disabled={!canDesign} why={whyDesign} onClick={() => import('../store/fieldDetect').then((m) => m.detectFormFields())} />
          <ToolBtn tool="fieldText" icon={<TextCursorInput size={L} />} label="Text field" />
          <ToolBtn tool="fieldCheckbox" icon={<SquareCheck size={L} />} label="Check box" />
          <ToolBtn tool="fieldRadio" icon={<CircleDot size={L} />} label="Radio" />
          <Stack>
            <ToolBtn size="small" tool="fieldDropdown" icon={<ChevronDownSquare size={I} />} label="Dropdown" />
            <ToolBtn size="small" tool="fieldList" icon={<List size={I} />} label="List box" />
          </Stack>
          <Stack>
            <ToolBtn size="small" tool="fieldDate" icon={<CalendarDays size={I} />} label="Date field" title="A text field with a date picker" />
            <ToolBtn size="small" tool="fieldImage" icon={<ImagePlus size={I} />} label="Image field" title="A field that people fill in with a picture" />
            <Btn size="small" icon={<ListOrdered size={I} />} label="Tab order" disabled={!canDesign} why={whyDesign} title="Set the order the Tab key moves through the fields" onClick={() => { useStore.setState({ formDesign: true, selectedField: null }); useTabNumbers.getState().set(true); }} />
          </Stack>
        </Group>
        <Group label="Lock">
          <Btn icon={<PencilLine size={L} />} label="Make editable" disabled={!canDesign} why={whyDesign} title="Clear read-only, value locks and Locked on every field" onClick={() => cmd.makeAllFieldsEditable()} />
          <Stack>
            <Btn size="small" icon={<LockOpen size={I} />} label="Unlock all" disabled={!canDesign} why={whyDesign} title="Clear only the Locked property of every field" onClick={() => cmd.setAllFieldsLocked(false)} />
            <Btn size="small" icon={<Lock size={I} />} label="Lock all" disabled={!canDesign} why={whyDesign} title="Set the Locked property on every field" onClick={() => cmd.setAllFieldsLocked(true)} />
          </Stack>
        </Group>
        <Group label="Finish">
          <Btn icon={<Layers size={L} />} label="Flatten form" disabled={!canModify} why={whyModify} onClick={async () => (await ask({ title: 'Flatten form', message: tr('Flatten the form? Fields will no longer be editable.'), ok: 'Flatten form', danger: true })) && cmd.fillForm(true)} />
        </Group>
      </>
    )}
    {tab === 'Organize' && <Suspense fallback={null}><OrganizeTab /></Suspense>}
    {tab === 'Bookmarks' && <Suspense fallback={null}><BookmarksTab /></Suspense>}
    {tab === 'Help' && (
      <>
        <Group label="Help">
          <Btn icon={<Keyboard size={L} />} label="Shortcuts" onClick={() => show('shortcuts')} />
          <Btn icon={<ListChecks size={L} />} label="Feature roadmap" title="Which PDF-XChange features are available" onClick={() => window.open(`${SOURCE_URL}/blob/HEAD/ROADMAP.md`, '_blank', 'noopener')} />
          <Btn icon={<MessageSquare size={L} />} label="Report a problem" onClick={() => window.open(`${SOURCE_URL}/issues/new`, '_blank', 'noopener')} />
          <Btn icon={<Code size={L} />} label="Source code" title="PDF-Xploder is free software (GNU AGPL 3.0): get the source code" onClick={() => window.open(SOURCE_URL, '_blank', 'noopener')} />
        </Group>
        <Group label="Language">
          <Btn icon={<Languages size={L} />} label={lang === 'de' ? 'Deutsch' : 'English'} searchLabel="Language" menu={[
            { label: 'Deutsch', checked: lang === 'de', onClick: () => setLang('de') },
            { label: 'English', checked: lang === 'en', onClick: () => setLang('en') },
          ]} />
        </Group>
      </>
    )}
    {tab === 'Convert' && (
      <>
        <Group label="OCR">
          <Btn icon={<ScanText size={L} />} label="OCR Pages" title="Recognise text in scanned pages (runs locally in the browser)" disabled={!canModify} why={whyModify} onClick={() => show('ocr')} />
          <Btn icon={<RotateCw size={L} />} label="Auto-rotate" title="Turn pages upright by their text" disabled={!canAssemble} why={whyAssemble} onClick={() => show('scanCleanup', 'rotate')} />
          <Btn icon={<Contrast size={L} />} label="Clean up scans" disabled={!canModify} why={whyModify} onClick={() => show('scanCleanup')} />
          <Btn icon={<Scan size={L} />} label="Straighten photos" title="Find the edges of a photographed sheet of paper and take out the perspective, so it looks scanned" disabled={!canModify} why={whyModify} onClick={() => show('straighten')} />
          <Btn icon={<Highlighter size={L} />} label="Show text" title="Tint the selectable text, such as what OCR found" active={showText} disabled={noDoc} onClick={extra.toggleShowText} />
        </Group>
        <Group label="Create">
          <Btn icon={<FileText size={L} />} label="From Markdown" title="Create a PDF from a Markdown or text file" onClick={cmd.newFromTextFiles} />
        </Group>
        <Group label="Convert">
          <Btn icon={<FileImage size={L} />} label="To image" title="Save pages as PNG, JPEG, WebP or TIFF images" disabled={!canCopy} why={whyCopy} onClick={() => show('exportImage')} />
          <Btn icon={<FileType size={L} />} label="To text" title="Save the text of the pages as a plain text file" disabled={!canCopy} why={whyCopy} onClick={() => show('exportText')} />
          <ToolBtn tool="snapshot" icon={<Camera size={L} />} label="Region to image" title="Drag a box to copy that part of the page as an image" />
          <Btn icon={<Images size={L} />} label="Extract images" title="Save every image of the document in a ZIP file (JPEGs unchanged, others as PNG)" disabled={!canCopy} why={whyCopy} onClick={cleanup.extractAllImages} />
          <Btn icon={<Frame size={L} />} label="Rasterize" title="Turn the selected pages into images (text, fields and comments become part of the picture)" disabled={!canModify} why={whyModify} onClick={() => cmd.rasterizePages()} />
          <Btn icon={<Blend size={L} />} label="Greyscale" title="Convert pages, images and comments to shades of grey" disabled={!canModify} why={whyModify} onClick={cleanup.greyscale} />
          <Btn icon={<Archive size={L} />} label="PDF/A" title="Save a copy for long-term archiving (PDF/A-2b or PDF/A-3b)" disabled={!canCopy} why={whyCopy} onClick={() => show('pdfa')} />
        </Group>
        <Group label="Flatten">
          <Btn icon={<Layers size={L} />} label="Flatten comments" disabled={!canModify} why={whyModify} onClick={cmd.flattenAnnotations} />
          <Btn icon={<FormInput size={L} />} label="Flatten form" disabled={!canModify} why={whyModify} onClick={async () => (await ask({ title: 'Flatten form', message: tr('Flatten the form? Fields will no longer be editable.'), ok: 'Flatten form', danger: true })) && cmd.fillForm(true)} />
          <Btn icon={<SaveAll size={L} />} label="Flattened copy" title="Save a copy with comments burnt into the pages" disabled={noDoc} onClick={cmd.saveFlattenedCopy} />
        </Group>
      </>
    )}
    {tab === 'Share' && (
      <>
        <Group label="Send">
          <Btn icon={<Share2 size={L} />} label="Share file" title="Send the PDF with another app (mail, messenger…)" disabled={noDoc} onClick={extra.shareFile} />
          <Btn icon={<ScanEye size={L} />} label="Hidden content" title="Find text the pages do not show (under boxes, white, tiny, off the page) and older versions left in the file" disabled={noDoc} onClick={() => show('hiddenContent')} />
          <Btn icon={<FileArchive size={L} />} label="Compress" title="Make the file smaller: recompress images, remove unused objects" disabled={!canModify} why={whyModify} onClick={() => show('optimize')} />
          <Btn icon={<SaveAll size={L} />} label="Save as" disabled={noDoc} onClick={cmd.saveAs} />
          <Btn icon={<Printer size={L} />} label="Print" disabled={!canPrint} why={whyPrint} onClick={cmd.print} />
        </Group>
        <Group label="Attachments">
          <Btn icon={<Paperclip size={L} />} label="Attach file" disabled={!canModify} why={whyModify} onClick={extra.attachFiles} />
          <SidebarBtn tab="attachments" icon={<ListTree size={L} />} label="Attachments" />
        </Group>
      </>
    )}
    {tab === 'Review' && (
      <>
        <Group label="Comments">
          <SidebarBtn tab="comments" icon={<MessageSquare size={L} />} label="Comments list" />
          <ToolBtn tool="note" icon={<StickyNote size={L} />} label="Note" />
          <ToolBtn tool="highlight" icon={<Highlighter size={L} />} label="Highlight" />
          <Btn icon={<FileText size={L} />} label="Summarize comments" title="Generate a PDF listing every comment" disabled={noDoc} onClick={() => show('commentSummary')} />
          <Btn icon={<FileSpreadsheet size={L} />} label="Export comments CSV" title="Save every comment as a CSV file" disabled={noDoc} onClick={() => void extra.exportCommentsCsv()} />
        </Group>
        <Group label="Exchange">
          <Btn icon={<FileInput size={L} />} label="Import data" title="Add comments and form data from an FDF or XFDF file (e.g. exported from Acrobat)" disabled={noDoc || (!canAnnotate && !canSign)} onClick={() => void import('../store/dataExchange').then((m) => m.importCommentData())} />
          <Btn icon={<FileOutput size={L} />} label="Export data" title="Save the comments and form data as an FDF or XFDF file for Acrobat and other editors" disabled={noDoc} menu={[
            { label: 'XFDF (XML)', onClick: () => void import('../store/dataExchange').then((m) => m.exportCommentData('xfdf')) },
            { label: 'FDF', onClick: () => void import('../store/dataExchange').then((m) => m.exportCommentData('fdf')) },
          ]} />
        </Group>
        <Group label="Compare">
          <Btn icon={<GitCompareArrows size={L} />} label="Compare documents" title="Show what changed between two versions of a document, side by side" onClick={() => show('compare')} />
        </Group>
        <Group label="Signatures">
          <SidebarBtn tab="signatures" icon={<ShieldCheck size={L} />} label="Validate" />
        </Group>
        <Group label="Document">
          <SidebarBtn tab="search" icon={<Search size={L} />} label="Search" />
          <Btn icon={<Info size={L} />} label="Document properties" disabled={noDoc} onClick={() => show('metadata')} />
          <Btn icon={<ChartColumn size={L} />} label="Statistics" title="Count the words, characters, pages and images of the document or of selected text" disabled={noDoc} onClick={() => show('statistics')} />
        </Group>
      </>
    )}
    {tab === 'Accessibility' && (
      <>
        <Group label="Check">
          <Btn icon={<Accessibility size={L} />} label="Accessibility check" disabled={noDoc} onClick={() => show('accessibility')} />
        </Group>
        <Group label="Reading">
          <Btn icon={reading ? <VolumeX size={L} /> : <Volume2 size={L} />} label={reading ? 'Stop reading' : 'Read aloud'} active={reading} disabled={noDoc} onClick={extra.toggleReadAloud} />
        </Group>
        <Group label="Display">
          <Btn icon={<Contrast size={L} />} label="Invert colours" active={invert} disabled={noDoc} onClick={extra.toggleInvert} />
        </Group>
      </>
    )}
    </>
  );
}

/** The steps Undo would take back, newest first: picking one undoes it and every step after it. */
function UndoHistory({ disabled }: { disabled: boolean }) {
  const t = useT();
  const [at, setAt] = useState<DOMRect | null>(null);
  // Names are worked out when the list opens, from the history as it is then.
  const items = at
    ? undoStepNames(S(), MAX_LISTED).map((label, i) => ({
        label,
        hint: i ? tf('{n} steps', { n: i + 1 }) : undefined,
        onClick: () => {
          const depth = S().past.length - 1 - i;
          void S().run('Undoing…', () => S().undoTo(depth));
        },
      }))
    : [];
  return (
    <>
      <button
        className="quick-more"
        title={t('Undo history')}
        aria-label={t('Undo history')}
        aria-haspopup="menu"
        disabled={disabled}
        onClick={(e) => setAt(at ? null : e.currentTarget.getBoundingClientRect())}
      >
        <ChevronDown size={12} />
      </button>
      {at && <Menu anchor={rectAnchor(at)} items={items} onClose={() => setAt(null)} />}
    </>
  );
}
const MAX_LISTED = 30;

/** The placeholder the button places: the one picked last from its menu. */
let lastPlaceholder: Tool = 'placeholderSignature';

/** Fill & Sign › Placeholder: boxes for whoever receives the file (saved as form fields, so Acrobat offers them too). */
function PlaceholderBtn() {
  const tool = useStore((s) => s.tool);
  if (tool.startsWith('placeholder')) lastPlaceholder = tool;
  const st = useToolState(lastPlaceholder);
  const kinds: [Tool, string, ReactNode][] = [
    ['placeholderSignature', 'Sign here', <Signature size={14} />],
    ['placeholderInitials', 'Initials', <PenLine size={14} />],
    ['placeholderDate', 'Date', <CalendarDays size={14} />],
    ['placeholderName', 'Name', <UserRound size={14} />],
  ];
  return (
    <Btn
      icon={<SquareDashed size={L} />}
      label="Placeholder"
      title="Mark where the recipient signs, initials, dates or writes their name. Saved as form fields, so Acrobat shows them too."
      active={tool.startsWith('placeholder')}
      disabled={st.disabled}
      why={st.why}
      onClick={st.activate}
      menu={kinds.map(([t, label, icon]): MenuItem => ({ label, icon, checked: tool === t, onClick: () => S().setTool(t) }))}
    />
  );
}
