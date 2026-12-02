//! Where a page names another page without linking to it (OBS-1 stage C). `locate` reads the page's own text (not the index's
//! plain-text body, which has lost the link and code markup) and returns each occurrence of a name with its line and column, so
//! the Link button can wrap exactly that occurrence. It never reports text in front matter, fenced or indented code, a code
//! span, an existing link or embed, an HTML tag or autolink, a bare URL, a `#tag` or a `^block` id.

/// One occurrence of a page name in a page's text.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    /// 0-based line of the page text (LF line endings).
    pub line: u32,
    /// Start and end of the match in the line, in UTF-16 code units (as the webview counts).
    pub start: u32,
    pub end: u32,
    /// The text as the page writes it.
    pub matched: String,
    /// The page name or alias it matched, as written in the page's name or front matter.
    pub name: String,
    pub alias: bool,
    /// The whole line.
    pub text: String,
}

/// The first line index after the front matter block (0 when there is none).
fn front_end(lines: &[&str]) -> usize {
    if lines.first().map(|l| l.trim_end()) != Some("---") {
        return 0;
    }
    match lines.iter().skip(1).position(|l| matches!(l.trim_end(), "---" | "...")) {
        Some(end) => end + 2,
        None => 0,
    }
}

fn list_item(line: &str) -> bool {
    let t = line.trim_start();
    let mut chars = t.chars();
    match chars.next() {
        Some('-' | '*' | '+') => matches!(chars.next(), Some(' ' | '\t')),
        Some(c) if c.is_ascii_digit() => {
            let rest = t.trim_start_matches(|c: char| c.is_ascii_digit());
            let mut r = rest.chars();
            matches!(r.next(), Some('.' | ')')) && matches!(r.next(), Some(' ' | '\t'))
        }
        _ => false,
    }
}

fn indented(line: &str) -> bool {
    line.starts_with('\t') || line.starts_with("    ")
}

fn tag_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '_' | '-' | '/')
}

/// Which characters of one line must not be touched.
fn blocked(c: &[char]) -> Vec<bool> {
    let n = c.len();
    let mut b = vec![false; n];
    let mut mask = |from: usize, to: usize, b: &mut Vec<bool>| {
        for slot in b.iter_mut().take(to.min(n)).skip(from) {
            *slot = true;
        }
    };
    let find = |from: usize, pat: &[char]| -> Option<usize> { (from..n.saturating_sub(pat.len() - 1)).find(|&i| c[i..i + pat.len()] == *pat) };
    let mut i = 0;
    while i < n {
        match c[i] {
            '`' => {
                let run = c[i..].iter().take_while(|x| **x == '`').count();
                let mut j = i + run;
                let mut end = None;
                while j < n {
                    if c[j] == '`' {
                        let r = c[j..].iter().take_while(|x| **x == '`').count();
                        if r == run {
                            end = Some(j + r);
                            break;
                        }
                        j += r;
                    } else {
                        j += 1;
                    }
                }
                match end {
                    Some(e) => { mask(i, e, &mut b); i = e; }
                    None => i += run,
                }
            }
            '[' => {
                if c.get(i + 1) == Some(&'[') {
                    // [[wikilink]] or ![[embed]]: the whole thing.
                    if let Some(e) = find(i + 2, &[']', ']']) {
                        let from = if i > 0 && c[i - 1] == '!' { i - 1 } else { i };
                        mask(from, e + 2, &mut b);
                        i = e + 2;
                        continue;
                    }
                } else if let Some(close) = (i + 1..n).find(|&k| c[k] == ']') {
                    // [text](dest) and [text][ref]: both the text and the destination.
                    let end = match c.get(close + 1) {
                        Some('(') => (close + 2..n).find(|&k| c[k] == ')').map(|k| k + 1),
                        Some('[') => (close + 2..n).find(|&k| c[k] == ']').map(|k| k + 1),
                        _ => None,
                    };
                    if let Some(e) = end {
                        let from = if i > 0 && c[i - 1] == '!' { i - 1 } else { i };
                        mask(from, e, &mut b);
                        i = e;
                        continue;
                    }
                }
                i += 1;
            }
            '<' if c.get(i + 1).is_some_and(|x| x.is_alphabetic() || matches!(x, '/' | '!')) => match (i + 1..n).find(|&k| c[k] == '>') {
                Some(e) => { mask(i, e + 1, &mut b); i = e + 1; }
                None => i += 1,
            },
            '^' if (i == 0 || c[i - 1].is_whitespace()) && c.get(i + 1).is_some_and(|x| x.is_ascii_alphanumeric() || *x == '-') => {
                let e = (i + 1..n).find(|&k| !(c[k].is_ascii_alphanumeric() || c[k] == '-')).unwrap_or(n);
                mask(i, e, &mut b);
                i = e;
            }
            '#' if (i == 0 || c[i - 1].is_whitespace()) && c.get(i + 1).is_some_and(|x| tag_char(*x)) => {
                let e = (i + 1..n).find(|&k| !tag_char(c[k])).unwrap_or(n);
                mask(i, e, &mut b);
                i = e;
            }
            ':' if c.get(i + 1) == Some(&'/') && c.get(i + 2) == Some(&'/') => {
                // A bare URL: back up over its scheme, run to the next space.
                let from = (0..i).rev().take_while(|&k| c[k].is_ascii_alphanumeric() || matches!(c[k], '+' | '.' | '-')).last().unwrap_or(i);
                let e = (i..n).find(|&k| c[k].is_whitespace() || matches!(c[k], ')' | '>')).unwrap_or(n);
                mask(from, e, &mut b);
                i = e;
            }
            _ => i += 1,
        }
    }
    b
}

