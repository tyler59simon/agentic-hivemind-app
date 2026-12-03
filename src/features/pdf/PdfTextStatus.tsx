// PDF-3 Stage B: the status line of a PDF's text in the search index (pages read, no text layer, truncated, engine missing,
// or an error with its reason). A file opened from outside every notebook is not in the index and has no line.
import { useQuery } from "@tanstack/react-query";
import type { FileRef } from "../../documents/keys";
import { classify } from "../../lib/errors";
import { pdfTextLine, pdfTextQuery } from "../../lib/noteindex";
import { isLoose } from "../../lib/opens";

export function PdfTextStatus({ file }: { file: FileRef }) {
  const loose = isLoose(file);
  // A file the index answered for with no row (not read yet) is asked about again until it has one; a failed answer is not.
  const status = useQuery({ ...pdfTextQuery(file.notebook, file.path), enabled: !loose, refetchInterval: (q) => (q.state.status === "success" && !q.state.data ? 10_000 : false) });
  if (loose || status.isLoading) return null;
  if (status.isError) return <p className="pdf-text-status small muted" title="The notebook search could not say how much of this file's text it has read">Text status unavailable: {classify(status.error).message}</p>;
  return <p className="pdf-text-status small muted" title="How much of this file's text the notebook search has read">{pdfTextLine(status.data)}</p>;
}
