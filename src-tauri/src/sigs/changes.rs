//! What was changed in a PDF after a signature: the file is read twice, as far as the signed revision and as a whole, and the objects
//! that differ are sorted into kinds. DocMDP then says which kinds the document allowed.
use lopdf::{Dictionary, Document, Object, ObjectId};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Change {
    /// A field's value or an AcroForm entry.
    FormFill,
    /// Another signature.
    Signing,
    /// Document security information (DSS) added for long-term validation.
    Validation,
    /// A comment, markup or note.
    Annotation,
    /// Anything else: page content, fonts, text, deleted objects, a different document root.
    Other,
}

impl Change {
    pub fn label(self) -> &'static str {
        match self {
            Change::FormFill => "form fields filled in",
            Change::Signing => "another signature added",
            Change::Validation => "validation information added",
            Change::Annotation => "comments or markup added",
            Change::Other => "other changes to the document",
        }
    }
}

/// Whether DocMDP permission `p` (1 no changes, 2 form filling and signing, 3 also annotations) allows `change`. A file with no
/// certifying signature (`None`) declares nothing allowed except further signatures and validation information.
pub fn allowed(p: Option<u8>, change: Change) -> bool {
    match (p, change) {
        (_, Change::Validation | Change::Signing) => p != Some(1) || change == Change::Validation,
        (Some(2 | 3), Change::FormFill) => true,
        (Some(3), Change::Annotation) => true,
        _ => false,
    }
}

/// The DocMDP permission that governs the file as it was at the end of one revision.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Permission {
    /// The revision has no certifying signature.
    None,
    /// The catalog's `/Perms /DocMDP` names a signature whose transform says this level.
    Level(u8),
    /// A DocMDP transform is in the revision but the catalog does not point at it (or the revision cannot be read), so the permission
    /// cannot be tied to a certifying signature.
    Unknown,
}

fn name_of<'a>(d: &'a Dictionary, key: &[u8]) -> Option<&'a [u8]> {
    d.get(key).ok().and_then(|o| o.as_name().ok())
}

fn dict_of(o: &Object) -> Option<&Dictionary> {
    match o {
        Object::Dictionary(d) => Some(d),
        Object::Stream(s) => Some(&s.dict),
        _ => None,
    }
}

fn deref<'a>(doc: &'a Document, o: &'a Object) -> Option<&'a Object> {
    doc.dereference(o).ok().map(|(_, o)| o)
}

fn has_docmdp(obj: &Object, depth: usize) -> bool {
    if depth > 16 {
        return false;
    }
    match obj {
        Object::Array(items) => items.iter().any(|o| has_docmdp(o, depth + 1)),
        Object::Dictionary(_) | Object::Stream(_) => {
            let d = dict_of(obj).unwrap();
            name_of(d, b"TransformMethod") == Some(&b"DocMDP"[..]) || d.iter().any(|(_, o)| has_docmdp(o, depth + 1))
        }
        _ => false,
    }
}

/// The permission at the end of the revision `upto` (the file's bytes as far as a signature covers them): the catalog's `/Perms /DocMDP`
/// must name a signature dictionary, and that dictionary's DocMDP transform gives the level. Read from that revision alone, so a
/// later revision cannot declare or change it.
pub fn permission(upto: &[u8]) -> Permission {
    let Ok(doc) = Document::load_mem(upto) else { return Permission::Unknown };
    let linked = (|| {
        let root = doc.trailer.get(b"Root").ok().and_then(|o| o.as_reference().ok())?;
        let catalog = doc.get_dictionary(root).ok()?;
        let perms = dict_of(deref(&doc, catalog.get(b"Perms").ok()?)?)?;
        let sig = dict_of(deref(&doc, perms.get(b"DocMDP").ok()?)?)?;
        sig.has(b"ByteRange").then_some(())?;
        let refs = deref(&doc, sig.get(b"Reference").ok()?)?.as_array().ok()?;
        refs.iter().find_map(|r| {
            let d = dict_of(deref(&doc, r)?)?;
            (name_of(d, b"TransformMethod") == Some(&b"DocMDP"[..])).then_some(())?;
            let p = d.get(b"TransformParams").ok().and_then(|o| deref(&doc, o)).and_then(dict_of).and_then(|p| p.get(b"P").ok()).and_then(|o| deref(&doc, o)).and_then(|o| o.as_i64().ok()).unwrap_or(2);
            Some(p.clamp(1, 3) as u8)
        })
    })();
    match linked {
        Some(p) => Permission::Level(p),
        None if doc.objects.values().any(|o| has_docmdp(o, 0)) => Permission::Unknown,
        None => Permission::None,
    }
}