fn same(a: char, b: char) -> bool {
    a == b || a.to_lowercase().eq(b.to_lowercase())
}

/// How many characters of `line` from `at` spell `name` (ignoring case, a run of spaces for a space), or None.
fn spell(line: &[char], at: usize, name: &[char]) -> Option<usize> {
    let mut i = at;
    for n in name {
        if n.is_whitespace() {
            if !line.get(i).is_some_and(|c| c.is_whitespace()) {
                return None;
            }
            while line.get(i).is_some_and(|c| c.is_whitespace()) {
                i += 1;
            }
        } else {
            if !line.get(i).is_some_and(|c| same(*c, *n)) {
                return None;
            }
            i += 1;
        }
    }
    Some(i - at)
}

/// The occurrences of `names` (each with whether it is an alias) in `text`, in page order, at most `max`. A name matches whole
/// words only. Longer names are tried first, so `Q4 map` wins over a shorter name inside it.
pub fn locate(text: &str, names: &[(String, bool)], max: usize) -> Vec<Found> {
    let mut sorted: Vec<(Vec<char>, &str, bool)> = names.iter().filter(|(n, _)| !n.trim().is_empty()).map(|(n, a)| (n.trim().chars().collect(), n.trim(), *a)).collect();
    sorted.sort_by(|x, y| y.0.len().cmp(&x.0.len()).then(x.2.cmp(&y.2)));
    let lines: Vec<&str> = text.split('\n').collect();
    let mut out = Vec::new();
    let mut fence: Option<(char, usize)> = None;
    let mut in_list = false;
    let mut code_run = false;
    let mut prev_blank = true;
    for (no, raw) in lines.iter().enumerate().skip(front_end(&lines)) {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let trimmed = line.trim_start();
        let ticks = trimmed.chars().next().filter(|c| matches!(c, '`' | '~')).map(|ch| (ch, trimmed.chars().take_while(|x| *x == ch).count())).filter(|(_, k)| *k >= 3);
        if let Some((ch, size)) = ticks {
            match fence {
                None => { fence = Some((ch, size)); prev_blank = false; continue; }
                Some((open, k)) if open == ch && size >= k && trimmed.trim_start_matches(ch).trim().is_empty() => { fence = None; prev_blank = false; continue; }
                _ => {}
            }
        }
        if fence.is_some() {
            continue;
        }
        let blank = line.trim().is_empty();
        if blank {
            prev_blank = true;
            code_run = false;
            continue;
        }
        let code = indented(line) && !in_list && (prev_blank || code_run);
        if !indented(line) {
            in_list = list_item(line);
        }
        code_run = code;
        prev_blank = false;
        if code {
            continue;
        }
        let chars: Vec<char> = line.chars().collect();
        let skip = blocked(&chars);
        let mut i = 0;
        while i < chars.len() && out.len() < max {
            let word_start = i == 0 || !chars[i - 1].is_alphanumeric();
            let hit = if !skip[i] && word_start && !matches!(i.checked_sub(1).map(|p| chars[p]), Some('^' | '#')) {
                sorted.iter().find_map(|(name, shown, alias)| {
                    let len = spell(&chars, i, name)?;
                    let end = i + len;
                    let clear = !skip[i..end].iter().any(|x| *x) && chars.get(end).map_or(true, |c| !c.is_alphanumeric());
                    clear.then_some((len, *shown, *alias))
                })
            } else {
                None
            };
            match hit {
                Some((len, name, alias)) => {
                    let utf16 = |upto: usize| chars[..upto].iter().map(|c| c.len_utf16() as u32).sum::<u32>();
                    out.push(Found {
                        line: no as u32,
                        start: utf16(i),
                        end: utf16(i + len),
                        matched: chars[i..i + len].iter().collect(),
                        name: name.to_string(),
                        alias,
                        text: line.to_string(),
                    });
                    i += len;
                }
                None => i += 1,
            }
        }
        if out.len() >= max {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(of: &[&str]) -> Vec<(String, bool)> {
        of.iter().enumerate().map(|(i, n)| (n.to_string(), i > 0)).collect()
    }

    fn at(text: &str, of: &[&str]) -> Vec<(u32, u32, u32, String)> {
        locate(text, &names(of), 50).into_iter().map(|f| (f.line, f.start, f.end, f.matched)).collect()
    }

    #[test]
    fn a_mention_carries_its_line_and_columns_and_the_text_as_written() {
        let found = at("# Notes\nThe costs are high. Costs again; Cost is not it.", &["Costs"]);
        assert_eq!(found, [(1, 4, 9, "costs".into()), (1, 20, 25, "Costs".into())]);
    }

    #[test]
    fn columns_count_utf16_units_so_a_picture_before_the_name_does_not_shift_it() {
        let found = at("\u{1F600} Costs", &["Costs"]);
        // The emoji is two UTF-16 units, then a space.
        assert_eq!(found, [(0, 3, 8, "Costs".into())]);
    }

    #[test]
    fn an_alias_matches_and_says_so_and_a_longer_name_wins_inside_a_shorter_one() {
        let all = locate("See the Master plan and the plan.", &[("Plan".into(), false), ("Master plan".into(), true)], 10);
        assert_eq!(all.len(), 2);
        assert_eq!((all[0].matched.as_str(), all[0].alias, all[0].name.as_str()), ("Master plan", true, "Master plan"));
        assert_eq!((all[1].matched.as_str(), all[1].alias), ("plan", false));
    }

    #[test]
    fn front_matter_code_links_tags_urls_and_block_ids_are_not_mentions() {
        let text = "---\ntitle: Costs\naliases: [Costs]\n---\n\
Costs real.\n\
A `Costs` span and ``Costs`` double.\n\
A [[Costs]] link and ![[Costs]] embed and [Costs](Costs.md) and [see](Costs.md).\n\
A <Costs> tag, https://x.test/Costs/a and #Costs.\n\
Paragraph ^costs\n\
```\nCosts in a fence\n```\n\
~~~\nCosts in tildes\n~~~\n\
\n    Costs in indented code\n\
\n- item\n    Costs in a list continuation\n\
End Costs.";
        let found = at(text, &["Costs"]);
        let lines: Vec<u32> = found.iter().map(|f| f.0).collect();
        // Line 4 (real mention), the list continuation (a list, not code), and the last line.
        assert_eq!(lines, [4, 19, 20], "{found:?}");
    }

    #[test]
    fn only_whole_words_match_and_a_name_inside_another_word_is_left() {
        assert!(at("Costly and Costs2 and ACosts", &["Costs"]).is_empty());
        assert_eq!(at("(Costs), Costs.", &["Costs"]).len(), 2);
    }

    #[test]
    fn the_cap_stops_the_scan() {
        assert_eq!(locate(&"Costs\n".repeat(30), &names(&["Costs"]), 5).len(), 5);
    }
}
