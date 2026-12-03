//! Reading the tasks and properties tables (NS-7B): the Tasks list, and the saved queries of the Notes page. A query is
//! evaluated here over the folder notebooks' pages with the rules Living Memory's `doc query` had before CON-18 removed it
//! (2026-11-24): every condition must hold, a property with several values holds when any value does, comparisons are numeric when both sides are numbers
//! and by lower-case text otherwise, and a page without the sort key comes last.
use rusqlite::types::Value as Sql;
use rusqlite::{params_from_iter, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::HashMap;

/// The most pages a query returns, and the most tasks the Tasks list reads.
pub const MAX_ROWS: usize = 1000;
pub const MAX_TASKS: usize = 5000;
/// Conditions and sort keys one query may have (Living Memory's limits are 20 and 5).
pub const MAX_WHERE: usize = 10;
pub const MAX_SORT: usize = 5;

fn like_escape(text: &str) -> String {
    text.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_")
}

// ---- tasks ---------------------------------------------------------------------------------------------------------

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct TaskFilters {
    pub notebook: Option<String>,
    /// `Some(false)` for open tasks only, `Some(true)` for done ones only.
    pub done: Option<bool>,
    /// Pages and tasks whose text holds this, ignoring case.
    pub text: Option<String>,
    pub limit: Option<usize>,
    /// Conditions every returned task meets (OBS-2 Stage D, `tasks` blocks); see `TaskCond`.
    pub conds: Vec<TaskCond>,
}

/// Conditions a `tasks` block's filters are narrowed with in the index. All of them must hold. The webview still checks every
/// filter on the rows it gets, so a condition here only has to keep every task the filter keeps (it may keep more).
#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct TaskCond {
    /// `due`, `scheduled`, `start`, `created`, `done` or `cancelled` (the date columns), `statusType`, `priority`, `recurrence`, or
    /// `path`, `heading` and `tag` (a text the task, its page path or its heading holds).
    pub field: String,
    /// Dates: `before`, `after`, `on`, `onOrBefore`, `onOrAfter`, `has`, `none`. `statusType` and `priority`: `is`, `isNot`.
    /// `recurrence`: `has`. Text: `includes`.
    pub op: String,
    #[serde(default)]
    pub value: Option<String>,
}

/// The most conditions one request may carry.
pub const MAX_TASK_CONDS: usize = 40;

