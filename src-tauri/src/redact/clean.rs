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

/// Drop `/XObject` entries that the pages marked here no longer draw. Only resource sets used by an edited page are touched, and a set
/// is left alone when any page that shares it cannot be read.
fn prune_xobjects(doc: &mut Document, pages: &[ObjectId], edited: &HashSet<ObjectId>) {
    let mut used: HashMap<Loc, Option<HashSet<Vec<u8>>>> = HashMap::new();
    let mut touched: HashSet<Loc> = HashSet::new();
    for pid in pages {
        let Some(loc) = resources_loc(doc, *pid) else { continue };
        if edited.contains(pid) {
            touched.insert(loc);
        }
        let names = doc.get_page_content(*pid).ok().and_then(|c| Content::decode(&c).ok()).map(|c| {
            c.operations
                .iter()
                .filter(|op| op.operator == "Do")
                .filter_map(|op| op.operands.first().and_then(|o| o.as_name().ok()).map(|n| n.to_vec()))
                .collect::<HashSet<_>>()
        });
        let slot = used.entry(loc).or_insert_with(|| Some(HashSet::new()));
        match (slot.as_mut(), names) {
            (Some(all), Some(n)) => all.extend(n),
            _ => *slot = None,
        }
    }
    for loc in touched {
        let Some(Some(names)) = used.remove(&loc) else { continue };
        let xobject_ref = resources_mut(doc, loc).and_then(|r| r.get(b"XObject").ok().and_then(|o| o.as_reference().ok()));
        let prune = |d: &mut Dictionary| {
            let drop: Vec<Vec<u8>> = d.iter().map(|(k, _)| k.clone()).filter(|k| !names.contains(k)).collect();
            drop.into_iter().for_each(|k| {
                d.remove(&k);
            });
        };
        match xobject_ref {
            Some(x) => {
                if let Ok(d) = doc.get_dictionary_mut(x) {
                    prune(d);
                }
            }
            None => {
                if let Some(d) = resources_mut(doc, loc).and_then(|r| r.get_mut(b"XObject").ok()).and_then(|o| o.as_dict_mut().ok()) {
                    prune(d);
                }
            }
        }
    }
}

fn decode_title(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units: Vec<u16> = bytes[2..].chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
        String::from_utf16_lossy(&units)
    } else {
        bytes.iter().map(|b| *b as char).collect()
    }
}

pub fn run(bytes: &[u8], by_page: &BTreeMap<u32, Vec<Rect>>, opts: &Options, needles: &[String]) -> Result<Cleaned, String> {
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
    prune_xobjects(&mut doc, &pages, &edited);

    doc.prune_objects();
    // One revision: no link to an earlier cross-reference section, and a plain table.
    for key in [&b"Prev"[..], b"XRefStm", b"Type", b"Index", b"W", b"Filter", b"DecodeParms", b"Length"] {
        doc.trailer.remove(key);
    }
    doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
    let mut out = Vec::new();
    doc.save_to(&mut out).map_err(|e| format!("The redacted PDF could not be written: {e}"))?;
    Ok(Cleaned { bytes: out, annotations, fields, signatures, warnings })
}
