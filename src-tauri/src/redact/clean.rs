//! What PDFium does not do, with `lopdf`, on the file PDFium saved: drop annotations and form fields under the marks, drop the
//! signatures, clear metadata, drop the XObjects the edited pages no longer draw (PDFium leaves them in the resource dictionary, so the
//! original pictures would still be in the file), delete every object nothing refers to, and write the whole file again. A full write has
//! one cross-reference table and one `%%EOF`: no earlier revision is carried along.
use super::{Options, Rect};
use crate::pdf_annots::{nums, page_ids, security};
use lopdf::content::Content;
use lopdf::xref::XrefType;
use lopdf::{Dictionary, Document, Object, ObjectId};
use std::collections::{BTreeMap, HashMap, HashSet};

pub struct Cleaned {
    pub bytes: Vec<u8>,
    pub annotations: u32,
    pub fields: u32,
    pub signatures: u32,
    pub warnings: Vec<String>,
    /// The words the checks search for: the ones given plus the text of the annotations and fields that were removed.
    pub needles: Vec<String>,
}

fn name_is(d: &Dictionary, key: &[u8], want: &[u8]) -> bool {
    d.get(key).ok().and_then(|o| o.as_name().ok()).is_some_and(|n| n == want)
}

fn dict_of(o: &Object) -> Option<&Dictionary> {
    match o {
        Object::Dictionary(d) => Some(d),
        Object::Stream(s) => Some(&s.dict),
        _ => None,
    }
}

fn refs_of(doc: &Document, o: Option<&Object>) -> Vec<ObjectId> {
    let Some(o) = o else { return Vec::new() };
    match doc.dereference(o).map(|(_, o)| o) {
        Ok(Object::Array(a)) => a.iter().filter_map(|x| x.as_reference().ok()).collect(),
        _ => Vec::new(),
    }
}

fn annot_area(doc: &Document, d: &Dictionary) -> Option<Rect> {
    let v = nums(doc, d.get(b"Rect").ok()?);
    (v.len() == 4).then(|| Rect::new(v[0] as f32, v[1] as f32, v[2] as f32, v[3] as f32))
}

fn root_id(doc: &Document) -> Result<ObjectId, String> {
    doc.trailer.get(b"Root").ok().and_then(|o| o.as_reference().ok()).ok_or_else(|| "The PDF has no catalog.".to_string())
}

fn catalog_mut(doc: &mut Document) -> Result<&mut Dictionary, String> {
    let root = root_id(doc)?;
    doc.get_dictionary_mut(root).map_err(|e| format!("The PDF catalog could not be read: {e}"))
}

/// Remove the fields in `gone` (and the widgets) from the field tree below `id`; a field that lost a kid loses its value. False when the
/// field itself is gone or has no kid left.
fn prune_field(doc: &mut Document, id: ObjectId, gone: &HashSet<ObjectId>, depth: usize) -> bool {
    if gone.contains(&id) {
        return false;
    }
    if depth > 32 {
        return true;
    }
    let kids = match doc.get_dictionary(id) {
        Ok(d) => refs_of(doc, d.get(b"Kids").ok()),
        Err(_) => return true,
    };
    if kids.is_empty() {
        return true;
    }
    let keep: Vec<ObjectId> = kids.iter().copied().filter(|k| prune_field(doc, *k, gone, depth + 1)).collect();
    if keep.len() == kids.len() {
        return true;
    }
    if let Ok(d) = doc.get_dictionary_mut(id) {
        d.set("Kids", Object::Array(keep.iter().map(|k| Object::Reference(*k)).collect()));
        d.remove(b"V");
        d.remove(b"DV");
    }
    !keep.is_empty()
}

#[derive(Hash, PartialEq, Eq, Clone, Copy)]
enum Loc {
    /// A `/Resources` dictionary written inside the page (or ancestor) dictionary with this number.
    Direct(ObjectId),
    Indirect(ObjectId),
}

