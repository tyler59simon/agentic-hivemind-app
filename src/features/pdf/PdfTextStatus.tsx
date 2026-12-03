// PDF-3 Stage B: the status line of a PDF's text in the search index (pages read, no text layer, truncated, engine missing,
// or an error with its reason). A file opened from outside every notebook is not in the index and has no line.
import { useQuery } from "@tanstack/react-query";
import type { FileRef } from "../../documents/keys";
import { pdfTextLine, pdfTextQuery } from "../../lib/noteindex";
import { isLoose } from "../../lib/opens";

export function PdfTextStatus({ file }: { file: FileRef }) {
  const loose = isLoose(file);
  // A file the index has not read yet is asked about again until it has a row.
  const status = useQuery({ ...pdfTextQuery(file.notebook, file.path), enabled: !loose, refetchInterval: (q) => (q.state.data ? false : 10_000) });
  if (loose || status.isLoading) return null;
  return <p className="pdf-text-status small muted" title="How much of this file's text the notebook search has read">{pdfTextLine(status.data)}</p>;
}
