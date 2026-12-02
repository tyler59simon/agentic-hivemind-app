//! The search syntax of notebook pages (OBS-1 stage B), read as Obsidian reads it: words, `"phrases"`, `-exclusion`, `OR`,
//! parentheses, and the operators `path:`, `file:`, `tag:`, `line:`, `section:`, `content:`, `[prop:value]` and `/regex/`.
//!
//! `parse` turns the text into a `Node` tree and never fails: anything that is not valid syntax (an unclosed quote or
//! bracket, a regex that does not compile, an operator with no value, an `OR` with a side missing) becomes plain words or is
//! dropped. The words that reach the full-text index are rendered by `fts_expr`, every one inside quotes, so nothing the
//! user types is ever FTS5 syntax. Living Memory's own search does not use this module.

/// How many parentheses deep a group may nest. A `(` past this depth is ignored: its words join the enclosing group.
pub const MAX_DEPTH: usize = 6;

#[derive(Debug, Clone, PartialEq)]
pub enum Node {
    /// A word of the full-text index. `prefix` matches words that start with it; `content` limits it to the body.
    Word { text: String, prefix: bool, content: bool },
    Phrase { text: String, content: bool },
    /// `/pattern/`, run over the text of the candidate pages.
    Regex(String),
    /// A substring of the page's path.
    Path(String),
    /// A substring of the page's file name.
    File(String),
    /// A tag, which also matches the tags below it (`a` matches `a/b`).
    Tag(String),
    /// A front matter property: the key (any letter case) and, when given, a substring of a value.
    Prop { key: String, value: Option<String> },
    /// All of the inner terms on one line of the page's text.
    Line(Box<Node>),
    /// All of the inner terms in one section: the text under one heading, up to the next heading.
    Section(Box<Node>),
    Not(Box<Node>),
    And(Vec<Node>),
    Or(Vec<Node>),
}

struct Parser {
    s: Vec<char>,
    i: usize,
    /// `(` past `MAX_DEPTH` that were skipped, so the same number of `)` are skipped too.
    ignored: usize,
    /// Inside `line:( )` and `section:( )`: only words, phrases and regexes, no operators.
    text_only: bool,
}

const OPERATORS: [&str; 6] = ["path", "file", "tag", "line", "section", "content"];

/// The tree for `input`, or None when it holds nothing a search can use.
pub fn parse(input: &str) -> Option<Node> {
    let mut p = Parser { s: input.chars().collect(), i: 0, ignored: 0, text_only: false };
    let mut root = p.or(0)?;
    let leaves = count_leaves(&root);
    if leaves > 0 {
        let mut at = leaves - 1;
        prefix_leaf(&mut root, &mut at);
    }
    Some(root)
}

/// The positive words and phrases in reading order.
fn count_leaves(node: &Node) -> usize {
    match node {
        Node::Word { .. } | Node::Phrase { .. } => 1,
        Node::And(v) | Node::Or(v) => v.iter().map(count_leaves).sum(),
        _ => 0,
    }
}

/// Make the leaf numbered `*at` a prefix when it is a word: it is the one the user is still typing.
fn prefix_leaf(node: &mut Node, at: &mut usize) {
    match node {
        Node::Word { prefix, .. } => {
            if *at == 0 {
                *prefix = true;
            }
            *at = at.wrapping_sub(1);
        }
        Node::Phrase { .. } => *at = at.wrapping_sub(1),
        Node::And(v) | Node::Or(v) => v.iter_mut().for_each(|n| prefix_leaf(n, at)),
        _ => {}
    }
}

impl Parser {
    fn peek(&self) -> Option<char> {
        self.s.get(self.i).copied()
    }

    fn skip_space(&mut self) {
        while self.peek().is_some_and(char::is_whitespace) {
            self.i += 1;
        }
    }

    fn at_or(&self) -> bool {
        self.s.get(self.i) == Some(&'O') && self.s.get(self.i + 1) == Some(&'R') && self.s.get(self.i + 2).is_none_or(|c| c.is_whitespace() || *c == '(')
    }

