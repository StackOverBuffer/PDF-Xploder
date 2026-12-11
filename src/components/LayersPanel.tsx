/**
 * Layers pane (optional content groups), as in PDF-XChange: show or hide each layer,
 * show or hide all, move a layer up or down among its neighbours, rename it and add an
 * empty one. Changes are saved with the file as the layers' state when it opens.
 * Loaded when the pane is first opened.
 */
import { useEffect, useState } from 'react';
import { ArrowDown, ArrowUp, Eye, EyeOff, Lock, Pencil, Plus } from 'lucide-react';
import { useStore } from '../store/store';
import { useCan, useDeniedReason } from '../store/permissions';
import { tooltip, useT } from '../lib/i18n';
import type { LayerNode } from '../lib/layers';
import { documentLayerTree, moveLayer, newLayer, renameLayer, setAllLayersVisible, setLayerVisible } from '../store/layerCommands';
import './LayersPanel.css';

/** A row's key: the layer's reference, or "label:" and the label's path for a heading. */
const keyOf = (n: LayerNode, path: string) => n.ref ?? `label:${path}/${n.name}`;

function count(nodes: LayerNode[]): number {
  return nodes.reduce((k, n) => k + (n.ref ? 1 : 0) + count(n.children), 0);
}

/** The node with key `key`, and its index among its siblings. */
function locate(nodes: LayerNode[], key: string, path = ''): { node: LayerNode; index: number; siblings: number } | null {
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (keyOf(n, path) === key) return { node: n, index: i, siblings: nodes.length };
    const inner = locate(n.children, key, `${path}/${n.name}`);
    if (inner) return inner;
  }
  return null;
}

export function LayersPanel() {
  const t = useT();
  const bytes = useStore((s) => s.bytes);
  const canEdit = useCan('modify');
  const why = useDeniedReason('modify');
  const [tree, setTree] = useState<LayerNode[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    if (!bytes) return;
    documentLayerTree()
      .then((l) => live && setTree(l))
      .catch(() => live && setTree([]));
    return () => {
      live = false;
    };
  }, [bytes]);

  const title = <div className="panel-title">{t('Layers')}</div>;
  if (!tree) return <div className="panel">{title}<p className="muted pad">{t('Loading…')}</p></div>;

  const sel = selected ? locate(tree, selected) : null;
  const total = count(tree);
  const target = (n: LayerNode) => (n.ref ? { ref: n.ref } : { label: n.name });
  const tip = (text: string) => tooltip(t(text), undefined, !canEdit && why);

  const row = (n: LayerNode, path: string, parentHidden: boolean, depth: number) => {
    const key = keyOf(n, path);
    const shown = n.ref ? n.visible : true;
    const dim = !shown || parentHidden;
    return (
      <li key={key} role="treeitem" aria-selected={selected === key} aria-expanded={n.children.length ? true : undefined}>
        <div className={`outline-row layer-row${selected === key ? ' selected' : ''}${dim ? ' layer-off' : ''}`} style={{ paddingLeft: 4 + depth * 16 }} onClick={() => setSelected(key)}>
          {n.ref ? (
            <button
              className="icon-btn layer-eye"
              aria-pressed={n.visible}
              disabled={!canEdit || n.locked}
              title={n.locked ? t('This layer is locked: its visibility cannot be changed.') : tip(n.visible ? 'Hide layer' : 'Show layer')}
              onClick={(e) => {
                e.stopPropagation();
                setSelected(key);
                void setLayerVisible(n.ref!, !n.visible);
              }}
            >
              {n.visible ? <Eye size={15} /> : <EyeOff size={15} />}
            </button>
          ) : (
            <span className="layer-eye" />
          )}
          <span className={n.ref ? 'outline-title' : 'outline-title layer-label'} onDoubleClick={() => n.ref && canEdit && void renameLayer(n.ref, n.name)}>
            {n.name}
          </span>
          {n.locked && <Lock size={12} className="muted" aria-label={t('Locked')} />}
        </div>
        {n.children.length > 0 && <ul role="group">{n.children.map((c) => row(c, `${path}/${n.name}`, dim, depth + 1))}</ul>}
      </li>
    );
  };

  return (
    <div className="panel">
      {title}
      <div className="panel-toolbar layers-toolbar">
        <button title={tip('New layer')} disabled={!canEdit} onClick={() => void newLayer(total)}><Plus size={16} /></button>
        <button title={tip('Show all layers')} disabled={!canEdit || !total} onClick={() => void setAllLayersVisible(true)}><Eye size={16} /></button>
        <button title={tip('Hide all layers')} disabled={!canEdit || !total} onClick={() => void setAllLayersVisible(false)}><EyeOff size={16} /></button>
        <span className="sep" />
        <button title={tip('Move up')} disabled={!canEdit || !sel || sel.index === 0} onClick={() => sel && void moveLayer(target(sel.node), -1)}><ArrowUp size={16} /></button>
        <button title={tip('Move down')} disabled={!canEdit || !sel || sel.index >= sel.siblings - 1} onClick={() => sel && void moveLayer(target(sel.node), 1)}><ArrowDown size={16} /></button>
        <button title={tip('Rename layer')} disabled={!canEdit || !sel?.node.ref} onClick={() => sel?.node.ref && void renameLayer(sel.node.ref, sel.node.name)}><Pencil size={16} /></button>
      </div>
      {total === 0 ? (
        <div className="pad">
          <p className="muted">{t('This document has no layers.')}</p>
          <p className="muted small">{t('To put page objects on a layer, select them with Edit objects, right-click and choose Layer.')}</p>
        </div>
      ) : (
        <>
          <ul className="outline layers" role="tree" aria-label={t('Layers')}>{tree.map((n) => row(n, '', false, 0))}</ul>
          <p className="muted small pad layers-note">{t('Which layers are shown is saved with the document.')}</p>
        </>
      )}
    </div>
  );
}