/// Equality that ignores the order of the keys of a dictionary, at every depth.
fn same(a: &Object, b: &Object) -> bool {
    match (a, b) {
        (Object::Dictionary(x), Object::Dictionary(y)) => dict_same(x, y, &[]),
        (Object::Array(x), Object::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(p, q)| same(p, q)),
        (Object::Stream(x), Object::Stream(y)) => dict_same(&x.dict, &y.dict, &[]) && x.content == y.content,
        _ => a == b,
    }
}

/// Whether two dictionaries hold the same entries, leaving out the keys in `skip`, whatever order they are written in.
fn dict_same(a: &Dictionary, b: &Dictionary, skip: &[&[u8]]) -> bool {
    let kept = |d: &Dictionary| d.iter().filter(|(k, _)| !skip.iter().any(|s| *s == k.as_slice())).count();
    kept(a) == kept(b) && a.iter().filter(|(k, _)| !skip.iter().any(|s| *s == k.as_slice())).all(|(k, v)| b.get(k).is_ok_and(|w| same(v, w)))
}

/// Trailer entries that are bookkeeping of a revision and not part of what the file shows.
const BOOKKEEPING: [&[u8]; 10] = [b"Prev", b"Size", b"ID", b"XRefStm", b"Type", b"W", b"Index", b"Length", b"Filter", b"DecodeParms"];

/// How a classified object's references are followed to find the parts that only support it.
struct Kind {
    changes: Vec<Change>,
    /// The keys whose references belong to this edit; None for every key.
    follow: Option<Vec<&'static [u8]>>,
}

fn kind(old: Option<&Object>, new: &Object) -> Option<Kind> {
    let one = |c: Change, follow: Option<Vec<&'static [u8]>>| Some(Kind { changes: vec![c], follow });
    let Some(d) = dict_of(new) else {
        // A changed array, number or string that existed before is a change to the document; a new one is judged by who refers to it.
        return old.is_some().then(|| Kind { changes: vec![Change::Other], follow: Some(Vec::new()) });
    };
    let ty = name_of(d, b"Type");
    if d.has(b"ByteRange") || ty == Some(&b"Sig"[..]) || name_of(d, b"FT") == Some(&b"Sig"[..]) {
        return one(Change::Signing, Some(Vec::new()));
    }
    if matches!(ty, Some(b"DSS" | b"VRI")) {
        return one(Change::Validation, None);
    }
    if ty == Some(&b"Annot"[..]) || (d.has(b"Rect") && d.has(b"Subtype")) {
        let c = if name_of(d, b"Subtype") == Some(&b"Widget"[..]) { Change::FormFill } else { Change::Annotation };
        return one(c, Some(vec![b"AP", b"MK"]));
    }
    if d.has(b"FT") || d.has(b"T") {
        return one(Change::FormFill, Some(vec![b"AP", b"MK"]));
    }
    if d.has(b"Fields") && ty != Some(&b"Catalog"[..]) {
        return one(Change::FormFill, Some(vec![b"DR"]));
    }
    let before = old.and_then(dict_of);
    match (ty, before) {
        (Some(b"Page"), Some(b)) if dict_same(b, d, &[b"Annots"]) => one(Change::Annotation, Some(vec![b"Annots"])),
        (Some(b"Catalog"), Some(b)) => {
            // Only the AcroForm and the DSS may differ for the catalog to count as a form fill or a validation update.
            if dict_same(b, d, &[b"AcroForm", b"DSS"]) {
                let (forms, dss) = (!same_key(b, d, b"AcroForm"), !same_key(b, d, b"DSS"));
                let mut changes = Vec::new();
                let mut follow: Vec<&'static [u8]> = Vec::new();
                if forms {
                    changes.push(Change::FormFill);
                    follow.push(b"AcroForm");
                }
                if dss {
                    changes.push(Change::Validation);
                    follow.push(b"DSS");
                }
                Some(Kind { changes, follow: Some(follow) })
            } else {
                one(Change::Other, Some(Vec::new()))
            }
        }
        (Some(b"XRef" | b"ObjStm"), _) => None,
        (Some(b"Page" | b"Pages" | b"Catalog"), _) => one(Change::Other, Some(Vec::new())),
        _ => old.is_some().then(|| Kind { changes: vec![Change::Other], follow: Some(Vec::new()) }),
    }
}

