import { openUrl } from "@tauri-apps/plugin-opener";
import { Children, cloneElement, createContext, isValidElement, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Markdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";

import { highlightCode, worthHighlighting, type CodePart } from "../editor/highlight";
import { EmbedBox } from "../embeds/EmbedBox";
import { BaseEmbed } from "./BaseEmbed";
import { readFilesOf, type MdSpec, type Resolver } from "../embeds/markdown";
import { fenceKind, parseFence } from "../embeds/syntax";
import { openLightbox } from "../embeds/views";
import { MathView } from "../../ui/Math";
import { Mermaid, mermaidSource } from "../../ui/Mermaid";
import { useWorkspace } from "../../workspace/store";
import type { EmbedPage } from "../editor/rich/context";
import { block, relativePath, section, splitSize } from "../editor/rich/parse";
import { FIELD_MARK, FIELD_SEP, MATH_MARK, prepare, remarkCallouts, remarkEmbeds, remarkHighlights, remarkTables, remarkTags, WIKI_PICTURE } from "../editor/rich/reading";
import { readViews, viewRows, viewsOf, type PageViews } from "../tables/views";
import type { Shown } from "../tables/sheet";
import { remarkWikilinks, WIKI_PREFIX } from "../viewer/remarkWikilinks";
import { findFile, linkedFile, pictureUrl } from "./pictures";
import { openTag } from "../tags/openTag";
import { DataviewBlock, InlineField } from "./DataviewBlock";
import { TasksBlock } from "./TasksBlock";
import { QueryBlock } from "./QueryView";
import { remarkSafeHtml } from "./safeHtml";
import { folderOf, isMarkdown, readFile } from "../../lib/notebooks";
import { tickAnyLine } from "./tasks";
import { scrollBehavior } from "../../lib/motion";
import { webImageNote } from "../../lib/webImage";

// Live draws only `~~x~~` as strikethrough, so Reading does too (remark-gfm would also take `~x~`).
const PLUGINS: NonNullable<Options["remarkPlugins"]> = [[remarkGfm, { singleTilde: false }], remarkEmbeds, remarkWikilinks, remarkHighlights, remarkCallouts, remarkTables, remarkTags, remarkSafeHtml];
const keepUrl = (url: string) => (url.startsWith(WIKI_PREFIX) || url.startsWith(WIKI_PICTURE) ? url : defaultUrlTransform(url));

/** Follow a `[[link]]`; `from` is the path of the page it is in when that is an embedded page, so it resolves from that
 *  page's folder (Codex review of 398b956, P2). */
export type Follow = (target: string, split: boolean, from?: string, notebook?: string) => void;

/** Where a page's pictures load from: the grant's prefix, the page's folder under it, and the notebook's files (for
 *  `![[picture.png]]`). */
export interface Pictures {
  base?: string; folder: string; files?: string[];
  /** The notebook the page is in, for the embeds that read its files (PDF pages, drawings, code ranges); none for a loose file. */
  notebook?: string;
}

/** Calls `onChange` when the page an embed names changes; returns the function that stops it. */
export type Watch = (target: string, onChange: () => void) => () => void;

/** The page `![[Page]]` names, drawn read-only inside the page. Its own embeds show as links, so a page that embeds
 *  itself shows once. */
function Embed({ target, heading, blockId, read, watch, onLink, pictures, eager }: {
  target: string; heading?: string; blockId?: string; read: (target: string) => Promise<EmbedPage | null>;
  watch?: Watch; onLink: Follow; pictures?: Pictures; eager?: boolean;
}) {
  const [page, setPage] = useState<EmbedPage | null | undefined>(undefined);
  // Bumped when the embedded page changes, so it is read again (the old text stays up meanwhile).
  const [changed, setChanged] = useState(0);
  useEffect(() => watch?.(target, () => setChanged((n) => n + 1)), [target, watch]);
  useEffect(() => {
    let live = true;
    read(target).then((p) => { if (live) setPage(p); }, () => { if (live) setPage(null); });
    return () => { live = false; };
  }, [target, read, changed]);
  const name = blockId ? `${target} › ^${blockId}` : heading ? `${target} › ${heading}` : target;
  const text = page ? (blockId ? block(page.text, blockId) : section(page.text, heading)) : null;
  return (
    <div className="page-embed">
      <div className="page-embed-head">
        <span>{name}</span>
        <button type="button" className="link" onClick={(e) => onLink(target, e.ctrlKey || e.metaKey)}>Open</button>
      </div>
      {page === undefined ? <p className="muted">Loading…</p>
        : !page ? <p className="muted">No page is named {target}.</p>
          : text === null ? <p className="muted">{page.title} has no {blockId ? `block ^${blockId}` : `heading ${heading}`}.</p>
            : <PageView text={text} tabId={`embed-${target}`} onLink={(t, split) => onLink(t, split, page.path)}
              pictures={pictures && { ...pictures, folder: folderOf(page.path) }} nested eager={eager} />}
    </div>
  );
}

/** A fenced code block. It is drawn plain at once; when its language is known and has loaded, the same text is drawn with
 *  Live's token colours. `data-highlight="pending"` marks the wait, so an export does not copy it half done. */
function Fence({ lang, source, className }: { lang?: string; source: string; className?: string }) {
  const [parts, setParts] = useState<CodePart[] | null>(null);
  const wanted = worthHighlighting(lang, source);
  // `null` until the attempt ends, then the parts or `false` (nothing to highlight).
  const [done, setDone] = useState<string | null>(null);
  const key = `${lang}\n${source}`;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    highlightCode(lang!, source).then((p) => { if (live) { setParts(p); setDone(key); } }, () => { if (live) { setParts(null); setDone(key); } });
    return () => { live = false; };
  }, [lang, source, wanted, key]);
  const pending = wanted && done !== key;
  const shown = done === key ? parts : null;
  return (
    <pre data-highlight={pending ? "pending" : undefined}>
      <code className={className}>
        {shown ? shown.map((p, i) => (p.style ? <span key={i} style={p.style}>{p.text}</span> : p.text)) : source}
      </code>
    </pre>
  );
}