/// The SQL of one condition, with its value pushed on `args`. An unknown field or operator is an error: the column comes from a
/// fixed list, never from the request's text.
fn task_cond(cond: &TaskCond, args: &mut Vec<Sql>) -> Result<String, String> {
    let bad = || format!("The task condition {} {} is not one the index reads", cond.field, cond.op);
    let value = || cond.value.clone().filter(|v| !v.is_empty()).ok_or_else(bad);
    let mut push = |v: String| {
        args.push(Sql::Text(v));
        args.len()
    };
    let date = match cond.field.as_str() {
        "due" => Some("t.due"),
        "scheduled" => Some("t.scheduled"),
        "start" => Some("t.start_date"),
        "created" => Some("t.created"),
        "done" => Some("t.done_date"),
        "cancelled" => Some("t.cancelled"),
        _ => None,
    };
    if let Some(col) = date {
        let cmp = match cond.op.as_str() {
            "has" => return Ok(format!("{col} IS NOT NULL")),
            "none" => return Ok(format!("{col} IS NULL")),
            "before" => "<",
            "after" => ">",
            "on" => "=",
            "onOrBefore" => "<=",
            "onOrAfter" => ">=",
            _ => return Err(bad()),
        };
        let n = push(value()?);
        // A task with no start date can start at any time, so a comparison on `start` keeps it (the Tasks plugin's rule).
        return Ok(if cond.field == "start" { format!("({col} IS NULL OR {col} {cmp} ?{n})") } else { format!("{col} {cmp} ?{n}") });
    }
    match (cond.field.as_str(), cond.op.as_str()) {
        ("statusType", "is") => Ok(format!("t.status_type = ?{}", push(value()?))),
        ("statusType", "isNot") => Ok(format!("t.status_type != ?{}", push(value()?))),
        ("priority", "is") => {
            let v = value()?;
            if v == "none" { Ok("t.priority IS NULL".into()) } else { Ok(format!("t.priority = ?{}", push(v))) }
        }
        ("priority", "isNot") => {
            let v = value()?;
            if v == "none" { Ok("t.priority IS NOT NULL".into()) } else { Ok(format!("(t.priority IS NULL OR t.priority != ?{})", push(v))) }
        }
        ("recurrence", "has") => Ok("t.recurrence IS NOT NULL".into()),
        ("path", "includes") => Ok(format!("p.path LIKE ?{} ESCAPE '\\'", push(format!("%{}%", like_escape(&value()?))))),
        ("heading", "includes") => Ok(format!("t.heading LIKE ?{} ESCAPE '\\'", push(format!("%{}%", like_escape(&value()?))))),
        ("tag", "includes") => Ok(format!("t.text LIKE ?{} ESCAPE '\\'", push(format!("%{}%", like_escape(&value()?))))),
        _ => Err(bad()),
    }
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskRow {
    pub notebook: String,
    pub path: String,
    pub title: String,
    pub line: u32,
    pub done: bool,
    pub text: String,
    pub due: Option<String>,
    pub owner: Option<String>,
    pub priority: Option<String>,
    /// The character in the box and its type: `TODO`, `DONE`, `IN_PROGRESS` or `CANCELLED`.
    pub status: String,
    pub status_type: String,
    pub scheduled: Option<String>,
    pub start: Option<String>,
    pub created: Option<String>,
    pub done_date: Option<String>,
    pub cancelled: Option<String>,
    pub recurrence: Option<String>,
    /// The text of the nearest heading above the task.
    pub heading: Option<String>,
    /// The hash of the page when it was indexed: a write checks it against the file.
    pub sha256: String,
}

/// The tasks of the indexed pages, open before done, then by due date (those with none last), notebook, page and line: the
/// order `doc tasks` had before CON-18 removed it.
pub fn tasks(conn: &Connection, filters: &TaskFilters) -> rusqlite::Result<Vec<TaskRow>> {
    let mut sql = String::from("SELECT p.notebook, p.path, p.title, t.line, t.done, t.text, t.due, t.owner, t.priority, p.sha256, t.status, t.status_type, t.scheduled, t.start_date, t.created, t.done_date, t.cancelled, t.recurrence, t.heading FROM tasks t JOIN pages p ON p.id = t.page WHERE 1 = 1");
    let mut args: Vec<Sql> = Vec::new();
    if let Some(v) = &filters.notebook {
        args.push(Sql::Text(v.clone()));
        sql.push_str(&format!(" AND p.notebook = ?{}", args.len()));
    }
    if let Some(done) = filters.done {
        sql.push_str(if done { " AND t.done = 1" } else { " AND t.done = 0 AND t.status_type != 'CANCELLED'" });
    }
    if let Some(text) = filters.text.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        args.push(Sql::Text(format!("%{}%", like_escape(text))));
        sql.push_str(&format!(" AND (t.text LIKE ?{0} ESCAPE '\\' OR p.title LIKE ?{0} ESCAPE '\\')", args.len()));
    }
    if filters.conds.len() > MAX_TASK_CONDS {
        return Err(rusqlite::Error::InvalidParameterName(format!("A task request may carry at most {MAX_TASK_CONDS} conditions")));
    }
    for cond in &filters.conds {
        let clause = task_cond(cond, &mut args).map_err(rusqlite::Error::InvalidParameterName)?;
        sql.push_str(" AND ");
        sql.push_str(&clause);
    }
    sql.push_str(&format!(" ORDER BY t.done, t.due IS NULL, t.due, p.notebook, p.path, t.line LIMIT {}", filters.limit.unwrap_or(MAX_TASKS).clamp(1, MAX_TASKS)));
    let mut stmt = conn.prepare(&sql)?;
    let rows = stmt.query_map(params_from_iter(args), |r| {
        Ok(TaskRow { notebook: r.get(0)?, path: r.get(1)?, title: r.get(2)?, line: r.get(3)?, done: r.get(4)?, text: r.get(5)?, due: r.get(6)?, owner: r.get(7)?, priority: r.get(8)?, sha256: r.get(9)?, status: r.get(10)?, status_type: r.get(11)?, scheduled: r.get(12)?, start: r.get(13)?, created: r.get(14)?, done_date: r.get(15)?, cancelled: r.get(16)?, recurrence: r.get(17)?, heading: r.get(18)? })
    })?;
    rows.collect()
}

// ---- queries -------------------------------------------------------------------------------------------------------

#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Source {
    /// Folder notebook ids; none means every one.
    pub notebooks: Vec<String>,
    /// A folder of the notebook: its pages and those of its subfolders.
    pub folder: Option<String>,
    pub tag: Option<String>,
}

#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct Cond {
    /// A frontmatter key, or one of the pseudo keys `title`, `path` and `notebook`.
    pub prop: String,
    /// `eq`, `ne`, `lt`, `le`, `gt`, `ge`, `contains`, `exists` or `missing`.
    pub op: String,
    #[serde(default)]
    pub value: Value,
}

