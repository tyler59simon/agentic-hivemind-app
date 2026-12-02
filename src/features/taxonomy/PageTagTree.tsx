// The tags of notebook pages as a tree (OBS-1 stage D): `a/b` under `a`, each node with the pages that use it or a tag below it.
// A click searches for the tag (`tag:#a/b`, which also finds what is below it); the arrow opens a node; Rename changes the tag in
// every page.
import { useState } from "react";
import { openTag } from "../tags/openTag";
import type { TagNode } from "../tags/tagTree";

/** The nodes whose tag contains `needle` (lower case), or that have a descendant that does, with the matching branches only. */
export function filterTree(nodes: TagNode[], needle: string): TagNode[] {
  if (!needle) return nodes;
  return nodes.flatMap((n) => {
    if (n.tag.includes(needle)) return [n];
    const kept = filterTree(n.children, needle);
    return kept.length ? [{ ...n, children: kept }] : [];
  });
}

const pages = (n: number) => `${n} page${n === 1 ? "" : "s"}`;

function Node({ node, depth, open, toggle, onRename }: { node: TagNode; depth: number; open: Set<string>; toggle: (tag: string) => void; onRename?: (node: TagNode) => void }) {
  const branch = node.children.length > 0;
  const isOpen = open.has(node.tag);
  return (
    <li role="treeitem" aria-expanded={branch ? isOpen : undefined} aria-level={depth + 1}>
      <div className="tag-row" style={{ paddingLeft: `${depth * 1.1}rem` }}>
        <button type="button" className="tree-toggle" tabIndex={branch ? 0 : -1} aria-hidden={branch ? undefined : true} aria-label={branch ? `${isOpen ? "Collapse" : "Expand"} #${node.tag}` : undefined}
          onClick={() => branch && toggle(node.tag)}>{branch ? (isOpen ? "▾" : "▸") : ""}</button>
        <button type="button" className="link-row" title={`Search for #${node.tag}`} onClick={() => openTag(node.tag)}>
          <span className="tag">#{node.tag}</span>{" "}<span className="muted small">{pages(node.count)}</span>
        </button>
        {onRename && <button type="button" className="ghost small" aria-label={`Rename #${node.tag}`} onClick={() => onRename(node)}>Rename…</button>}
      </div>
      {branch && isOpen && (
        <ul role="group" className="tag-list">
          {node.children.map((c) => <Node key={c.tag} node={c} depth={depth + 1} open={open} toggle={toggle} onRename={onRename} />)}
        </ul>
      )}
    </li>
  );
}

/** `filtering` opens every branch, so a filter shows the tags it found. */
export function PageTagTree({ nodes, filtering, onRename }: { nodes: TagNode[]; filtering: boolean; onRename?: (node: TagNode) => void }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (tag: string) => setOpen((s) => { const next = new Set(s); if (!next.delete(tag)) next.add(tag); return next; });
  const all = filtering ? new Set(allBranches(nodes)) : open;
  return (
    <ul role="tree" aria-label="Page tags" className="tag-list">
      {nodes.map((n) => <Node key={n.tag} node={n} depth={0} open={all} toggle={toggle} onRename={onRename} />)}
    </ul>
  );
}

function allBranches(nodes: TagNode[]): string[] {
  return nodes.flatMap((n) => (n.children.length ? [n.tag, ...allBranches(n.children)] : []));
}