/** True inside a `[!gallery]` callout: its pictures are buttons that open the lightbox, so the keyboard reaches them. */
const InGallery = createContext(false);

/** The saved views of the page's tables, by block id (MD-1 stage E). */
const TableViews = createContext<PageViews>({});

/** The text of a hast node. */
const hastText = (n: HastNode): string => (n.type === "text" ? n.value ?? "" : (n.children ?? []).map(hastText).join(""));

/** The cells of a drawn table as text: the header row, then the body rows. */
function hastCells(table: HastNode): Shown[][] {
  const rows: Shown[][] = [];
  const visit = (n: HastNode) => {
    for (const k of n.children ?? []) {
      if (k.type !== "element") continue;
      if (k.tagName === "tr") rows.push((k.children ?? []).filter((c) => c.type === "element").map((c) => ({ text: hastText(c).trim() })));
      else visit(k);
    }
  };
  visit(table);
  return rows;
}

/** A table of the page. When the page saves views of it, a picker above it ("All rows" and each view's name) draws a sorted
 *  and filtered copy of its rows: the formulas were worked out over the stored rows, and the rows themselves are not moved.
 *  A copy drawn to print or export (`eager`) has no picker and shows every row. */
function ReadTable({ node, id, eager, children, ...rest }: { node?: HastNode; id?: string; eager?: boolean; children?: ReactNode }) {
  const views = viewsOf(useContext(TableViews), id ?? "");
  const [chosen, setChosen] = useState("");
  const view = eager ? undefined : views.find((v) => v.name === chosen);
  let body = children;
  if (view && node) {
    const shown = hastCells(node);
    const kids = Children.toArray(children);
    body = kids.map((k) => {
      if (!isValidElement<{ children?: ReactNode }>(k) || k.type !== "tbody") return k;
      const trs = Children.toArray(k.props.children).filter(isValidElement);
      return trs.length === shown.length - 1 ? cloneElement(k, undefined, viewRows(shown, view).map((r) => trs[r - 1])) : k;
    });
  }
  return (
    <>
      {views.length && !eager ? (
        <div className="md-table-views">
          <select aria-label="Table view" value={view?.name ?? ""} onChange={(e) => setChosen(e.target.value)}>
            <option value="">All rows</option>
            {views.map((v) => <option key={v.name} value={v.name}>{v.name}</option>)}
          </select>
        </div>
      ) : null}
      <table {...rest}>{body}</table>
    </>
  );
}