#[derive(Deserialize, Debug, Clone, PartialEq)]
pub struct SortKey {
    pub prop: String,
    #[serde(default)]
    pub dir: String,
}

/// What the evaluator needs of a saved query (the webview keeps the rest: view, columns, grouping).
#[derive(Deserialize, Default, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Query {
    pub from: Source,
    pub r#where: Vec<Cond>,
    pub sort: Vec<SortKey>,
    pub limit: Option<usize>,
    /// Property types of the notebooks the query reads (OBS-2 Stage G): key as written to `text`, `multitext`, `number`,
    /// `checkbox`, `date`, `datetime`, `tags` or `aliases`. A key with a type compares by it; any other compares as before.
    pub types: HashMap<String, String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QueryRow {
    pub notebook: String,
    pub path: String,
    pub title: String,
    /// The hash of the page when it was indexed: a write checks it against the file.
    pub sha256: String,
    pub mtime_ms: i64,
    /// The file's creation time and size in bytes (a Base reads `file.ctime` and `file.size` from them).
    pub ctime_ms: i64,
    pub size: i64,
    /// The page's own properties: the value of a key with one value, the list of a key with several. Inline fields of the page
    /// (`key:: value` on a line that is not a list item) are among them under their Dataview name, unless the front matter has
    /// the key (OBS-2 stage B).
    pub props: serde_json::Map<String, Value>,
    /// The keys of `props` that came from inline fields: a table does not offer to edit them.
    pub inline: Vec<String>,
}

/// The name a query reads an inline field by: lower case, runs of spaces and `_` turned into `-` (`fieldName` in `inlineFields.ts`).
pub fn field_name(key: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for c in key.trim().to_lowercase().chars() {
        if c.is_whitespace() || c == '_' {
            gap = true;
        } else {
            if gap {
                out.push('-');
                gap = false;
            }
            out.push(c);
        }
    }
    if gap {
        out.push('-');
    }
    out
}

const OPS: [&str; 9] = ["eq", "ne", "lt", "le", "gt", "ge", "contains", "exists", "missing"];

fn number(text: &str) -> Option<f64> {
    text.trim().parse::<f64>().ok()
}

/// The text a condition's value stands for.
fn want_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// `_matches` of Living Memory: whether the values of a key meet `op` against `want`. A missing key holds `exists` never,
/// `missing` always, and `ne` too (nothing equals it).
pub fn matches(values: &[String], op: &str, want: &str) -> bool {
    matches_typed(values, op, want, None)
}

/// Days since 1970-01-01 of a civil date (proleptic Gregorian).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
}

/// The seconds since 1970 of `YYYY-MM-DD`, with an optional `THH:MM[:SS]` (a space may replace the `T`; a zone or fraction is
/// ignored), or None when the text is not a real date.
fn date_value(text: &str) -> Option<f64> {
    let t = text.trim();
    let year = t.get(0..4)?.parse::<i64>().ok()?;
    let month = t.get(5..7)?.parse::<i64>().ok()?;
    let day = t.get(8..10)?.parse::<i64>().ok()?;
    if t.as_bytes()[4] != b'-' || t.as_bytes()[7] != b'-' || !(1..=12).contains(&month) {
        return None;
    }
    let leap = year % 4 == 0 && (year % 100 != 0 || year % 400 == 0);
    let longest = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][(month - 1) as usize];
    if !(1..=longest).contains(&day) {
        return None;
    }
    let mut secs = days_from_civil(year, month, day) * 86_400;
    let rest = t.get(10..)?;
    if !rest.is_empty() {
        let time = rest.strip_prefix('T').or_else(|| rest.strip_prefix(' '))?;
        let hours = time.get(0..2)?.parse::<i64>().ok()?;
        let minutes = time.get(3..5)?.parse::<i64>().ok()?;
        if time.as_bytes()[2] != b':' || hours > 23 || minutes > 59 {
            return None;
        }
        let seconds = match time.get(5..) {
            Some(more) if more.starts_with(':') => more.get(1..3)?.parse::<i64>().ok().filter(|s| *s <= 59)?,
            _ => 0,
        };
        secs += hours * 3600 + minutes * 60 + seconds;
    }
    Some(secs as f64)
}