    /// Alternatives separated by `OR`; an `OR` with nothing on one side is dropped.
    fn or(&mut self, depth: usize) -> Option<Node> {
        let mut alternatives = Vec::new();
        loop {
            if let Some(n) = self.and(depth) {
                alternatives.push(n);
            }
            if self.at_or() {
                self.i += 2;
                continue;
            }
            break;
        }
        match alternatives.len() {
            0 => None,
            1 => alternatives.pop(),
            _ => Some(Node::Or(alternatives)),
        }
    }

    /// Terms that must all match, up to an `OR`, a `)` that closes the group, or the end.
    fn and(&mut self, depth: usize) -> Option<Node> {
        let mut terms = Vec::new();
        loop {
            self.skip_space();
            match self.peek() {
                None => break,
                Some(')') => {
                    if self.ignored > 0 {
                        self.ignored -= 1;
                        self.i += 1;
                    } else if depth > 0 {
                        break;
                    } else {
                        self.i += 1;
                    }
                }
                Some(_) if self.at_or() => break,
                Some(_) => {
                    if let Some(n) = self.unit(depth) {
                        terms.push(n);
                    }
                }
            }
        }
        match terms.len() {
            0 => None,
            1 => terms.pop(),
            _ => Some(Node::And(terms)),
        }
    }

    /// One term, with its `-` when it has one.
    fn unit(&mut self, depth: usize) -> Option<Node> {
        if self.peek() == Some('-') {
            self.i += 1;
            if self.peek().is_none_or(char::is_whitespace) {
                return None;
            }
            return self.base(depth).map(|n| Node::Not(Box::new(n)));
        }
        self.base(depth)
    }

    fn base(&mut self, depth: usize) -> Option<Node> {
        let found = match self.peek()? {
            '(' => return self.group(depth),
            '"' => {
                let text = self.quoted();
                return phrase(text, false);
            }
            '/' => self.regex(),
            '[' => self.prop(),
            c if c.is_ascii_alphabetic() && !self.text_only => self.operator(depth),
            _ => None,
        };
        if found.is_some() {
            return found;
        }
        // Not a form of its own: a plain word, up to a space, a quote or a parenthesis.
        let text = self.token();
        word(&text, false)
    }

    fn group(&mut self, depth: usize) -> Option<Node> {
        self.i += 1;
        if depth + 1 > MAX_DEPTH {
            self.ignored += 1;
            return None;
        }
        let inner = self.or(depth + 1);
        if self.peek() == Some(')') {
            self.i += 1;
        }
        inner
    }

    /// A `"` ... `"` run (the closing quote may be missing), with the quotes taken off.
    fn quoted(&mut self) -> String {
        self.i += 1;
        let from = self.i;
        while self.peek().is_some_and(|c| c != '"') {
            self.i += 1;
        }
        let text: String = self.s[from..self.i].iter().collect();
        if self.peek() == Some('"') {
            self.i += 1;
        }
        text
    }

    /// Characters up to a space, a quote or a parenthesis; at least one is taken.
    fn token(&mut self) -> String {
        let from = self.i;
        while self.peek().is_some_and(|c| !c.is_whitespace() && !matches!(c, '"' | '(' | ')')) {
            self.i += 1;
        }
        if self.i == from {
            self.i += 1;
        }
        self.s[from..self.i].iter().collect()
    }

    /// `/pattern/`: the closing `/` is the first unescaped one followed by a space, a `)` or the end. A pattern the regex engine
    /// refuses is not a regex: it is left to be read as words.
    fn regex(&mut self) -> Option<Node> {
        let mut k = self.i + 1;
        while k < self.s.len() {
            match self.s[k] {
                '\\' => k += 2,
                '/' if k > self.i + 1 && self.s.get(k + 1).is_none_or(|c| c.is_whitespace() || *c == ')') => {
                    let pattern: String = self.s[self.i + 1..k].iter().collect();
                    if super::scan::regex_of(&pattern).is_none() {
                        return None;
                    }
                    self.i = k + 1;
                    return Some(Node::Regex(pattern));
                }
                _ => k += 1,
            }
        }
        None
    }