/** A picture of a gallery as a labelled button. */
function GalleryPicture({ children, label }: { children: ReactNode; label: string }) {
  return useContext(InGallery)
    ? <button type="button" className="hm-gallery-item" aria-label={`Enlarge ${label}`}>{children}</button>
    : <>{children}</>;
}

/** The line (from 1, in the text Reading parses) and the words of the task item being drawn. */
const TaskLine = createContext<{ line: number; label: string } | null>(null);

interface HastNode { type: string; value?: string; tagName?: string; children?: HastNode[] }
/** The words of a list item, without its nested lists and its box. */
function itemText(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  if (node.type === "element" && (node.tagName === "ul" || node.tagName === "ol" || node.tagName === "input")) return "";
  return (node.children ?? []).map(itemText).join("");
}

/** What a box needs, read through refs so that the renderers keep their identity from one render to the next (a new one
 *  would remount the boxes and drop their focus). */
interface TaskHooks {
  sourceLine: { current: (line: number) => number };
  toggle: { current: ((line: number, done: boolean) => void) | undefined };
  lines: { current: string[] };
}

function TaskBox({ checked, type, hooks, nested, ...rest }: { checked?: boolean; type?: string; hooks: TaskHooks; nested?: boolean }) {
  const item = useContext(TaskLine);
  const at = item ? hooks.sourceLine.current(item.line - 1) : -1;
  const line = hooks.lines.current[at];
  // Only a box whose source line can be ticked is enabled; any other stays as drawn.
  if (type !== "checkbox" || nested || !hooks.toggle.current || !item || line === undefined || tickAnyLine(line, !checked) === null) {
    return <input type={type} checked={checked} disabled readOnly {...rest} />;
  }
  return <input type="checkbox" checked={!!checked} aria-label={item.label.trim() || "Task"} onChange={() => hooks.toggle.current?.(at, !checked)} {...rest} />;
}

/** A Markdown page as it reads. `[[links]]` call `onLink`; web links open in the browser; nothing else navigates the app.
 *  Pictures beside the page load through `hmfile` from `pictures.base` (the grant's prefix), relative to `folder`.
 *  Callouts, highlights, math, picture widths and `![[embeds]]` render as in Live (NS-3A); `embed` reads an embedded
 *  page, and without it an embed shows as a link. `eager` loads every picture at once instead of as it scrolls into view,
 *  for a copy drawn off screen to print. */
