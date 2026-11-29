// What an HTML or Word export could not carry over, shown once the file is saved (DOCOS-1E), in the style of the Markdown
// export's report (richActions.tsx). An export that carried everything shows nothing but its "Saved" toast.
import { create } from "zustand";
import { Modal } from "../../ui/Modal";

export interface ShownReport { title: string; name: string; report: string[] }

export const useExportReport = create<{ shown: ShownReport | null }>(() => ({ shown: null }));

export function ExportedReport({ title, name, report, onClose }: ShownReport & { onClose: () => void }) {
  return (
    <Modal title={title} onClose={onClose}>
      <p>Saved as <code>{name}</code>.</p>
      <p>The file cannot hold everything, so these were left out or written as text:</p>
      <ul className="plain-list" aria-label="Left out or written as text">
        {report.map((line) => <li key={line}>{line}</li>)}
      </ul>
      <div className="actions"><button className="primary" onClick={onClose}>Close</button></div>
    </Modal>
  );
}