/// The number a value stands for under a property type: `text` kinds never (they compare as text, so `001` is not `1`), a
/// checkbox as 0 or 1, a date as seconds, anything else (a `number` or no type) as a number when it is one.
fn typed_number(ty: Option<&str>, text: &str) -> Option<f64> {
    match ty {
        Some("text" | "multitext" | "tags" | "aliases") => None,
        Some("checkbox") => match text.trim().to_lowercase().as_str() {
            "true" => Some(1.0),
            "false" => Some(0.0),
            _ => None,
        },
        Some("date" | "datetime") => date_value(text),
        _ => number(text),
    }
}

/// `matches` with the type of the property (OBS-2 Stage G): two values that are both numbers (dates, checkbox values) under it
/// compare by value, anything else by lower-case text.
pub fn matches_typed(values: &[String], op: &str, want: &str, ty: Option<&str>) -> bool {
    match op {
        "exists" => return !values.is_empty(),
        "missing" => return values.is_empty(),
        "contains" => return values.iter().any(|v| v.to_lowercase().contains(&want.to_lowercase())),
        _ => {}
    }
    for v in values {
        let ord = match (typed_number(ty, v), typed_number(ty, want)) {
            (Some(a), Some(b)) => a.partial_cmp(&b),
            _ => Some(v.to_lowercase().cmp(&want.to_lowercase())),
        };
        let Some(ord) = ord else { continue };
        let hit = match op {
            "eq" => ord == Ordering::Equal,
            "ne" => ord != Ordering::Equal,
            "lt" => ord == Ordering::Less,
            "le" => ord != Ordering::Greater,
            "gt" => ord == Ordering::Greater,
            "ge" => ord != Ordering::Less,
            _ => false,
        };
        if hit {
            return true;
        }
    }
    op == "ne" && values.is_empty()
}

pub fn check(q: &Query) -> Result<(), String> {
    if q.r#where.len() > MAX_WHERE || q.sort.len() > MAX_SORT {
        return Err(format!("A query has at most {MAX_WHERE} conditions and {MAX_SORT} sort keys"));
    }
    for c in &q.r#where {
        if !OPS.contains(&c.op.as_str()) {
            return Err(format!("\"{}\" is not a condition a query knows", c.op));
        }
        if c.prop.trim().is_empty() {
            return Err("A condition needs a property".into());
        }
    }
    for s in &q.sort {
        if s.prop.trim().is_empty() || !matches!(s.dir.as_str(), "" | "asc" | "desc") {
            return Err("A sort key is a property and asc or desc".into());
        }
    }
    Ok(())
}

/// The ordering key of a value: numbers first by value, then text by lower case.
fn sort_key(value: &str, ty: Option<&str>) -> (u8, f64, String) {
    match typed_number(ty, value) {
        Some(n) => (0, n, String::new()),
        None => (1, 0.0, value.to_lowercase()),
    }
}

fn compare(a: &str, b: &str, ty: Option<&str>) -> Ordering {
    let (x, y) = (sort_key(a, ty), sort_key(b, ty));
    x.0.cmp(&y.0).then(x.1.partial_cmp(&y.1).unwrap_or(Ordering::Equal)).then(x.2.cmp(&y.2))
}

struct Candidate {
    row: QueryRow,
    /// The values of every key the conditions and sorts can ask for, the pseudo keys included.
    seen: HashMap<String, Vec<String>>,
}

/// The `FROM ... WHERE` part of the pages a source names, and its arguments.
///
/// `pages` is for a Dataview source (OBS-2): a folder name that is also a page path (`Books/Dune`) keeps that page, and a tag keeps
/// the tags under it (`#a` holds `a/b`).
fn source_filter(from: &Source, pages: bool) -> (String, Vec<Sql>) {
    let mut filter = String::from(" FROM pages p WHERE p.kind = 'md'");
    let mut args: Vec<Sql> = Vec::new();
    if !from.notebooks.is_empty() {
        let marks: Vec<String> = from.notebooks.iter().map(|n| { args.push(Sql::Text(n.clone())); format!("?{}", args.len()) }).collect();
        filter.push_str(&format!(" AND p.notebook IN ({})", marks.join(", ")));
    }
    if let Some(folder) = from.folder.as_deref().map(|f| f.trim_matches('/')).filter(|f| !f.is_empty()) {
        args.push(Sql::Text(format!("{}/%", like_escape(folder))));
        let like = args.len();
        if pages {
            args.push(Sql::Text(format!("{folder}.md").to_lowercase()));
            args.push(Sql::Text(format!("{folder}.markdown").to_lowercase()));
            filter.push_str(&format!(" AND (p.path LIKE ?{like} ESCAPE '\\' OR lower(p.path) = ?{} OR lower(p.path) = ?{})", like + 1, like + 2));
        } else {
            filter.push_str(&format!(" AND p.path LIKE ?{like} ESCAPE '\\'"));
        }
    }
    if let Some(tag) = from.tag.as_deref().map(|t| t.trim().trim_start_matches('#').to_lowercase()).filter(|t| !t.is_empty()) {
        args.push(Sql::Text(tag.clone()));
        let exact = args.len();
        if pages {
            args.push(Sql::Text(format!("{}/%", like_escape(&tag))));
            filter.push_str(&format!(" AND EXISTS (SELECT 1 FROM tags t WHERE t.page = p.id AND (t.tag = ?{exact} OR t.tag LIKE ?{} ESCAPE '\\'))", exact + 1));
        } else {
            filter.push_str(&format!(" AND EXISTS (SELECT 1 FROM tags t WHERE t.page = p.id AND t.tag = ?{exact})"));
        }
    }
    (filter, args)
}