    /// `[key]` or `[key:value]`. Nothing is taken when there is no `]`, or for `[[wikilink]]` text.
    fn prop(&mut self) -> Option<Node> {
        let close = (self.i + 1..self.s.len()).find(|k| self.s[*k] == ']')?;
        let inner: String = self.s[self.i + 1..close].iter().collect();
        if inner.starts_with('[') {
            return None;
        }
        let (key, value) = match inner.split_once(':') {
            Some((k, v)) => (k.trim(), Some(v.trim().trim_matches('"').trim().to_string()).filter(|v| !v.is_empty())),
            None => (inner.trim(), None),
        };
        if key.is_empty() {
            return None;
        }
        self.i = close + 1;
        Some(Node::Prop { key: key.to_string(), value })
    }

    /// `name:value` for one of `OPERATORS`; nothing is taken (and `self.i` is left moved, for `base` to rewind) when it is not
    /// one or has no value.
    fn operator(&mut self, depth: usize) -> Option<Node> {
        let from = self.i;
        let mut k = from;
        while self.s.get(k).is_some_and(char::is_ascii_alphabetic) {
            k += 1;
        }
        if self.s.get(k) != Some(&':') {
            return None;
        }
        let name: String = self.s[from..k].iter().collect::<String>().to_ascii_lowercase();
        if !OPERATORS.contains(&name.as_str()) {
            return None;
        }
        self.i = k + 1;
        let scoped = matches!(name.as_str(), "line" | "section" | "content");
        let value = match self.peek() {
            Some('"') => Value::Text(self.quoted(), true),
            Some('(') if scoped => {
                let was = std::mem::replace(&mut self.text_only, true);
                let inner = self.group(depth);
                self.text_only = was;
                Value::Group(inner)
            }
            Some(c) if !c.is_whitespace() && c != ')' && c != '(' => {
                let from = self.i;
                while self.peek().is_some_and(|c| !c.is_whitespace() && !matches!(c, ')' | '"')) {
                    self.i += 1;
                }
                Value::Text(self.s[from..self.i].iter().collect(), false)
            }
            _ => return Some(self.rewind(from)),
        };
        let text = |v: &Value| match v {
            Value::Text(t, _) => t.trim().to_string(),
            Value::Group(_) => String::new(),
        };
        let node = match name.as_str() {
            "path" => Some(Node::Path(text(&value).replace('\\', "/"))),
            "file" => Some(Node::File(text(&value))),
            "tag" => Some(Node::Tag(text(&value))),
            "line" | "section" => {
                let inner = match value {
                    Value::Group(g) => g,
                    Value::Text(t, true) => phrase(t, false),
                    Value::Text(t, false) => word(&t, false),
                };
                inner.map(|n| if name == "line" { Node::Line(Box::new(n)) } else { Node::Section(Box::new(n)) })
            }
            _ => {
                let mut inner = match value {
                    Value::Group(g) => g,
                    Value::Text(t, true) => phrase(t, true),
                    Value::Text(t, false) => word(&t, true),
                };
                if let Some(n) = inner.as_mut() {
                    in_body(n);
                }
                inner
            }
        };
        match node {
            Some(Node::Path(t) | Node::File(t) | Node::Tag(t)) if t.trim_matches(['#', '/']).is_empty() => Some(self.rewind(from)),
            Some(n) => Some(n),
            None => Some(self.rewind(from)),
        }
    }

    /// An operator with no usable value reads as its text, a word.
    fn rewind(&mut self, from: usize) -> Node {
        self.i = from;
        let text = self.token();
        word(&text, false).unwrap_or(Node::Word { text: "?".into(), prefix: false, content: false })
    }
}

enum Value {
    Text(String, bool),
    Group(Option<Node>),
}

/// Limit every word and phrase under `node` to the page body (`content:`).
fn in_body(node: &mut Node) {
    match node {
        Node::Word { content, .. } | Node::Phrase { content, .. } => *content = true,
        Node::Not(n) => in_body(n),
        Node::And(v) | Node::Or(v) => v.iter_mut().for_each(in_body),
        _ => {}
    }
}