fn resources_loc(doc: &Document, page: ObjectId) -> Option<Loc> {
    let mut cur = Some(page);
    for _ in 0..64 {
        let id = cur?;
        let d = doc.get_dictionary(id).ok()?;
        match d.get(b"Resources") {
            Ok(Object::Reference(r)) => return Some(Loc::Indirect(*r)),
            Ok(Object::Dictionary(_)) => return Some(Loc::Direct(id)),
            _ => cur = d.get(b"Parent").ok().and_then(|o| o.as_reference().ok()),
        }
    }
    None
}

fn resources_mut<'a>(doc: &'a mut Document, loc: Loc) -> Option<&'a mut Dictionary> {
    match loc {
        Loc::Indirect(r) => doc.get_dictionary_mut(r).ok(),
        Loc::Direct(id) => doc.get_dictionary_mut(id).ok()?.get_mut(b"Resources").ok()?.as_dict_mut().ok(),
    }
}

/// A page's `/XObject` dictionary: written in a resource set (`In`) or an object of its own (`Ind`). Pages that share one share its
/// entries, so what a page uses is counted per dictionary.
#[derive(Hash, PartialEq, Eq, Clone, Copy)]
enum XKey {
    Ind(ObjectId),
    In(Loc),
}

fn xkey(doc: &Document, page: ObjectId) -> Option<XKey> {
    let loc = resources_loc(doc, page)?;
    let res = match loc {
        Loc::Indirect(r) => doc.get_dictionary(r).ok()?,
        Loc::Direct(id) => doc.get_dictionary(id).ok()?.get(b"Resources").ok()?.as_dict().ok()?,
    };
    match res.get(b"XObject") {
        Ok(Object::Reference(x)) => Some(XKey::Ind(*x)),
        Ok(Object::Dictionary(_)) => Some(XKey::In(loc)),
        _ => None,
    }
}

fn xdict_mut(doc: &mut Document, key: XKey) -> Option<&mut Dictionary> {
    match key {
        XKey::Ind(x) => doc.get_dictionary_mut(x).ok(),
        XKey::In(loc) => resources_mut(doc, loc)?.get_mut(b"XObject").ok()?.as_dict_mut().ok(),
    }
}

fn xdict(doc: &Document, key: XKey) -> Option<&Dictionary> {
    match key {
        XKey::Ind(x) => doc.get_dictionary(x).ok(),
        XKey::In(Loc::Indirect(r)) => doc.get_dictionary(r).ok()?.get(b"XObject").ok()?.as_dict().ok(),
        XKey::In(Loc::Direct(id)) => doc.get_dictionary(id).ok()?.get(b"Resources").ok()?.as_dict().ok()?.get(b"XObject").ok()?.as_dict().ok(),
    }
}

/// The names each `/XObject` dictionary is drawn through by the pages that use it; None when one of those pages cannot be read.
fn xobject_use(doc: &Document, pages: &[ObjectId]) -> HashMap<XKey, Option<HashSet<Vec<u8>>>> {
    let mut used: HashMap<XKey, Option<HashSet<Vec<u8>>>> = HashMap::new();
    for pid in pages {
        let Some(key) = xkey(doc, *pid) else { continue };
        let names = doc.get_page_content(*pid).ok().and_then(|c| Content::decode(&c).ok()).map(|c| {
            c.operations
                .iter()
                .filter(|op| op.operator == "Do")
                .filter_map(|op| op.operands.first().and_then(|o| o.as_name().ok()).map(|n| n.to_vec()))
                .collect::<HashSet<_>>()
        });
        let slot = used.entry(key).or_insert_with(|| Some(HashSet::new()));
        match (slot.as_mut(), names) {
            (Some(all), Some(n)) => all.extend(n),
            _ => *slot = None,
        }
    }
    used
}