fn same_key(a: &Dictionary, b: &Dictionary, key: &[u8]) -> bool {
    match (a.get(key), b.get(key)) {
        (Ok(x), Ok(y)) => same(x, y),
        (Err(_), Err(_)) => true,
        _ => false,
    }
}

/// Object ids that `obj` refers to, directly or inside arrays and dictionaries.
fn refs(obj: &Object, out: &mut Vec<ObjectId>) {
    match obj {
        Object::Reference(id) => out.push(*id),
        Object::Array(items) => items.iter().for_each(|o| refs(o, out)),
        Object::Dictionary(d) => d.iter().for_each(|(_, o)| refs(o, out)),
        Object::Stream(s) => s.dict.iter().for_each(|(_, o)| refs(o, out)),
        _ => {}
    }
}

/// The references of `obj` that belong to its classified edit: all of them, or those under the named keys only.
fn owned(obj: &Object, follow: &Option<Vec<&'static [u8]>>, out: &mut Vec<ObjectId>) {
    match follow {
        None => refs(obj, out),
        Some(keys) => {
            if let Some(d) = dict_of(obj) {
                for key in keys {
                    if let Ok(o) = d.get(key) {
                        refs(o, out);
                    }
                }
            }
        }
    }
}

/// The kinds of change between the file as it was when the signature covered it (`bytes[..signed_end]`) and the whole file; None when
/// either cannot be read.
pub fn between(bytes: &[u8], signed_end: usize) -> Option<BTreeSet<Change>> {
    let old = Document::load_mem(bytes.get(..signed_end)?).ok()?;
    let new = Document::load_mem(bytes).ok()?;
    let mut found = BTreeSet::new();
    // What the file shows starts at the trailer: a different root or information dictionary is a different document.
    if !dict_same(&old.trailer, &new.trailer, &BOOKKEEPING) {
        found.insert(Change::Other);
    }
    let mut loose: Vec<ObjectId> = Vec::new();
    let mut classified: Vec<(ObjectId, Option<Vec<&'static [u8]>>)> = Vec::new();
    for (id, obj) in &new.objects {
        let before = old.objects.get(id);
        if before.is_some_and(|b| same(b, obj)) {
            continue;
        }
        match kind(before, obj) {
            Some(k) => {
                found.extend(k.changes);
                classified.push((*id, k.follow));
            }
            None => loose.push(*id),
        }
    }
    if old.objects.keys().any(|id| !new.objects.contains_key(id)) {
        found.insert(Change::Other);
    }
    // Changed objects that no kind claims are supporting parts (an appearance stream, a font, a certificate) only when what a classified
    // edit owns reaches them; the page's own content and resources are not part of an annotation edit.
    let mut reached: BTreeSet<ObjectId> = BTreeSet::new();
    let mut todo: Vec<ObjectId> = Vec::new();
    for (id, follow) in &classified {
        let mut next = Vec::new();
        if let Some(o) = new.objects.get(id) {
            owned(o, follow, &mut next);
        }
        for r in next {
            if loose.contains(&r) && reached.insert(r) {
                todo.push(r);
            }
        }
    }
    while let Some(id) = todo.pop() {
        let mut next = Vec::new();
        if let Some(o) = new.objects.get(&id) {
            refs(o, &mut next);
        }
        for r in next {
            if loose.contains(&r) && reached.insert(r) {
                todo.push(r);
            }
        }
    }
    let skipped = |id: &ObjectId| new.objects.get(id).and_then(dict_of).is_some_and(|d| matches!(name_of(d, b"Type"), Some(b"XRef" | b"ObjStm")));
    if loose.iter().any(|id| !reached.contains(id) && !skipped(id)) {
        found.insert(Change::Other);
    }
    Some(found)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn docmdp_decides_which_kinds_are_allowed() {
        use Change::*;
        for c in [FormFill, Signing, Validation, Annotation, Other] {
            assert!(!allowed(Some(1), c) || c == Validation, "{c:?}");
        }
        assert!(allowed(Some(2), FormFill) && allowed(Some(2), Signing) && !allowed(Some(2), Annotation));
        assert!(allowed(Some(3), Annotation) && allowed(Some(3), FormFill) && !allowed(Some(3), Other));
        assert!(allowed(None, Signing) && allowed(None, Validation) && !allowed(None, FormFill) && !allowed(None, Annotation));
        assert!(!allowed(Some(3), Other) && !allowed(None, Other));
    }
}
