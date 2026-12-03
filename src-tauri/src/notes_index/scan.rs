//! The part of a search that cannot be asked of the full-text index (OBS-1 stage B): `line:`, `section:` and `/regex/` look at
//! the text of a page. They run as an SQL function (`hm_post`) over the pages the rest of the query lets through, and the
//! number of pages they read is capped. Regexes use the `regex` crate: linear time, no look-around and no back-references.
use super::query::{MARK_CLOSE, MARK_OPEN};
use super::syntax::Node;
use regex::{Regex, RegexBuilder};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};

/// Pages whose text one search reads for `line:`, `section:` and `/regex/`. A page past this is left out of the results.
pub const MAX_SCANNED: usize = 5000;
/// Matches kept per page.
const MAX_MATCHES: usize = 3;
/// Characters of a matching line shown around its first match.
const CLIP: usize = 160;

/// Where a page matched `line:`, `section:` or a regex, for the results.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct LineMatch {
    /// `line`, `section` or `regex`.
    pub kind: &'static str,
    /// The heading of the section (empty for text before the first heading, and for `line` and `regex`).
    pub heading: String,
    /// The matching line, with the matched words between `MARK_OPEN` and `MARK_CLOSE`.
    pub text: String,
    /// The matching line's number in the page text (from 0), for a PDF hit to find its page: `text` may be clipped, so it cannot
    /// be searched for. Not sent to the webview.
    #[serde(skip)]
    pub line: Option<usize>,
}

/// The number (from 0) of `line`, a slice of `body` taken by `lines()`, among the lines of `body`.
fn line_number(body: &str, line: &str) -> Option<usize> {
    let at = (line.as_ptr() as usize).checked_sub(body.as_ptr() as usize).filter(|at| *at <= body.len())?;
    Some(body.as_bytes()[..at].iter().filter(|b| **b == b'\n').count())
}

/// A pattern the way Obsidian reads it: letter case does not matter and `^` and `$` stand at every line. None when it does
/// not compile or is too large for one search.
pub fn regex_of(pattern: &str) -> Option<Regex> {
    RegexBuilder::new(pattern).case_insensitive(true).multi_line(true).size_limit(1 << 20).dfa_size_limit(4 << 20).build().ok()
}

/// A word or phrase as a case-insensitive substring test.
fn literal(text: &str) -> Option<Regex> {
    let parts: Vec<String> = text.split_whitespace().map(regex::escape).collect();
    regex_of(&parts.join(r"\s+"))
}

enum Test {
    Has(Regex),
    Not(Box<Test>),
    And(Vec<Test>),
    Or(Vec<Test>),
}

impl Test {
    fn of(node: &Node, marks: &mut Vec<Regex>, positive: bool) -> Option<Test> {
        Some(match node {
            Node::Word { text, .. } | Node::Phrase { text, .. } => {
                let re = literal(text)?;
                if positive {
                    marks.push(re.clone());
                }
                Test::Has(re)
            }
            Node::Regex(p) => {
                let re = regex_of(p)?;
                if positive {
                    marks.push(re.clone());
                }
                Test::Has(re)
            }
            Node::Not(n) => Test::Not(Box::new(Test::of(n, marks, false)?)),
            Node::And(v) => Test::And(v.iter().map(|n| Test::of(n, marks, positive)).collect::<Option<_>>()?),
            Node::Or(v) => Test::Or(v.iter().map(|n| Test::of(n, marks, positive)).collect::<Option<_>>()?),
            _ => return None,
        })
    }

    fn holds(&self, text: &str) -> bool {
        match self {
            Test::Has(re) => re.is_match(text),
            Test::Not(t) => !t.holds(text),
            Test::And(v) => v.iter().all(|t| t.holds(text)),
            Test::Or(v) => v.iter().any(|t| t.holds(text)),
        }
    }
}

/// One `line:`, `section:` or `/regex/` of the query, ready to run.
pub enum Post {
    Regex(Regex),
    Line(Test2),
    Section(Test2),
    /// A node that did not compile (it cannot happen for a parsed query): matches nothing.
    Never,
}

pub struct Test2 {
    test: Test,
    marks: Vec<Regex>,
}

impl Post {
    pub fn compile(node: &Node) -> Post {
        let inner = |n: &Node| {
            let mut marks = Vec::new();
            Test::of(n, &mut marks, true).map(|test| Test2 { test, marks })
        };
        match node {
            Node::Regex(p) => regex_of(p).map(Post::Regex).unwrap_or(Post::Never),
            Node::Line(n) => inner(n).map(Post::Line).unwrap_or(Post::Never),
            Node::Section(n) => inner(n).map(Post::Section).unwrap_or(Post::Never),
            _ => Post::Never,
        }
    }

