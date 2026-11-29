// The zoom control of a document (DOC-ZOOM): minus, the zoom as a button that opens the presets, and plus. It shows what the
// document draws at now, also in a fit mode, where the menu marks which mode is on. It reuses the canvas zoom label's look.
import { Minus, Plus } from "lucide-react";
import { DOC_ZOOM_STEPS, docZoomPercent, stepDocZoom, useDocZoom, useShownZoom, type DocZoom } from "../lib/docZoom";
import type { Tab } from "../workspace/store";
import { Menu } from "./Menu";

export function ZoomControl({ zoom, shown, onChange, paged = false }: {
  /** The zoom the document has (a percent or a fit mode). */
  zoom: DocZoom;
  /** What the document draws at now, as a multiple of its size at 100%: the same as `zoom` unless that is a fit mode. */
  shown: number;
  onChange: (zoom: DocZoom) => void;
  /** Whether the document has pages, which offers Fit page. */
  paged?: boolean;
}) {
  const percent = docZoomPercent(shown);
  // A fit mode that already sits at an end of the range has nowhere further to go that way.
  const canOut = stepDocZoom(zoom, -1, shown) < shown - 1e-6;
  const canIn = stepDocZoom(zoom, 1, shown) > shown + 1e-6;
  return (
    <div className="zoom-control" role="group" aria-label="Document zoom">
      <button type="button" className="icon-button" title="Zoom out" aria-label="Zoom out" disabled={!canOut} onClick={() => onChange(stepDocZoom(zoom, -1, shown))}><Minus size="1.1em" aria-hidden /></button>
      {/* The name starts with the percent the button shows (WCAG 2.5.3); the menu it opens is "Zoom presets". The PDF and Word views clip
          what overflows them, so the list is kept to the room they leave. */}
      <Menu label="Zoom presets" buttonLabel={`${percent}, zoom presets`} within=".pdf-shell, .docx-preview-shell" align="right" className="zoom-menu" button={<span className="canvas-zoom" role="status" aria-label="Zoom level">{percent}</span>}>
        {(close) => {
          const pick = (value: DocZoom, label: string) => (
            <li key={String(value)}>
              <button role="menuitemradio" aria-checked={zoom === value} onClick={() => { close(); onChange(value); }}>{label}</button>
            </li>
          );
          return (
            <>
              {DOC_ZOOM_STEPS.map((step) => pick(step, docZoomPercent(step)))}
              {pick("fit-width", "Fit width")}
              {paged && pick("fit-page", "Fit page")}
              <li><button role="menuitem" onClick={() => { close(); onChange(1); }}>Actual size</button></li>
            </>
          );
        }}
      </Menu>
      <button type="button" className="icon-button" title="Zoom in" aria-label="Zoom in" disabled={!canIn} onClick={() => onChange(stepDocZoom(zoom, 1, shown))}><Plus size="1.1em" aria-hidden /></button>
    </div>
  );
}

/** The control for the document a tab shows: its zoom, and what its pane draws at now (the pane measures that in a fit mode). */
export function TabZoomControl({ tab, paged }: { tab: Pick<Tab, "id" | "kind" | "ref" | "file" | "compare" | "mode">; paged?: boolean }) {
  const { zoom, setZoom } = useDocZoom(tab);
  const drawn = useShownZoom((s) => s.byTab[tab.id]);
  return <ZoomControl zoom={zoom} shown={drawn ?? (typeof zoom === "number" ? zoom : 1)} onChange={setZoom} paged={paged} />;
}
