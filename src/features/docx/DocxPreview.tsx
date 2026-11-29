// Lazy-loaded high-fidelity `.docx` layout preview using `docx-preview` directly into the DOM (zero iframes).
// Uses `useBase64URL: true` so embedded Word images render via `data:` URIs under Hivemind's strict CSP.
import { openUrl } from "@tauri-apps/plugin-opener";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { FileRef } from "../../documents/keys";
import { DOC_ZOOM_STEPS, useDocZoom, useShownZoom } from "../../lib/docZoom";
import { rawDocx } from "../../lib/docx";
import { classify } from "../../lib/errors";
import { scrollBehavior } from "../../lib/motion";
import { TabZoomControl } from "../../ui/ZoomControl";
import type { Tab } from "../../workspace/store";

export interface DocxPreviewProps {
  /** The tab, whose document keeps the zoom (DOC-ZOOM). */
  tab: Tab;
  file: FileRef;
  /** Bumped on every save/reload so layout preview refreshes from disk. */
  version: number;
  dirty: boolean;
}

const ZOOM_MIN = DOC_ZOOM_STEPS[0], ZOOM_MAX = DOC_ZOOM_STEPS[DOC_ZOOM_STEPS.length - 1];

export default function DocxPreview({ tab, file, version, dirty }: DocxPreviewProps) {
  const container = useRef<HTMLDivElement>(null);
  const styleHost = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const zoomed = useRef<HTMLDivElement>(null);
  const { zoom } = useDocZoom(tab);
  // Sizes at 100% (the layout size, which a transform does not change): the whole rendered document, its first page, and the room in the scroll area.
  const [size, setSize] = useState({ w: 0, h: 0, pageW: 0, pageH: 0, areaW: 0, areaH: 0 });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const [bytes, { renderAsync }] = await Promise.all([rawDocx(file.notebook, file.path), import("docx-preview")]);
        if (!live || !container.current || !styleHost.current) return;
        container.current.innerHTML = "";
        styleHost.current.innerHTML = "";
        await renderAsync(bytes, container.current, styleHost.current, {
          className: "docx-rendered",
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          breakPages: true,
          useBase64URL: true,
        });
        if (live) setLoading(false);
      } catch (e) {
        if (live) {
          setError(classify(e).message);
          setLoading(false);
        }
      }
    })();
    return () => { live = false; };
  }, [file.notebook, file.path, version]);

  const measure = useCallback(() => {
    const area = scroll.current, box = zoomed.current;
    if (!area || !box) return;
    const cs = getComputedStyle(area);
    const pad = (a: string, b: string) => (parseFloat(a) || 0) + (parseFloat(b) || 0);
    const page = container.current?.querySelector<HTMLElement>("section");
    const next = {
      w: box.offsetWidth, h: box.offsetHeight, pageW: page?.offsetWidth ?? 0, pageH: page?.offsetHeight ?? 0,
      areaW: area.clientWidth - pad(cs.paddingLeft, cs.paddingRight), areaH: area.clientHeight - pad(cs.paddingTop, cs.paddingBottom),
    };
    setSize((s) => (s.w === next.w && s.h === next.h && s.pageW === next.pageW && s.pageH === next.pageH && s.areaW === next.areaW && s.areaH === next.areaH ? s : next));
  }, []);
  // The rendered document is measured when it is drawn and whenever it or the scroll area changes size.
  useLayoutEffect(() => {
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    if (scroll.current) watch.observe(scroll.current);
    if (zoomed.current) watch.observe(zoomed.current);
    return () => watch.disconnect();
  }, [measure, loading, version]);

  // 100% is the size Word lays the page out at. Fit width fills the room with the first page, Fit page is the smaller of that and the height fit.
  const fitWidth = size.pageW > 0 && size.areaW > 0 ? size.areaW / size.pageW : null;
  const fitHeight = size.pageH > 0 && size.areaH > 0 ? size.areaH / size.pageH : null;
  const wanted = typeof zoom === "number" ? zoom : zoom === "fit-width" ? fitWidth : fitWidth !== null && fitHeight !== null ? Math.min(fitWidth, fitHeight) : null;
  const shown = Math.round(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, wanted ?? 1)) * 1000) / 1000;
  const showZoom = useShownZoom((s) => s.show);
  useEffect(() => { showZoom(tab.id, shown); }, [tab.id, shown, showZoom]);
  useEffect(() => () => showZoom(tab.id, null), [tab.id, showZoom]);

  return (
    <div className="docx-preview-shell">
      {dirty && (
        <div className="banner note-banner">
          Showing the last saved `.docx` layout on disk. Press Ctrl+S to update the layout preview with your edits.
        </div>
      )}
      <div className="docx-preview-bar" role="toolbar" aria-label="Document preview zoom">
        <TabZoomControl tab={tab} paged />
      </div>
      {error && <div className="banner error note-banner">Could not render layout preview: {error}</div>}
      {loading && !error && <div className="center muted">Rendering Word layout…</div>}
      <div className="docx-preview-scroll" ref={scroll}>
        <div ref={styleHost} />
        {/* The scaled box takes its scaled size in the layout, so the scroll area scrolls over the whole of it, sideways too. */}
        <div className="docx-preview-scale" style={size.w > 0 ? { width: size.w * shown, height: size.h * shown } : undefined}>
          <div ref={zoomed} className="docx-preview-zoomed" style={{ transform: shown === 1 ? undefined : `scale(${shown})` }}>
          <div
            ref={container}
            className="docx-preview-host"
            onClick={(e) => {
              const anchor = (e.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
              if (!anchor) return;
              const href = anchor.getAttribute("href")?.trim() ?? "";
              e.preventDefault();
              if (!href) return;
              if (href.startsWith("#")) {
                const targetId = decodeURIComponent(href.slice(1));
                if (targetId && container.current) {
                  const target = [...container.current.querySelectorAll<HTMLElement>("[id], [name]")]
                    .find((el) => el.id === targetId || el.getAttribute("name") === targetId);
                  target?.scrollIntoView({ behavior: scrollBehavior(), block: "start" });
                }
                return;
              }
              if (/^(https?:|mailto:)/i.test(href)) {
                openUrl(href).catch(() => undefined);
              }
            }}
          />
          </div>
        </div>
      </div>
    </div>
  );
}