/// The type the query's map gives a property. The pseudo keys `title`, `path` and `notebook` are the page's own, never typed.
fn type_of<'a>(q: &'a Query, prop: &str) -> Option<&'a str> {
    if matches!(prop, "title" | "path" | "notebook") {
        return None;
    }
    q.types.get(prop).map(String::as_str)
}

/// The pages of the folder notebooks that meet the query (checked with `check`), sorted by its keys, at most its limit.
pub fn run(conn: &Connection, q: &Query) -> rusqlite::Result<Vec<QueryRow>> {
    let (filter, args) = source_filter(&q.from, false);
    let pages: Vec<(i64, QueryRow)> = {
        let mut stmt = conn.prepare(&format!("SELECT p.id, p.notebook, p.path, p.title, p.sha256, p.mtime_ms, p.ctime_ms, p.size{filter} ORDER BY p.notebook, p.path"))?;
        let rows = stmt
            .query_map(params_from_iter(args.iter()), |r| {
                Ok((r.get::<_, i64>(0)?, QueryRow { notebook: r.get(1)?, path: r.get(2)?, title: r.get(3)?, sha256: r.get(4)?, mtime_ms: r.get(5)?, ctime_ms: r.get(6)?, size: r.get(7)?, props: Default::default(), inline: Vec::new() }))
            })
            ?;
        rows.collect::<Result<_, _>>()?
    };
    // All the properties of those pages: the conditions and sorts read them, and the page row carries them to the webview.
    let mut props: HashMap<i64, Vec<(String, String)>> = HashMap::new();
    {
        let mut stmt = conn.prepare(&format!("SELECT page, key, value FROM props WHERE page IN (SELECT p.id{filter}) ORDER BY page, rowid"))?;
        let rows = stmt.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
        for row in rows {
            let (page, key, value) = row?;
            props.entry(page).or_default().push((key, value));
        }
    }
    // The inline fields of lines that are not list items, which a query reads as properties of the page.
    let mut inline: HashMap<i64, Vec<(String, String)>> = HashMap::new();
    {
        let mut stmt = conn.prepare(&format!("SELECT page, key, value FROM fields WHERE item = 0 AND page IN (SELECT p.id{filter}) ORDER BY page, rowid"))?;
        let rows = stmt.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?)))?;
        for row in rows {
            let (page, key, value) = row?;
            inline.entry(page).or_default().push((field_name(&key), value));
        }
    }
    let mut out: Vec<Candidate> = Vec::new();
    for (id, mut row) in pages {
        let mut own: HashMap<String, Vec<String>> = HashMap::new();
        for (key, value) in props.remove(&id).unwrap_or_default() {
            own.entry(key).or_default().push(value);
        }
        // A front matter key wins over an inline field of the same name; an inline key given twice is a list.
        let front: std::collections::HashSet<String> = own.keys().map(|k| field_name(k)).collect();
        for (name, value) in inline.remove(&id).unwrap_or_default() {
            if front.contains(&name) {
                // The front matter value is also the one a query finds under the Dataview name (`Status` as `status`); that name is
                // read-only, the key the YAML has stays the one an edit writes.
                if !own.contains_key(&name) {
                    let mut won: Vec<(String, Vec<String>)> = own.iter().filter(|(k, _)| field_name(k) == name).map(|(k, v)| (k.clone(), v.clone())).collect();
                    won.sort();
                    if let Some((_, values)) = won.into_iter().next() {
                        own.insert(name.clone(), values);
                        row.inline.push(name);
                    }
                }
                continue;
            }
            if !row.inline.contains(&name) {
                row.inline.push(name.clone());
            }
            own.entry(name).or_default().push(value);
        }
        let mut seen = own.clone();
        seen.insert("title".into(), vec![row.title.clone()]);
        seen.insert("path".into(), vec![row.path.clone()]);
        seen.insert("notebook".into(), vec![row.notebook.clone()]);
        let holds = q.r#where.iter().all(|c| matches_typed(seen.get(&c.prop).map(Vec::as_slice).unwrap_or(&[]), &c.op, &want_text(&c.value), type_of(q, &c.prop)));
        if !holds {
            continue;
        }
        for (key, mut values) in own {
            let value = if values.len() == 1 { Value::String(values.remove(0)) } else { Value::Array(values.into_iter().map(Value::String).collect()) };
            row.props.insert(key, value);
        }
        out.push(Candidate { row, seen });
    }
    for s in q.sort.iter().rev() {
        let desc = s.dir == "desc";
        let (mut present, absent): (Vec<Candidate>, Vec<Candidate>) = out.into_iter().partition(|c| c.seen.get(&s.prop).is_some_and(|v| !v.is_empty()));
        present.sort_by(|a, b| {
            let ord = compare(&a.seen[&s.prop][0], &b.seen[&s.prop][0], type_of(q, &s.prop));
            if desc { ord.reverse() } else { ord }
        });
        present.extend(absent);
        out = present;
    }
    Ok(out.into_iter().take(q.limit.unwrap_or(500).clamp(1, MAX_ROWS)).map(|c| c.row).collect())
}

