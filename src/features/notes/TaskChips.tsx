// The Tasks plugin marks of a task (OBS-2 Stage C) as chips, for the Tasks view and the Dataview TASK block: the status when it is
// not plain to do or done, the recurrence, and the start, scheduled, created, done and cancelled dates. The due date and the priority
// have chips of their own in the views.
import type { StatusType } from "./tasks";

export interface ChipMarks {
  statusType?: StatusType;
  scheduled?: string | null; start?: string | null; created?: string | null; doneDate?: string | null; cancelled?: string | null; recurrence?: string | null;
}

const STATUS_NAMES: Partial<Record<StatusType, string>> = { IN_PROGRESS: "in progress", CANCELLED: "cancelled" };

export function TaskChips({ marks, skip = [] }: { marks: ChipMarks; skip?: string[] }) {
  const shows: [string, string, string | null | undefined, string][] = [
    ["repeat", "Recurrence", marks.recurrence, ""], ["start", "Start date", marks.start, "starts "], ["scheduled", "Scheduled date", marks.scheduled, "scheduled "],
    ["created", "Created date", marks.created, "created "], ["completion", "Done date", marks.doneDate, "done "], ["cancelled", "Cancelled date", marks.cancelled, "cancelled "],
  ];
  const status = marks.statusType && STATUS_NAMES[marks.statusType];
  return (
    <>
      {status && <span className={`chip small status-${marks.statusType!.toLowerCase().replace("_", "-")}`} title="Status">{status}</span>}
      {shows.filter(([key, , value]) => value && !skip.includes(key)).map(([key, title, value, label]) => <span key={key} className="chip small" title={title}>{label}{value}</span>)}
    </>
  );
}