export function PageView({ text, tabId, onLink, onPreview, pictures, embed, watch, nested, eager, onToggleTask }: {
  text: string; tabId: string; onLink: Follow;
  /** Called with a `[[link]]` as written (heading or block kept) and where it is when the pointer is over it, and with null for the
   *  rect when the pointer leaves (OBS-1). Without it links show no preview. */
  onPreview?: (target: string, rect: DOMRect | null) => void;
  /** Called with a task's source line (from 0) and whether its box should now be ticked. Without it the boxes stay disabled. */
  onToggleTask?: (line: number, done: boolean) => void;
  pictures?: Pictures; embed?: (target: string) => Promise<EmbedPage | null>; watch?: Watch; nested?: boolean; eager?: boolean;
}) {
  const reveal = useWorkspace((s) => s.reveal);
  useEffect(() => {
    if (!nested && reveal?.tabId === tabId) document.getElementById(`${tabId}-l${reveal.line}`)?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
  }, [reveal, tabId, nested]);
  const prepared = useMemo(() => prepare(text), [text]);
  // Headings read the line map through a ref, so a text change does not make new component types, which would remount
  // every embed (Codex re-review of fd7109e).
  const sourceLine = useRef(prepared.sourceLine);
  sourceLine.current = prepared.sourceLine;
  const preview = useRef(onPreview);
  preview.current = onPreview;
  const toggle = useRef(onToggleTask);
  toggle.current = onToggleTask;
  const lines = useRef<string[]>([]);
  lines.current = useMemo(() => (onToggleTask ? text.split("\n").map((l) => l.replace(/\r$/, "")) : []), [text, !!onToggleTask]); // eslint-disable-line react-hooks/exhaustive-deps
  const hooks = useMemo<TaskHooks>(() => ({ sourceLine, toggle, lines }), []);
  const { base, folder = "", files, notebook } = pictures ?? {};
  // How the page's embeds find its files (MD-1 stage C).
  const resolver = useMemo<Resolver>(() => ({
    notebook: notebook ? readFilesOf(base, files ?? [], (path) => readFile(notebook, path), notebook) : undefined,
    folder,
    pictureUrl: (src, wiki) => {
      if (wiki) {
        const found = findFile(src, files ?? [], folder);
        return found ? pictureUrl(found, base, "") : null;
      }
      return pictureUrl(src, base, folder, files);
    },
  }), [notebook, base, files, folder]);
  const components = useMemo<Components>(() => {
    const pictures: Pictures = { base, folder, files, notebook };
    const heading = (Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6"): Components["h1"] =>
      ({ node, children }) => <Tag id={nested ? undefined : `${tabId}-l${sourceLine.current((node?.position?.start.line ?? 1) - 1)}`}>{children}</Tag>;
    const link = (href: string | undefined, children: ReactNode, shown?: string) => {
      if (href?.startsWith(WIKI_PREFIX)) {
        const target = decodeURIComponent(href.slice(WIKI_PREFIX.length));
        const ask = shown ?? target;
        // Reading shows the preview on a plain hover, as Obsidian's reading view does.
        return <a href="#" className="wikilink" onClick={(e) => { e.preventDefault(); onLink(target, e.ctrlKey || e.metaKey); }}
          onMouseEnter={(e) => preview.current?.(ask, e.currentTarget.getBoundingClientRect())} onMouseLeave={() => preview.current?.(ask, null)}
          onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); onLink(target, true); } }}>{children}</a>;
      }
      return <a href={href} onClick={(e) => {
        e.preventDefault();
        if (!href) return;
        if (/^https?:/i.test(href)) { openUrl(href).catch(() => undefined); return; }
        // A Markdown link to a page of the notebook (a vault's `[Q1](Plans/Q1.md)`) opens it, found as pictures are: from this
        // page's folder, then the root, then by its name. It goes to `onLink` as a path from this page's folder, which names it
        // and nothing else.
        const page = files?.length ? linkedFile(href, folder, files) : null;
        if (page && isMarkdown(page) && files!.includes(page)) onLink(`./${relativePath(folder, page)}`, e.ctrlKey || e.metaKey);
      }}>{children}</a>;
    };
    return {
      a: ({ href, children, ...rest }) => link(href, children, (rest as { "data-preview"?: string })["data-preview"]),
      img: ({ alt, src }) => {
        const raw = typeof src === "string" ? src : undefined;
        const { text: label, width, height } = splitSize(alt ?? "");
        let url: string | null;
        if (raw?.startsWith(WIKI_PICTURE)) {
          const found = findFile(decodeURIComponent(raw.slice(WIKI_PICTURE.length)), pictures?.files ?? [], pictures?.folder ?? "");
          url = found ? pictureUrl(found, pictures?.base, "") : null;
        } else url = pictureUrl(raw, pictures?.base, pictures?.folder ?? "", pictures?.files);
        return url
          ? <GalleryPicture label={label || "picture"}><img src={url} alt={label} loading={eager ? "eager" : "lazy"} width={width} height={height} /></GalleryPicture>
          : <span className="muted" title={raw}>[{label || "image"}]{webImageNote(raw) ? ` ${webImageNote(raw)}` : ""}</span>;
      },
      // The box has no position of its own, so the task item around it says which line it is.
      li: ({ node, children, ...rest }) => {
        const line = node?.position?.start.line;
        const task = (rest.className ?? "").split(" ").includes("task-list-item") && line !== undefined;
        return task ? <TaskLine.Provider value={{ line, label: itemText(node as unknown as HastNode) }}><li {...rest}>{children}</li></TaskLine.Provider> : <li {...rest}>{children}</li>;
      },
      input: ({ node: _node, checked, type, disabled: _disabled, ...rest }) => <TaskBox checked={checked} type={type} hooks={hooks} nested={nested} {...rest} />,
      code: ({ node: _node, className, children, ...rest }) => {
        const source = String(children ?? "");
        if (source.startsWith(MATH_MARK)) return <MathView tex={source.slice(MATH_MARK.length)} display={false} />;
        if (source.startsWith(FIELD_MARK)) return <InlineField text={source.slice(FIELD_MARK.length)} sep={FIELD_SEP} />;
        return <code className={className} {...rest}>{children}</code>;
      },
      pre: ({ node: _node, children, ...rest }) => {
        if (isValidElement<{ className?: string; children?: ReactNode }>(children) && children.props.className?.split(" ").includes("language-math")) {
          return <MathView tex={String(children.props.children ?? "").replace(/\n$/, "")} display />;
        }
        // A ```dataview block is a Dataview query (OBS-2), drawn as the list or tasks it asks for.
        if (isValidElement<{ className?: string; children?: ReactNode }>(children) && children.props.className?.split(" ").includes("language-dataview")) {
          return <DataviewBlock source={String(children.props.children ?? "").replace(/\n$/, "")} />;
        }
        // A ```base block holds a base's YAML (OBS-2 stage I), drawn as its first view.
        if (isValidElement<{ className?: string; children?: ReactNode }>(children) && children.props.className?.split(" ").includes("language-base")) {
          return <BaseEmbed notebook={notebook} files={files ?? []} folder={folder} yaml={String(children.props.children ?? "").replace(/\n$/, "")} eager={eager} />;
        }
        // A ```tasks block is a Tasks plugin query (OBS-2 stage D), drawn as the tasks it asks for.
        if (isValidElement<{ className?: string; children?: ReactNode }>(children) && children.props.className?.split(" ").includes("language-tasks")) {
          return <TasksBlock source={String(children.props.children ?? "").replace(/\n$/, "")} />;
        }
        // A ```query block is a saved query (NS-7B), drawn as the table or board it asks for.
        if (isValidElement<{ className?: string; children?: ReactNode }>(children) && children.props.className?.split(" ").includes("language-query")) {
          return <QueryBlock source={String(children.props.children ?? "").replace(/\n$/, "")} />;
        }
        // A ```note, ```code or ```diagram fence is a live embed (MD-1 stage C).
        if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
          const kind = fenceKind(/^language-(\S+)/.exec(children.props.className ?? "")?.[1] ?? "");
          if (kind) {
            const spec = parseFence(kind, String(children.props.children ?? "").replace(/\n$/, "").split("\n"));
            if (spec) return <EmbedBox spec={spec} res={resolver} eager={eager} />;
          }
        }
        const diagram = mermaidSource(children);
        if (diagram !== null) return <Mermaid source={diagram} />;
        if (isValidElement<{ className?: string; children?: ReactNode }>(children) && children.props.className?.startsWith("language-")
          && (typeof children.props.children === "string" || children.props.children === undefined)) {
          const { className, children: body } = children.props;
          return <Fence lang={/^language-(\S+)/.exec(className)?.[1]} className={className} source={String(body ?? "")} />;
        }
        return <pre {...rest}>{children}</pre>;
      },
      div: ({ node: _node, children, ...rest }) => {
        const props = rest as Record<string, unknown>;
        // `![[x.base#View]]` (OBS-2 stage I).
        if (typeof props["data-base-embed"] === "string") {
          return <BaseEmbed notebook={notebook} files={files ?? []} folder={folder} target={props["data-base-embed"]} eager={eager} />;
        }
        const mdEmbed = typeof props["data-md-embed"] === "string" ? props["data-md-embed"] : null;
        if (mdEmbed === "pdf" || mdEmbed === "drawing") {
          const file = String(props["data-file"] ?? "");
          const rect = String(props["data-rect"] ?? "").split(",").map(Number);
          const spec: MdSpec = mdEmbed === "drawing" ? { kind: "drawing", file } : {
            kind: "pdf", file, page: Number(props["data-page"]) || 1,
            ...(rect.length === 4 ? { rect: { x: rect[0], y: rect[1], w: rect[2], h: rect[3] } } : {}),
            ...(props["data-problem"] ? { problem: String(props["data-problem"]) } : {}),
          };
          return <EmbedBox spec={spec} res={resolver} eager={eager} />;
        }
        // A `[!gallery]` callout: its pictures in a grid, each opening the lightbox.
        if (String(props.className ?? "").split(" ").includes("callout-gallery")) {
          return <div {...rest} onClick={(e) => {
            const shown = [...e.currentTarget.querySelectorAll("img")];
            const at = shown.indexOf((e.target as Element).closest("button")?.querySelector("img") ?? (e.target as HTMLImageElement));
            if (at >= 0) openLightbox(shown.map((i) => ({ url: i.src, name: i.alt || "Picture" })), at);
          }}><InGallery.Provider value>{children}</InGallery.Provider></div>;
        }
        const target = typeof props["data-embed"] === "string" ? props["data-embed"] : null;
        if (target === null) return <div {...rest}>{children}</div>;
        const heading = (props["data-heading"] as string) || undefined;
        const blockId = (props["data-block"] as string) || undefined;
        if (!embed || nested) {
          return <p><a href="#" className="wikilink" onClick={(e) => { e.preventDefault(); onLink(target, e.ctrlKey || e.metaKey); }}>{blockId ? `${target} › ^${blockId}` : heading ? `${target} › ${heading}` : target}</a></p>;
        }
        return <Embed target={target} heading={heading} blockId={blockId} read={embed} watch={watch} onLink={onLink} pictures={pictures} eager={eager} />;
      },
      // A `#tag` is a pill; on screen a click opens search for it, in a copy drawn to export or print it is only styled text.
      span: ({ node: _node, children, ...rest }) => {
        const tag = (rest as { "data-tag"?: string })["data-tag"];
        if (!tag || eager) return <span {...rest}>{children}</span>;
        return <span {...rest} role="link" tabIndex={0} title={`Search for #${tag}`} onClick={() => openTag(tag)}
          onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); openTag(tag); } }}>{children}</span>;
      },
      table: ({ node, children, ...rest }) => {
        const { "data-table-id": id, ...props } = rest as Record<string, unknown>;
        return <ReadTable node={node as unknown as HastNode} id={typeof id === "string" ? id : undefined} eager={eager} {...props}>{children}</ReadTable>;
      },
      // A toggle (`<details>`, a foldable callout) is open in a copy drawn to print or export, so its text is not hidden.
      details: ({ node: _node, open, children, ...rest }) => <details {...rest} open={open || eager || undefined}>{children}</details>,
      h1: heading("h1"), h2: heading("h2"), h3: heading("h3"), h4: heading("h4"), h5: heading("h5"), h6: heading("h6"),
    };
  }, [tabId, onLink, base, folder, files, embed, watch, nested, eager, hooks, resolver]);
  // The views are in the front matter, which Reading does not parse as Markdown.
  const pageViews = useMemo(() => (text.includes("table-views") ? readViews(text) : {}), [text]);
  const body = text.trim()
    ? <TableViews.Provider value={pageViews}><Markdown remarkPlugins={PLUGINS} components={components} urlTransform={keepUrl}>{prepared.text}</Markdown></TableViews.Provider>
    : nested ? null : <p className="muted">This page is empty. Press <kbd>Ctrl</kbd>+<kbd>E</kbd> to write.</p>;
  if (nested) return <div className="markdown">{body}</div>;
  return (
    <article className="note page-view doc-column">
      <div className="markdown">{body}</div>
    </article>
  );
}