    /// The first place in a page's text where this matches, or None.
    pub fn find(&self, body: &str, heads: &str) -> Option<LineMatch> {
        match self {
            Post::Never => None,
            Post::Regex(re) => {
                let m = re.find(body)?;
                let from = body[..m.start()].rfind('\n').map_or(0, |i| i + 1);
                let to = body[m.start()..].find('\n').map_or(body.len(), |i| m.start() + i);
                let end = m.end().min(to);
                Some(LineMatch { kind: "regex", heading: String::new(), text: marked(&body[from..to], &[(m.start() - from, end - from)]), line: line_number(body, &body[from..to]) })
            }
            Post::Line(t) => {
                let line = body.lines().find(|l| t.test.holds(l))?;
                Some(LineMatch { kind: "line", heading: String::new(), text: marked(line, &ranges(&t.marks, line)), line: line_number(body, line) })
            }
            Post::Section(t) => {
                for (heading, lines) in sections(body, heads) {
                    let text = lines.join("\n");
                    if !t.test.holds(&text) {
                        continue;
                    }
                    // The first line with one of the words in it, else the first line.
                    let shown = lines.iter().find(|l| !ranges(&t.marks, l).is_empty()).or(lines.first()).copied().unwrap_or("");
                    return Some(LineMatch { kind: "section", heading, text: marked(shown, &ranges(&t.marks, shown)), line: line_number(body, shown) });
                }
                None
            }
        }
    }
}

/// The text of a page cut at its headings: the lines before the first heading (with no heading), then each heading with the
/// lines up to the next one. `heads` is the body line of each heading, as the extractor found them (`heads` table), so a
/// paragraph that repeats a heading's words does not move a boundary.
pub fn sections<'a>(body: &'a str, heads: &str) -> Vec<(String, Vec<&'a str>)> {
    let at: HashSet<usize> = heads.split(',').filter_map(|n| n.trim().parse().ok()).collect();
    let mut out: Vec<(String, Vec<&str>)> = vec![(String::new(), Vec::new())];
    for (i, line) in body.lines().enumerate() {
        if at.contains(&i) {
            out.push((line.to_string(), Vec::new()));
        }
        if let Some(last) = out.last_mut() {
            last.1.push(line);
        }
    }
    out.retain(|(h, lines)| !h.is_empty() || !lines.is_empty());
    out
}

fn ranges(marks: &[Regex], text: &str) -> Vec<(usize, usize)> {
    marks.iter().flat_map(|re| re.find_iter(text).filter(|m| m.start() < m.end()).map(|m| (m.start(), m.end()))).collect()
}

/// `text` cut to the neighbourhood of the first range, with every range that is inside the cut marked.
fn marked(text: &str, found: &[(usize, usize)]) -> String {
    let text_clean: String;
    let text = if text.contains([MARK_OPEN, MARK_CLOSE]) {
        // Page text never carries the marks (they are control characters); if it does, keep the offsets and drop them.
        text_clean = text.replace([MARK_OPEN, MARK_CLOSE], " ");
        text_clean.as_str()
    } else {
        text
    };
    let mut found: Vec<(usize, usize)> = found.iter().copied().filter(|(a, b)| a < b && *b <= text.len()).collect();
    found.sort();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (a, b) in found {
        match merged.last_mut() {
            Some(last) if a <= last.1 => last.1 = last.1.max(b),
            _ => merged.push((a, b)),
        }
    }
    let first = merged.first().map_or(0, |r| r.0);
    let mut from = first.saturating_sub(CLIP / 4);
    while !text.is_char_boundary(from) {
        from -= 1;
    }
    let mut to = (from + CLIP).min(text.len());
    while !text.is_char_boundary(to) {
        to += 1;
    }
    let mut out = String::new();
    if from > 0 {
        out.push('…');
    }
    let mut at = from;
    for (a, b) in merged.into_iter().filter(|(a, b)| *a >= from && *b <= to) {
        out.push_str(&text[at..a]);
        out.push(MARK_OPEN);
        out.push_str(&text[a..b]);
        out.push(MARK_CLOSE);
        at = b;
    }
    out.push_str(&text[at..to]);
    if to < text.len() {
        out.push('…');
    }
    out
}

/// What the SQL function remembers while one search runs.
pub struct Scan {
    cap: usize,
    seen: HashSet<i64>,
    /// Pages the function refused to read because `MAX_SCANNED` was reached; they are left out of the results.
    pub skipped: HashSet<i64>,
    /// How many times the text of a page was read and tested.
    pub reads: usize,
    pub matches: HashMap<i64, Vec<LineMatch>>,
}

impl Scan {
    pub fn new(cap: usize) -> Scan {
        Scan { cap, seen: HashSet::new(), skipped: HashSet::new(), reads: 0, matches: HashMap::new() }
    }