/// A front matter key of a notebook and the number of its pages that have it.
#[derive(Serialize, Debug, Clone, PartialEq)]
pub struct PropertyKey {
    pub key: String,
    pub pages: u64,
}

/// The front matter keys of one notebook (or of all) with the pages that have each, most used first (OBS-2 Stage G).
pub fn property_keys(conn: &Connection, notebook: Option<&str>) -> rusqlite::Result<Vec<PropertyKey>> {
    let mut stmt = conn.prepare(
        "SELECT r.key, COUNT(DISTINCT r.page) AS n FROM props r JOIN pages p ON p.id = r.page WHERE ?1 IS NULL OR p.notebook = ?1 GROUP BY r.key ORDER BY n DESC, r.key LIMIT 2000",
    )?;
    let rows = stmt.query_map(rusqlite::params![notebook], |r| Ok(PropertyKey { key: r.get(0)?, pages: r.get::<_, i64>(1)? as u64 }))?;
    rows.collect()
}

// ---- Dataview-style queries (OBS-2) ----------------------------------------------------------------------------------

/// The most pages and tasks a Dataview block reads. A source with more says so (`truncated`).
pub const MAX_DQL_PAGES: usize = 5000;
pub const MAX_DQL_TASKS: usize = 20000;

#[derive(Deserialize, Default, Debug, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct DqlQuery {
    pub from: Source,
    /// Also return the task lines of those pages.
    pub tasks: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DqlField {
    pub line: u32,
    /// The field is on a list item or task line.
    pub item: bool,
    pub key: String,
    pub value: String,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DqlTask {
    pub line: u32,
    pub done: bool,
    pub text: String,
    pub due: Option<String>,
    pub owner: Option<String>,
    pub priority: Option<String>,
    pub status: String,
    pub status_type: String,
    pub scheduled: Option<String>,
    pub start: Option<String>,
    pub created: Option<String>,
    pub done_date: Option<String>,
    pub cancelled: Option<String>,
    pub recurrence: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DqlPage {
    pub notebook: String,
    pub path: String,
    pub title: String,
    pub sha256: String,
    pub mtime_ms: i64,
    /// When the file was made, and its size in bytes.
    pub ctime_ms: i64,
    pub size: i64,
    pub tags: Vec<String>,
    /// The front matter, as in a saved query's row.
    pub props: serde_json::Map<String, Value>,
    pub fields: Vec<DqlField>,
    pub tasks: Vec<DqlTask>,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DqlResult {
    pub pages: Vec<DqlPage>,
    /// The source held more pages or tasks than a block reads.
    pub truncated: bool,
}

/// The pages of a source with their tags, front matter, inline fields and (when asked) task lines, in notebook and path order.
pub fn dql(conn: &Connection, q: &DqlQuery) -> rusqlite::Result<DqlResult> {
    dql_capped(conn, q, MAX_DQL_PAGES, MAX_DQL_TASKS)
}

/// `dql` with its caps given, so a test can reach them.
pub fn dql_capped(conn: &Connection, q: &DqlQuery, max_pages: usize, max_tasks: usize) -> rusqlite::Result<DqlResult> {
    let (filter, args) = source_filter(&q.from, true);
    // The pages the cap keeps; every other read is of these pages only.
    let chosen = format!("SELECT p.id{filter} ORDER BY p.notebook, p.path LIMIT {max_pages}");
    let mut pages: Vec<(i64, DqlPage)> = Vec::new();
    let mut truncated = false;
    {
        let mut stmt = conn.prepare(&format!("SELECT p.id, p.notebook, p.path, p.title, p.sha256, p.mtime_ms, p.ctime_ms, p.size{filter} ORDER BY p.notebook, p.path LIMIT {}", max_pages + 1))?;
        let rows = stmt.query_map(params_from_iter(args.iter()), |r| {
            Ok((r.get::<_, i64>(0)?, DqlPage { notebook: r.get(1)?, path: r.get(2)?, title: r.get(3)?, sha256: r.get(4)?, mtime_ms: r.get(5)?, ctime_ms: r.get(6)?, size: r.get(7)?, tags: vec![], props: Default::default(), fields: vec![], tasks: vec![] }))
        })?;
        for row in rows {
            pages.push(row?);
        }
    }
    if pages.len() > max_pages {
        pages.truncate(max_pages);
        truncated = true;
    }
    let mut at: HashMap<i64, usize> = HashMap::new();
    for (i, (id, _)) in pages.iter().enumerate() {
        at.insert(*id, i);
    }
    {
        let mut stmt = conn.prepare(&format!("SELECT page, tag FROM tags WHERE page IN ({chosen}) ORDER BY page, tag"))?;
        for row in stmt.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))? {
            let (page, tag) = row?;
            if let Some(i) = at.get(&page) {
                pages[*i].1.tags.push(tag);
            }
        }
    }
    {
        let mut own: HashMap<i64, Vec<(String, String, bool)>> = HashMap::new();
        let mut stmt = conn.prepare(&format!("SELECT page, key, value, list FROM props WHERE page IN ({chosen}) ORDER BY page, rowid"))?;
        for row in stmt.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, i64>(3)? != 0)))? {
            let (page, key, value, list) = row?;
            own.entry(page).or_default().push((key, value, list));
        }
        for (page, pairs) in own {
            let Some(i) = at.get(&page) else { continue };
            let mut grouped: Vec<(String, Vec<String>, bool)> = Vec::new();
            for (key, value, list) in pairs {
                match grouped.iter_mut().find(|(k, _, _)| *k == key) {
                    Some((_, values, _)) => values.push(value),
                    None => grouped.push((key, vec![value], list)),
                }
            }
            for (key, mut values, list) in grouped {
                // A value written as a list stays a list when it holds one item.
                let value = if values.len() == 1 && !list { Value::String(values.remove(0)) } else { Value::Array(values.into_iter().map(Value::String).collect()) };
                pages[*i].1.props.insert(key, value);
            }
        }
    }
    {
        let mut stmt = conn.prepare(&format!("SELECT page, line, item, key, value FROM fields WHERE page IN ({chosen}) ORDER BY page, rowid"))?;
        for row in stmt.query_map(params_from_iter(args.iter()), |r| Ok((r.get::<_, i64>(0)?, DqlField { line: r.get(1)?, item: r.get::<_, i64>(2)? != 0, key: r.get(3)?, value: r.get(4)? })))? {
            let (page, field) = row?;
            if let Some(i) = at.get(&page) {
                pages[*i].1.fields.push(field);
            }
        }
    }
    if q.tasks {
        let mut stmt = conn.prepare(&format!("SELECT page, line, done, text, due, owner, priority, status, status_type, scheduled, start_date, created, done_date, cancelled, recurrence FROM tasks WHERE page IN ({chosen}) ORDER BY page, line"))?;
        let mut count = 0;
        for row in stmt.query_map(params_from_iter(args.iter()), |r| {
            Ok((r.get::<_, i64>(0)?, DqlTask { line: r.get(1)?, done: r.get::<_, i64>(2)? != 0, text: r.get(3)?, due: r.get(4)?, owner: r.get(5)?, priority: r.get(6)?, status: r.get(7)?, status_type: r.get(8)?, scheduled: r.get(9)?, start: r.get(10)?, created: r.get(11)?, done_date: r.get(12)?, cancelled: r.get(13)?, recurrence: r.get(14)? }))
        })? {
            let (page, task) = row?;
            count += 1;
            if count > max_tasks {
                truncated = true;
                break;
            }
            if let Some(i) = at.get(&page) {
                pages[*i].1.tasks.push(task);
            }
        }
    }
    Ok(DqlResult { pages: pages.into_iter().map(|(_, p)| p).collect(), truncated })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn values(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn conditions_compare_numbers_as_numbers_and_the_rest_by_lower_case_text() {
        assert!(matches(&values(&["10"]), "gt", "9"));
        assert!(!matches(&values(&["10"]), "lt", "9"), "numbers, not text: \"10\" < \"9\" as text");
        assert!(matches(&values(&["Active"]), "eq", "active"));
        assert!(matches(&values(&["2026-12-01"]), "lt", "2027-01-01"));
        assert!(matches(&values(&["b"]), "ge", "B"));
        assert!(matches(&values(&["a", "b"]), "eq", "b"), "a list holds when any value does");
        assert!(matches(&values(&["Plan for Q4"]), "contains", "q4"));
        assert!(matches(&values(&["x"]), "exists", ""));
        assert!(!matches(&values(&[]), "exists", ""));
        assert!(matches(&values(&[]), "missing", ""));
        // Nothing equals a missing key, so `ne` holds; every other comparison does not.
        assert!(matches(&values(&[]), "ne", "x"));
        assert!(!matches(&values(&[]), "eq", "x") && !matches(&values(&[]), "lt", "x") && !matches(&values(&[]), "contains", "x"));
        assert!(!matches(&values(&["x"]), "ne", "x"));
        assert!(matches(&values(&["x", "y"]), "ne", "x"), "some value differs");
    }

    #[test]
    fn a_property_type_decides_how_values_compare() {
        let t = |v: &[&str], op: &str, want: &str, ty: &str| matches_typed(&values(v), op, want, Some(ty));
        // Text: "001" is not "1", and 10 sorts before 9.
        assert!(!t(&["001"], "eq", "1", "text"));
        assert!(matches_typed(&values(&["001"]), "eq", "1", None));
        assert!(t(&["10"], "lt", "9", "text"));
        assert!(t(&["10"], "gt", "9", "number"));
        // Checkbox: false is below true, case ignored.
        assert!(t(&["False"], "lt", "true", "checkbox"));
        assert!(t(&["true"], "eq", "true", "checkbox"));
        // Dates, with and without a time.
        assert!(t(&["2026-12-01"], "lt", "2026-12-01T09:30", "datetime"));
        assert!(t(&["2026-12-01T10:00"], "gt", "2026-12-01T09:30", "datetime"));
        assert!(t(&["2027-01-01"], "gt", "2026-12-31", "date"));
        // A value that is not a date compares as text.
        assert!(t(&["soon"], "eq", "Soon", "date"));
        assert_eq!(date_value("2026-02-30"), None);
        assert_eq!(date_value("2026-12-01"), Some(1_796_083_200.0));
        assert_eq!(compare("10", "9", Some("text")), Ordering::Less);
        assert_eq!(compare("10", "9", Some("number")), Ordering::Greater);
        assert_eq!(compare("2026-12-01", "2026-11-30T23:59", Some("datetime")), Ordering::Greater);
    }

    #[test]
    fn a_bad_query_is_refused_before_it_runs() {
        let bad = |q: &str| check(&serde_json::from_str::<Query>(q).unwrap()).unwrap_err();
        assert!(bad(r#"{"where":[{"prop":"a","op":"like","value":"x"}]}"#).contains("not a condition"));
        assert!(bad(r#"{"where":[{"prop":" ","op":"eq","value":"x"}]}"#).contains("needs a property"));
        assert!(bad(r#"{"sort":[{"prop":"a","dir":"up"}]}"#).contains("asc or desc"));
        let many = format!("{{\"where\":[{}]}}", [r#"{"prop":"a","op":"exists"}"#; MAX_WHERE + 1].join(","));
        assert!(bad(&many).contains("at most"));
        assert!(check(&Query::default()).is_ok());
    }

    #[test]
    fn the_form_in_json_is_read_with_its_defaults() {
        let q: Query = serde_json::from_str(r#"{"version":1,"from":{"notebooks":["nb-1"],"folder":"Projects"},"where":[{"prop":"status","op":"eq","value":"active"},{"prop":"n","op":"gt","value":3}],"sort":[{"prop":"due","dir":"desc"}],"view":"board","columns":["status"],"groupBy":"status","limit":20}"#).unwrap();
        assert_eq!(q.from, Source { notebooks: vec!["nb-1".into()], folder: Some("Projects".into()), tag: None });
        assert_eq!((q.r#where.len(), q.sort[0].dir.as_str(), q.limit), (2, "desc", Some(20)));
        assert_eq!(want_text(&q.r#where[1].value), "3");
    }
}
