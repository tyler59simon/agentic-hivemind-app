// A small "?" in the search panel that lists the search operators of notebook pages (OBS-1 stage B). The syntax itself is
// read by the index (src-tauri/src/notes_index/syntax.rs); Living Memory notes keep their own syntax.
import { CircleHelp } from "lucide-react";
import { useId, useState } from "react";

export const SYNTAX: { syntax: string; means: string }[] = [
  { syntax: "word1 word2", means: "pages with all the words" },
  { syntax: '"exact phrase"', means: "the words next to each other" },
  { syntax: "-word  -\"a phrase\"  -tag:x", means: "leave out pages that match" },
  { syntax: "a OR b", means: "either one (AND binds tighter than OR)" },
  { syntax: "(a OR b) c", means: "group terms; up to 6 levels deep" },
  { syntax: "path:Projects/Q1", means: "part of the folder path" },
  { syntax: "file:roadmap", means: "part of the file name" },
  { syntax: "tag:#plan", means: "a tag and the tags below it (plan/q1)" },
  { syntax: "[status:done]  [status]", means: "a front matter property, with part of a value or any value" },
  { syntax: "content:word", means: "the text of the page only, not its name or tags" },
  { syntax: "line:(a b)", means: "all the words on one line" },
  { syntax: "section:(a b)", means: "all the words under one heading" },
  { syntax: "/re\\d+/", means: "a regular expression on the text (no look-around)" },
];

/** The "?" button and the list it opens. */
export function SyntaxHelp() {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="search-help">
      <button type="button" className="ghost" aria-expanded={open} aria-controls={id} aria-label="Search syntax" title="Search syntax" onClick={() => setOpen(!open)}>
        <CircleHelp size="1.1em" aria-hidden />
      </button>
      {open && (
        <div id={id} role="region" aria-label="Search syntax" className="search-help-body">
          <p className="muted small">These work on notebook pages. Memory notes use their own search and read your text as typed.</p>
          <dl>
            {SYNTAX.map((row) => (
              <div key={row.syntax}><dt><code>{row.syntax}</code></dt><dd className="muted small">{row.means}</dd></div>
            ))}
          </dl>
          <p className="muted small">line:, section: and a regex read the text of the pages the other terms leave, up to 5000 of them.</p>
        </div>
      )}
    </div>
  );
}