/// Drop the `/XObject` entries the edited pages no longer draw, and so the pictures and forms PDFium left behind. A dictionary shared with
/// other pages keeps every name any of them draws. The objects dropped are returned, and the same entries are taken out of every other
/// dictionary that names them without drawing them, so no resource list of an unmarked page keeps an original picture alive.
fn prune_xobjects(doc: &mut Document, pages: &[ObjectId], edited: &HashSet<ObjectId>, candidates: &HashSet<ObjectId>) -> Result<HashSet<ObjectId>, String> {
    let used = xobject_use(doc, pages);
    let touched: HashSet<XKey> = pages.iter().filter(|p| edited.contains(p)).filter_map(|p| xkey(doc, *p)).collect();
    let mut dropped: HashSet<ObjectId> = HashSet::new();
    for key in &touched {
        let Some(Some(names)) = used.get(key) else {
            return Err("A page that shares its pictures with an edited page could not be read, so the pictures it no longer draws cannot be removed.".into());
        };
        if let Some(d) = xdict_mut(doc, *key) {
            let drop: Vec<Vec<u8>> = d.iter().map(|(k, _)| k.clone()).filter(|k| !names.contains(k)).collect();
            for k in drop {
                if let Some(Object::Reference(id)) = d.get(&k).ok().cloned() {
                    dropped.insert(id);
                }
                d.remove(&k);
            }
        }
    }
    // What the marked pages drew before and no longer draw, whether or not PDFium took the entry out of the list itself.
    let live: HashSet<ObjectId> = touched.iter().filter_map(|k| xdict(doc, *k)).flat_map(|d| d.iter().filter_map(|(_, v)| v.as_reference().ok()).collect::<Vec<_>>()).collect();
    dropped.extend(candidates.difference(&live).copied());
    for (key, names) in &used {
        if touched.contains(key) {
            continue;
        }
        let Some(names) = names else { continue };
        if let Some(d) = xdict_mut(doc, *key) {
            let drop: Vec<Vec<u8>> = d.iter().filter(|(k, v)| !names.contains(*k) && matches!(v, Object::Reference(id) if dropped.contains(id))).map(|(k, _)| k.clone()).collect();
            for k in drop {
                d.remove(&k);
            }
        }
    }
    Ok(dropped)
}

/// After pruning: an object that was cut from an edited page and is still in the file must be drawn by a page, through a name that page
/// uses. Anything else is an original picture that was left reachable, and the redaction stops.
fn check_dropped(doc: &Document, pages: &[ObjectId], dropped: &HashSet<ObjectId>) -> Result<(), String> {
    let used = xobject_use(doc, pages);
    for id in dropped {
        if !doc.objects.contains_key(id) {
            continue;
        }
        let drawn = used.iter().any(|(key, names)| {
            let (Some(names), Some(d)) = (names, xdict(doc, *key)) else { return false };
            d.iter().any(|(k, v)| names.contains(k) && matches!(v, Object::Reference(r) if r == id))
        });
        if !drawn {
            return Err("A picture or drawing that was cut from a page is still reachable in the file, so the redaction was stopped.".into());
        }
    }
    Ok(())
}

fn decode_title(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        bytes.iter().map(|b| *b as char).collect()
    }
}

/// The text an annotation or form field holds: its contents, rich text, subject and value (a string, or a stream for rich text).
fn held_text(doc: &Document, d: &Dictionary) -> Vec<String> {
    let mut out = Vec::new();
    for key in [&b"Contents"[..], b"RC", b"Subj", b"V", b"DV"] {
        match d.get(key).ok().and_then(|o| doc.dereference(o).ok()).map(|(_, o)| o) {
            Some(Object::String(s, _)) => out.push(decode_title(s)),
            Some(Object::Stream(s)) => out.push(String::from_utf8_lossy(&s.decompressed_content().unwrap_or_else(|_| s.content.clone())).into_owned()),
            _ => {}
        }
    }
    out.retain(|t| !t.trim().is_empty());
    out
}

/// Take every reference to the objects in `gone` out of arrays and dictionaries (a reply's `/IRT`, the form's `/CO`, a `/Popup`), so
/// removing the objects leaves nothing that points at them.
fn strip_refs(doc: &mut Document, gone: &HashSet<ObjectId>) {
    doc.traverse_objects(|o| match o {
        Object::Array(a) => a.retain(|x| !matches!(x, Object::Reference(r) if gone.contains(r))),
        Object::Dictionary(d) => {
            let keys: Vec<Vec<u8>> = d.iter().filter(|(_, v)| matches!(v, Object::Reference(r) if gone.contains(r))).map(|(k, _)| k.clone()).collect();
            keys.into_iter().for_each(|k| {
                d.remove(&k);
            });
        }
        _ => {}
    });
    for id in gone {
        doc.objects.remove(id);
    }
}

