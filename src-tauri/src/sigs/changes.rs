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
    /// Anything else: page content, fonts, text, deleted objects.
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

/// Whether two dictionaries are the same apart from `key`.
fn same_except(a: &Dictionary, b: &Dictionary, key: &[u8]) -> bool {
    let strip = |d: &Dictionary| d.iter().filter(|(k, _)| k.as_slice() != key).map(|(k, v)| (k.clone(), v.clone())).collect::<Vec<_>>();
    strip(a) == strip(b)
}

/// The kind of one changed object, or None when it only supports another change (an appearance stream, a font of a new note).
fn kind(old: Option<&Object>, new: &Object) -> Option<Change> {
    let d = dict_of(new)?;
    let ty = name_of(d, b"Type");
    if d.has(b"ByteRange") || ty == Some(&b"Sig"[..]) || name_of(d, b"FT") == Some(&b"Sig"[..]) {
        return Some(Change::Signing);
    }
    if matches!(ty, Some(b"DSS" | b"VRI")) {
        return Some(Change::Validation);
    }
    if ty == Some(&b"Annot"[..]) || (d.has(b"Rect") && d.has(b"Subtype")) {
        return Some(if name_of(d, b"Subtype") == Some(&b"Widget"[..]) { Change::FormFill } else { Change::Annotation });
    }
    if d.has(b"FT") || d.has(b"T") {
        return Some(Change::FormFill);
    }
    if d.has(b"Fields") && ty != Some(&b"Catalog"[..]) {
        return Some(Change::FormFill);
    }
    match (ty, old.and_then(dict_of)) {
        (Some(b"Page"), Some(before)) if same_except(before, d, b"Annots") => Some(Change::Annotation),
        (Some(b"Catalog"), Some(before)) if same_except(before, d, b"AcroForm") => Some(Change::FormFill),
        (Some(b"XRef" | b"ObjStm"), _) => None,
        (Some(b"Page" | b"Pages" | b"Catalog"), _) => Some(Change::Other),
        _ => old.is_some().then_some(Change::Other),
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

/// The kinds of change between the file as it was when the signature covered it (`bytes[..signed_end]`) and the whole file; None when
/// either cannot be read.
pub fn between(bytes: &[u8], signed_end: usize) -> Option<BTreeSet<Change>> {
    let old = Document::load_mem(bytes.get(..signed_end)?).ok()?;
    let new = Document::load_mem(bytes).ok()?;
    let mut found = BTreeSet::new();
    let mut loose: Vec<ObjectId> = Vec::new();
    let mut classified: Vec<ObjectId> = Vec::new();
    for (id, obj) in &new.objects {
        let before = old.objects.get(id);
        if before == Some(obj) {
            continue;
        }
        match kind(before, obj) {
            Some(c) => {
                found.insert(c);
                classified.push(*id);
            }
            None => loose.push(*id),
        }
    }
    if old.objects.keys().any(|id| !new.objects.contains_key(id)) {
        found.insert(Change::Other);
    }
    // Changed objects that no kind claims are supporting parts (an appearance stream, a font) only when something classified reaches them.
    let mut reached: BTreeSet<ObjectId> = BTreeSet::new();
    let mut todo: Vec<ObjectId> = classified;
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
