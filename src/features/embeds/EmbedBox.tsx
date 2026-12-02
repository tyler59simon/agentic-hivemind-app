// An embed of a Markdown page drawn in Reading (MD-1 stage C): React owns the box, the shared DOM drawing fills it.
import { useEffect, useRef } from "react";
import { drawMarkdownEmbed, type MdSpec, type Resolver } from "./markdown";

export function EmbedBox({ spec, res, eager }: { spec: MdSpec; res: Resolver; eager?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const key = JSON.stringify(spec);
  useEffect(() => {
    const box = ref.current;
    if (!box) return;
    box.textContent = "";
    box.className = "hm-embed md-embed";
    const stop = drawMarkdownEmbed(box, spec, res, { editable: false, eager });
    return () => { stop?.(); };
    // `spec` is its key; the resolver is rebuilt by the page on every render but names the same files.
  }, [key, res.notebook, res.folder, eager]); // eslint-disable-line react-hooks/exhaustive-deps
  return <div ref={ref} className="hm-embed md-embed" />;
}