fn has_text(s: &str) -> bool {
    s.chars().any(char::is_alphanumeric)
}

/// A bare word; a trailing `*` makes it a prefix. None when it holds no letter or digit.
fn word(text: &str, content: bool) -> Option<Node> {
    let prefix = text.ends_with('*');
    let text = text.trim_end_matches('*');
    has_text(text).then(|| Node::Word { text: text.to_string(), prefix, content })
}

fn phrase(text: String, content: bool) -> Option<Node> {
    has_text(&text).then(|| Node::Phrase { text: text.trim().to_string(), content })
}

// ---- the full-text part ----------------------------------------------------------------------------------------------

/// True when `node` is only words and phrases joined by AND and OR, so one FTS5 expression says all of it.
pub fn fts_pure(node: &Node) -> bool {
    match node {
        Node::Word { .. } | Node::Phrase { .. } => true,
        Node::And(v) | Node::Or(v) => v.iter().all(fts_pure),
        _ => false,
    }
}

fn quote(text: &str) -> String {
    format!("\"{}\"", text.replace('"', "\"\""))
}

fn scoped(leaf: String, content: bool) -> String {
    if content { format!("{{body}} : ({leaf})") } else { leaf }
}

/// The FTS5 MATCH expression for a node that is `fts_pure`. Every word and phrase is one quoted string, so `-`, `*` inside a
/// word, `NEAR`, `AND`, `:` and `^` are only text. Anything that is not pure is left out, and an empty string is returned when
/// nothing is left.
pub fn fts_expr(node: &Node) -> String {
    match node {
        Node::Word { text, prefix, content } => scoped(format!("{}{}", quote(text), if *prefix { "*" } else { "" }), *content),
        Node::Phrase { text, content } => scoped(quote(text), *content),
        Node::And(v) | Node::Or(v) => {
            let parts: Vec<String> = v.iter().map(fts_expr).filter(|s| !s.is_empty()).collect();
            match (node, parts.len()) {
                (_, 0) => String::new(),
                (_, 1) => parts.into_iter().next().unwrap_or_default(),
                (Node::Or(_), _) => format!("({})", parts.join(" OR ")),
                _ => format!("({})", parts.join(" AND ")),
            }
        }
        _ => String::new(),
    }
}

/// The words and phrases the results should show marked: those outside any exclusion, anywhere in the tree.
pub fn positive_words(node: &Node, out: &mut Vec<Node>) {
    match node {
        Node::Word { .. } | Node::Phrase { .. } => out.push(node.clone()),
        Node::And(v) | Node::Or(v) => v.iter().for_each(|n| positive_words(n, out)),
        _ => {}
    }
}

/// True when the tree holds anything beyond plain words and phrases (an operator, an exclusion, an `OR`).
pub fn has_operators(node: &Node) -> bool {
    match node {
        Node::Word { content, .. } | Node::Phrase { content, .. } => *content,
        Node::And(v) => v.iter().any(has_operators),
        _ => true,
    }
}

