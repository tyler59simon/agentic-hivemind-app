// PDF-3 Stage B: the status line of a PDF's text in the search index (pages read, no text layer, truncated, engine missing,
// or an error with its reason). A file opened from outside every notebook is not in the index and has no line.
// Stage C: beside it, the "Recognize text" offer for a scan, the progress of a running job with Cancel, and how the last job ended.
import { useQuery } from "@tanstack/react-query";
import type { FileRef } from "../../documents/keys";
import { classify } from "../../lib/errors";
import { pdfTextLine, pdfTextQuery } from "../../lib/noteindex";
import { isLoose } from "../../lib/opens";
import { cancelOcr, jobFor, ocrInfoQuery, ocrLine, ocrOffer, startOcr, useOcr } from "./ocr";

export function PdfTextStatus({ file }: { file: FileRef }) {
  const loose = isLoose(file);
  // A file the index answered for with no row (not read yet) is asked about again until it has one; a failed answer is not.
  const status = useQuery({ ...pdfTextQuery(file.notebook, file.path), enabled: !loose, refetchInterval: (q) => (q.state.status === "success" && !q.state.data ? 10_000 : false) });
  const info = useQuery({ ...ocrInfoQuery(), enabled: !loose });
  const any = useOcr((s) => s.job);
  const job = jobFor(any, file);
  if (loose || status.isLoading) return null;
  if (status.isError) return <p className="pdf-text-status small muted" title="The notebook search could not say how much of this file's text it has read">Text status unavailable: {classify(status.error).message}</p>;
  const running = job?.state === "running";
  const elsewhere = any?.state === "running" && !job;
  // No offer on a platform without an engine; a missing language is explained when the job is asked to run.
  const offer = !running && ocrOffer(status.data) && info.data?.supported !== false;
  const ended = job && !running && job.message ? job : null;
  return (
    <div className="pdf-text-row">
      <p className="pdf-text-status small muted" title="How much of this file's text the notebook search has read">{pdfTextLine(status.data)}</p>
      {running && <span className="small muted" role="status">{ocrLine(job)}</span>}
      {running && <button type="button" onClick={() => void cancelOcr()} title="Stop after the page being read; the pages done are kept">Cancel</button>}
      {offer && <button type="button" disabled={elsewhere} onClick={() => void startOcr(file)} title={elsewhere ? "Text recognition is running for another file" : "Read the text of the pages that have none, so search finds this file. The PDF is not changed."}>Recognize text</button>}
      {ended && <span className={`small ${ended.state === "error" ? "error" : "muted"}`}>{ended.message}</span>}
    </div>
  );
}