/// The pictures and forms the marked pages of `original` drew, by object number: PDFium keeps the object numbers of what it rewrites.
fn drawn_by_marked_pages(original: &[u8], by_page: &BTreeMap<u32, Vec<Rect>>) -> HashSet<ObjectId> {
    let Ok(doc) = Document::load_mem(original) else { return HashSet::new() };
    let pages = page_ids(&doc);
    let mut out = HashSet::new();
    for n in by_page.keys() {
        if let Some(d) = pages.get(*n as usize - 1).and_then(|p| xkey(&doc, *p)).and_then(|k| xdict(&doc, k)) {
            out.extend(d.iter().filter_map(|(_, v)| v.as_reference().ok()));
        }
    }
    out
}

pub fn run(bytes: &[u8], by_page: &BTreeMap<u32, Vec<Rect>>, opts: &Options, needles: &[String], kept: &[String]) -> Result<Cleaned, String> {
    run_with(bytes, None, by_page, opts, needles, kept)
}

/// `run`, told which file the marks were made on, so the pictures the marked pages drew are known even when PDFium already took the
/// entry out of the resource list.
pub fn run_with(bytes: &[u8], original: Option<&[u8]>, by_page: &BTreeMap<u32, Vec<Rect>>, opts: &Options, needles: &[String], kept: &[String]) -> Result<Cleaned, String> {
    let candidates = original.map(|o| drawn_by_marked_pages(o, by_page)).unwrap_or_default();
    let signed = security(bytes).signed;
    let mut doc = Document::load_mem(bytes).map_err(|e| format!("The edited PDF could not be read back: {e}"))?;
    if doc.is_encrypted() {
        return Err("This PDF is encrypted, so it cannot be redacted.".into());
    }
    let pages = page_ids(&doc);
    let mut warnings = Vec::new();

    // Annotations under a mark, with their pop-ups.
    let mut under: HashSet<ObjectId> = HashSet::new();
    for (n, rects) in by_page {
        let pid = *pages.get(*n as usize - 1).ok_or_else(|| format!("Page {n} is not in this PDF."))?;
        let annots = refs_of(&doc, doc.get_dictionary(pid).ok().and_then(|d| d.get(b"Annots").ok()));
        for id in &annots {
            let Ok(d) = doc.get_dictionary(*id) else { continue };
            if annot_area(&doc, d).is_some_and(|a| rects.iter().any(|m| a.hits(m))) {
                under.insert(*id);
                if let Some(p) = d.get(b"Popup").ok().and_then(|o| o.as_reference().ok()) {
                    under.insert(p);
                }
            }
        }
        for id in &annots {
            if doc.get_dictionary(*id).is_ok_and(|d| name_is(d, b"Subtype", b"Popup") && d.get(b"Parent").ok().and_then(|o| o.as_reference().ok()).is_some_and(|p| under.contains(&p))) {
                under.insert(*id);
            }
        }
    }
    let is_widget = |doc: &Document, id: &ObjectId| doc.get_dictionary(*id).is_ok_and(|d| name_is(d, b"Subtype", b"Widget"));
    let annotations = under.iter().filter(|id| !is_widget(&doc, id) && !doc.get_dictionary(**id).is_ok_and(|d| name_is(d, b"Subtype", b"Popup"))).count() as u32;
    let fields = under.iter().filter(|id| is_widget(&doc, id)).count() as u32;

    // What the removed annotations and fields said is searched for in the result too.
    let said: Vec<String> = under.iter().filter_map(|id| doc.get_dictionary(*id).ok()).flat_map(|d| held_text(&doc, d)).collect();
    let mut needles: Vec<String> = needles.to_vec();
    for n in super::needles(&said, kept) {
        if !needles.contains(&n) {
            needles.push(n);
        }
    }

    // Signature fields go with their signatures.
    let mut gone = under.clone();
    let mut signatures = 0u32;
    if signed {
        let sigs: Vec<ObjectId> = doc.objects.iter().filter(|(_, o)| dict_of(o).is_some_and(|d| name_is(d, b"FT", b"Sig"))).map(|(id, _)| *id).collect();
        signatures = sigs.len().max(1) as u32;
        gone.extend(sigs);
    }

    // Take them off every page, then out of the form.
    for pid in &pages {
        let Ok(d) = doc.get_dictionary(*pid) else { continue };
        let list = refs_of(&doc, d.get(b"Annots").ok());
        if !list.iter().any(|id| gone.contains(id)) {
            continue;
        }
        let keep: Vec<Object> = list.into_iter().filter(|id| !gone.contains(id)).map(Object::Reference).collect();
        if let Ok(d) = doc.get_dictionary_mut(*pid) {
            d.set("Annots", Object::Array(keep));
        }
    }
    let root = root_id(&doc)?;
    let acro = doc.get_dictionary(root).ok().and_then(|c| c.get(b"AcroForm").ok().cloned());
    if let Some(acro) = acro {
        let acro_id = acro.as_reference().ok();
        let mut form = match &acro {
            Object::Reference(r) => doc.get_dictionary(*r).ok().cloned(),
            Object::Dictionary(d) => Some(d.clone()),
            _ => None,
        };
        if let Some(form) = form.as_mut() {
            let top = refs_of(&doc, form.get(b"Fields").ok());
            let keep: Vec<Object> = top.into_iter().filter(|id| prune_field(&mut doc, *id, &gone, 0)).map(Object::Reference).collect();
            form.set("Fields", Object::Array(keep));
            if signed {
                form.remove(b"SigFlags");
            }
            match acro_id {
                Some(id) => {
                    if let Ok(slot) = doc.get_dictionary_mut(id) {
                        *slot = form.clone();
                    }
                }
                None => {
                    catalog_mut(&mut doc)?.set("AcroForm", Object::Dictionary(form.clone()));
                }
            }
        }
    }
    if signed {
        catalog_mut(&mut doc)?.remove(b"Perms");
    }
    strip_refs(&mut doc, &gone);

    // Bookmarks whose title holds removed text.
    if !needles.is_empty() {
        let leaks = doc.objects.values().filter_map(dict_of).any(|d| {
            let outline = d.has(b"Dest") || d.has(b"A") || d.has(b"First") || d.has(b"Next") || d.has(b"Prev");
            outline && matches!(d.get(b"Title"), Ok(Object::String(t, _)) if { let s = super::squash(&decode_title(t)); needles.iter().any(|n| s.contains(n)) })
        });
        if leaks {
            catalog_mut(&mut doc)?.remove(b"Outlines");
            warnings.push("The bookmarks were removed because one of their titles held removed text.".into());
        }
    }

    if opts.strip_metadata {
        doc.trailer.remove(b"Info");
        for o in doc.objects.values_mut() {
            let d = match o {
                Object::Dictionary(d) => d,
                Object::Stream(s) => &mut s.dict,
                _ => continue,
            };
            for key in [&b"Metadata"[..], b"PieceInfo", b"Thumb", b"LastModified"] {
                d.remove(key);
            }
        }
    }

    let edited: HashSet<ObjectId> = by_page.keys().filter_map(|n| pages.get(*n as usize - 1).copied()).collect();
    let dropped = prune_xobjects(&mut doc, &pages, &edited, &candidates)?;

    doc.prune_objects();
    check_dropped(&doc, &pages, &dropped)?;
    // One revision: no link to an earlier cross-reference section, and a plain table.
    for key in [&b"Prev"[..], b"XRefStm", b"Type", b"Index", b"W", b"Filter", b"DecodeParms", b"Length"] {
        doc.trailer.remove(key);
    }
    doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| format!("The redacted PDF could not be written: {e}"))?;
    Ok(Cleaned { bytes: out, annotations, fields, signatures, warnings, needles })
}