    /// True when `page` may be read: it was read already, or the cap is not reached. A page refused is remembered.
    pub fn admit(&mut self, page: i64) -> bool {
        if self.skipped.contains(&page) {
            return false;
        }
        if self.seen.contains(&page) {
            return true;
        }
        if self.seen.len() >= self.cap {
            self.skipped.insert(page);
            return false;
        }
        self.seen.insert(page);
        true
    }

    pub fn note(&mut self, page: i64, found: LineMatch) {
        let list = self.matches.entry(page).or_default();
        if list.len() < MAX_MATCHES && !list.contains(&found) {
            list.push(found);
        }
    }
}

pub type Shared = Arc<Mutex<Scan>>;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notes_index::syntax::parse;

    fn post(q: &str) -> Post {
        Post::compile(&parse(q).unwrap())
    }
    fn plain(s: &str) -> String {
        s.replace([MARK_OPEN, MARK_CLOSE], "|")
    }

    #[test]
    fn a_line_needs_all_its_terms_on_one_line_in_any_letter_case() {
        let body = "Alpha is here\nBeta only\nalpha and BETA together\nend";
        let found = post("line:(alpha beta)").find(body, "").unwrap();
        assert_eq!((found.kind, plain(&found.text)), ("line", "|alpha| and |BETA| together".to_string()));
        assert!(post("line:(alpha gamma)").find(body, "").is_none());
        let not = post("line:(alpha -beta)").find(body, "").unwrap();
        assert_eq!(plain(&not.text), "|Alpha| is here");
        let phrase = post("line:\"and beta\"").find(body, "").unwrap();
        assert_eq!(plain(&phrase.text), "alpha |and BETA| together");
    }

    #[test]
    fn a_section_holds_its_terms_between_two_headings_and_shows_the_heading() {
        let body = "intro line\nPlans\nship the beta\nbudget notes\nRisks\nthe beta may slip";
        let headings = "1,4";
        let found = post("section:(beta budget)").find(body, headings).unwrap();
        assert_eq!((found.kind, found.heading.as_str(), plain(&found.text)), ("section", "Plans", "ship the |beta|".to_string()));
        assert!(post("section:(beta intro)").find(body, headings).is_none(), "intro is in another section");
        let risks = post("section:(beta slip)").find(body, headings).unwrap();
        assert_eq!(risks.heading, "Risks");
        let before = post("section:intro").find(body, headings).unwrap();
        assert_eq!(before.heading, "");
        assert_eq!(sections(body, headings).len(), 3);
        assert_eq!(sections("a\nb", "").len(), 1);
        // A paragraph that says the heading before the heading itself does not move the boundary.
        let tricky = "intro\nRisks\nreal text\nRisks\nmitigation";
        let cut = sections(tricky, "3");
        assert_eq!(cut.len(), 2);
        assert_eq!((cut[1].0.as_str(), cut[1].1.len()), ("Risks", 2));
        assert!(post("section:(intro mitigation)").find(tricky, "3").is_none());
    }

    #[test]
    fn a_regex_is_case_insensitive_matches_per_line_and_marks_the_match() {
        let body = "first\nrelease 2.0 notes\nlast";
        let found = post("/release \\d\\.\\d/").find(body, "").unwrap();
        assert_eq!((found.kind, plain(&found.text)), ("regex", "|release 2.0| notes".to_string()));
        assert!(post("/^notes/").find(body, "").is_none());
        assert!(post("/^last$/").find(body, "").is_some(), "^ and $ stand at every line");
        assert!(post("/RELEASE/").find(body, "").is_some());
        assert!(regex_of("(a").is_none());
        assert!(regex_of("(?=a)").is_none(), "no look-around in this engine");
        assert!(regex_of("a{1000}{1000}").is_none(), "too large to compile");
    }

    #[test]
    fn marks_survive_multibyte_text_and_long_lines() {
        let line = format!("{}needle{}", "é".repeat(200), "日".repeat(200));
        let shown = Post::compile(&parse("line:needle").unwrap()).find(&line, "").unwrap().text;
        assert!(shown.contains(&format!("{MARK_OPEN}needle{MARK_CLOSE}")), "{shown}");
        assert!(shown.starts_with('…') && shown.ends_with('…'));
        assert!(shown.chars().count() < 260);
    }

    #[test]
    fn the_scan_cap_admits_the_first_pages_and_refuses_the_rest() {
        let mut scan = Scan::new(MAX_SCANNED);
        assert!((0..MAX_SCANNED as i64).all(|p| scan.admit(p)));
        assert!(scan.admit(0), "a page already read stays readable");
        assert!(!scan.admit(MAX_SCANNED as i64));
        assert!(!scan.admit(MAX_SCANNED as i64), "and stays refused");
        assert_eq!(scan.skipped.len(), 1);
    }
}