/// True when running `node` needs the text of the pages (a line, a section or a regex somewhere in it).
pub fn needs_scan(node: &Node) -> bool {
    match node {
        Node::Regex(_) | Node::Line(_) | Node::Section(_) => true,
        Node::Not(n) => needs_scan(n),
        Node::And(v) | Node::Or(v) => v.iter().any(needs_scan),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(text: &str) -> Node {
        Node::Word { text: text.into(), prefix: false, content: false }
    }
    fn wp(text: &str) -> Node {
        Node::Word { text: text.into(), prefix: true, content: false }
    }
    fn not(n: Node) -> Node {
        Node::Not(Box::new(n))
    }

    #[test]
    fn words_are_anded_and_the_last_one_is_a_prefix() {
        assert_eq!(parse("plan"), Some(wp("plan")));
        assert_eq!(parse("  quarterly   plan "), Some(Node::And(vec![w("quarterly"), wp("plan")])));
        assert_eq!(parse("fo* bar"), Some(Node::And(vec![wp("fo"), wp("bar")])));
        assert_eq!(parse(""), None);
        assert_eq!(parse("   "), None);
        assert_eq!(parse("* - ( ) \"\""), None);
    }

    #[test]
    fn phrases_and_exclusions() {
        assert_eq!(parse("\"exact phrase\" more"), Some(Node::And(vec![Node::Phrase { text: "exact phrase".into(), content: false }, wp("more")])));
        assert_eq!(parse("a -b"), Some(Node::And(vec![wp("a"), not(w("b"))])));
        assert_eq!(parse("a -\"two words\""), Some(Node::And(vec![wp("a"), not(Node::Phrase { text: "two words".into(), content: false })])));
        assert_eq!(parse("a-b"), Some(wp("a-b")), "a dash inside a word is text");
        assert_eq!(parse("- a"), Some(wp("a")), "a dash with a space after it is nothing");
        assert_eq!(parse("-"), None);
        assert_eq!(parse("-tag:x"), Some(not(Node::Tag("x".into()))));
        assert_eq!(parse("-(a b)"), Some(not(Node::And(vec![w("a"), w("b")]))));
        assert_eq!(parse("-/ab+/"), Some(not(Node::Regex("ab+".into()))));
        assert_eq!(parse("-[status:done]"), Some(not(Node::Prop { key: "status".into(), value: Some("done".into()) })));
    }

    #[test]
    fn or_binds_looser_than_and_and_an_or_with_a_missing_side_is_dropped() {
        assert_eq!(parse("a b OR c"), Some(Node::Or(vec![Node::And(vec![w("a"), w("b")]), wp("c")])));
        assert_eq!(parse("a OR b OR c"), Some(Node::Or(vec![w("a"), w("b"), wp("c")])));
        assert_eq!(parse("a OR"), Some(wp("a")));
        assert_eq!(parse("OR a"), Some(wp("a")));
        assert_eq!(parse("a OR OR b"), Some(Node::Or(vec![w("a"), wp("b")])));
        assert_eq!(parse("OR"), None);
        assert_eq!(parse("a or b"), Some(Node::And(vec![w("a"), w("or"), wp("b")])), "only upper case OR is the operator");
        assert_eq!(parse("ORANGE"), Some(wp("ORANGE")));
    }

    #[test]
    fn parentheses_group_and_nest_up_to_the_depth_limit() {
        assert_eq!(parse("(a OR b) c"), Some(Node::And(vec![Node::Or(vec![w("a"), w("b")]), wp("c")])));
        assert_eq!(parse("x ((a OR b) c)"), Some(Node::And(vec![w("x"), Node::And(vec![Node::Or(vec![w("a"), w("b")]), wp("c")])])));
        assert_eq!(parse("(unbalanced"), Some(wp("unbalanced")));
        assert_eq!(parse("unbalanced)"), Some(wp("unbalanced")));
        assert_eq!(parse("()"), None);
        assert_eq!(parse("((()))"), None);
        // Past the limit the parentheses are ignored and the words join the enclosing group.
        let deep = format!("{}a b{}", "(".repeat(MAX_DEPTH + 3), ")".repeat(MAX_DEPTH + 3));
        assert_eq!(parse(&deep), Some(Node::And(vec![w("a"), wp("b")])));
        let at_limit = format!("{}a{}", "(".repeat(MAX_DEPTH), ")".repeat(MAX_DEPTH));
        assert_eq!(parse(&at_limit), Some(wp("a")));
    }

    #[test]
    fn path_file_tag_and_content_take_a_word_or_a_quoted_phrase() {
        assert_eq!(parse("path:Archive/Old"), Some(Node::Path("Archive/Old".into())));
        assert_eq!(parse("path:\"my folder/sub\" x"), Some(Node::And(vec![Node::Path("my folder/sub".into()), wp("x")])));
        assert_eq!(parse("path:a\\b"), Some(Node::Path("a/b".into())));
        assert_eq!(parse("file:road"), Some(Node::File("road".into())));
        assert_eq!(parse("FILE:road"), Some(Node::File("road".into())));
        assert_eq!(parse("tag:#plan"), Some(Node::Tag("#plan".into())));
        assert_eq!(parse("tag:a/b"), Some(Node::Tag("a/b".into())));
        assert_eq!(parse("content:goals"), Some(Node::Word { text: "goals".into(), prefix: true, content: true }));
        assert_eq!(parse("content:\"a b\""), Some(Node::Phrase { text: "a b".into(), content: true }));
        let inner = parse("content:(a OR b)").unwrap();
        assert!(matches!(&inner, Node::Or(v) if v.iter().all(|n| matches!(n, Node::Word { content: true, .. }))));
        assert_eq!(parse("path:(a)"), Some(Node::And(vec![w("path:"), wp("a")])), "path: takes no group");
    }

    #[test]
    fn an_operator_with_no_value_or_an_unknown_one_is_plain_text() {
        assert_eq!(parse("tag:"), Some(wp("tag:")));
        assert_eq!(parse("tag:#"), Some(wp("tag:#")));
        assert_eq!(parse("path: x"), Some(Node::And(vec![w("path:"), wp("x")])));
        assert_eq!(parse("match-case: x"), Some(Node::And(vec![w("match-case:"), wp("x")])));
        assert_eq!(parse("col:val"), Some(wp("col:val")));
        assert_eq!(parse("a:b"), Some(wp("a:b")));
        assert_eq!(parse("line:"), Some(wp("line:")));
    }

    #[test]
    fn line_and_section_hold_all_their_terms_and_read_no_operators_inside() {
        assert_eq!(parse("line:(a b)"), Some(Node::Line(Box::new(Node::And(vec![w("a"), w("b")])))));
        assert_eq!(parse("section:(a -b)"), Some(Node::Section(Box::new(Node::And(vec![w("a"), not(w("b"))])))));
        assert_eq!(parse("line:word"), Some(Node::Line(Box::new(w("word")))));
        assert_eq!(parse("line:\"two words\""), Some(Node::Line(Box::new(Node::Phrase { text: "two words".into(), content: false }))));
        assert_eq!(parse("line:(a tag:x)"), Some(Node::Line(Box::new(Node::And(vec![w("a"), w("tag:x")])))));
        assert_eq!(parse("line:(a /b+/)"), Some(Node::Line(Box::new(Node::And(vec![w("a"), Node::Regex("b+".into())])))));
        assert_eq!(parse("line:()"), Some(wp("line:")));
        // The words inside a line are not the prefix being typed.
        assert!(!matches!(parse("line:(a b)"), Some(Node::Line(inner)) if matches!(*inner, Node::And(ref v) if matches!(v[1], Node::Word { prefix: true, .. }))));
    }

    #[test]
    fn properties_with_and_without_a_value() {
        assert_eq!(parse("[status]"), Some(Node::Prop { key: "status".into(), value: None }));
        assert_eq!(parse("[Status:In progress]"), Some(Node::Prop { key: "Status".into(), value: Some("In progress".into()) }));
        assert_eq!(parse("[status:\"done\"]"), Some(Node::Prop { key: "status".into(), value: Some("done".into()) }));
        assert_eq!(parse("[status:]"), Some(Node::Prop { key: "status".into(), value: None }));
        assert_eq!(parse("[unclosed"), Some(wp("[unclosed")));
        assert_eq!(parse("[]"), None);
        assert_eq!(parse("[[Wiki link]]"), Some(Node::And(vec![w("[[Wiki"), wp("link]]")])));
    }

    #[test]
    fn a_regex_ends_at_a_slash_before_a_space_or_the_end_and_a_bad_one_is_words() {
        assert_eq!(parse("/ab+c/"), Some(Node::Regex("ab+c".into())));
        assert_eq!(parse("/a b/ x"), Some(Node::And(vec![Node::Regex("a b".into()), wp("x")])));
        assert_eq!(parse("/a\\/b/"), Some(Node::Regex("a\\/b".into())));
        assert_eq!(parse("(/x/ OR y)"), Some(Node::Or(vec![Node::Regex("x".into()), wp("y")])));
        assert_eq!(parse("/usr/bin"), Some(wp("/usr/bin")), "a path is not a regex");
        assert_eq!(parse("//"), None);
        assert_eq!(parse("/unclosed"), Some(wp("/unclosed")));
        assert_eq!(parse("/a(b/"), Some(Node::And(vec![w("/a"), wp("b/")])), "a pattern that does not compile is words");
    }

    #[test]
    fn nothing_typed_can_panic_or_leave_fts_syntax_unquoted() {
        for input in [
            "\"", "\"\"", "'", "*", "**", "-", "--", "- -quarterly", "NEAR", "NEAR(quarterly goals, 5)", "AND", "OR", "NOT quarterly", "(", ")", "((()))", "\"unbalanced q",
            "quarterly\"", "title:quarterly", "{title}: x", "^quarterly", "a*b", "\u{0}", "\\", "%", "_", "col:", ":", "\"a\" \"b", "😀", "/", "/(/", "[", "]", "[:]", "-/", "path:", "tag:\"",
            "line:(", "section:(a", "content:(", "a OR (b", "))((", "x:\"y",
        ] {
            let Some(node) = parse(input) else { continue };
            let mut pure = Vec::new();
            fn collect(n: &Node, out: &mut Vec<String>) {
                match n {
                    Node::Not(inner) => collect(inner, out),
                    Node::And(v) | Node::Or(v) => v.iter().for_each(|c| collect(c, out)),
                    Node::Line(n) | Node::Section(n) => collect(n, out),
                    n if fts_pure(n) => out.push(fts_expr(n)),
                    _ => {}
                }
            }
            collect(&node, &mut pure);
            for expr in pure {
                // Outside the quoted strings only spaces, stars, parentheses, OR and a column filter may stand.
                let outside: String = expr.split('"').enumerate().filter(|(i, _)| i % 2 == 0).map(|(_, s)| s).collect();
                let outside = outside.replace("{body} :", "").replace(" OR ", " ").replace(" AND ", " ");
                assert!(outside.chars().all(|c| matches!(c, ' ' | '*' | '(' | ')')), "{input:?} -> {expr}");
            }
        }
    }

    #[test]
    fn fts_text_is_always_quoted_whatever_the_user_types() {
        assert_eq!(fts_expr(&parse("a\"b").unwrap()), "(\"a\" AND \"b\")");
        assert_eq!(fts_expr(&parse("\"has * star: ^ NEAR AND\"").unwrap()), "\"has * star: ^ NEAR AND\"");
        assert_eq!(fts_expr(&parse("NEAR").unwrap()), "\"NEAR\"*");
        assert_eq!(fts_expr(&parse("AND OR x").unwrap()), "(\"AND\" OR \"x\"*)");
        assert_eq!(fts_expr(&parse("a:b").unwrap()), "\"a:b\"*");
        assert_eq!(fts_expr(&parse("x^").unwrap()), "\"x^\"*");
        assert_eq!(fts_expr(&parse("star*").unwrap()), "\"star\"*");
        assert_eq!(fts_expr(&parse("(a OR b) c").unwrap()), "((\"a\" OR \"b\") AND \"c\"*)");
        assert_eq!(fts_expr(&parse("content:goals").unwrap()), "{body} : (\"goals\"*)");
        assert_eq!(fts_expr(&Node::Word { text: "q\"uote".into(), prefix: false, content: false }), "\"q\"\"uote\"");
        assert_eq!(fts_expr(&parse("tag:x").unwrap()), "");
    }

    #[test]
    fn helpers_tell_what_a_tree_needs() {
        assert!(!has_operators(&parse("a b").unwrap()));
        assert!(has_operators(&parse("a -b").unwrap()));
        assert!(has_operators(&parse("a OR b").unwrap()));
        assert!(has_operators(&parse("content:a").unwrap()));
        assert!(needs_scan(&parse("a /b/").unwrap()));
        assert!(needs_scan(&parse("-line:(a b)").unwrap()));
        assert!(!needs_scan(&parse("a tag:x path:y [p]").unwrap()));
        let mut out = Vec::new();
        positive_words(&parse("a -b (c OR \"d e\") tag:x").unwrap(), &mut out);
        assert_eq!(out.len(), 3);
    }
}
