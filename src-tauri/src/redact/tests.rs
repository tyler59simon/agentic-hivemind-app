use super::fixtures as fx;
use super::*;
use crate::notes_index::pdftext::{self, Limits};
use lopdf::{Document, Object};

fn engine() -> Option<&'static dyn Engine> {
    match pdftext::engine() {
        Ok(e) => Some(e),
        Err(_) => {
            eprintln!("skipped: PDFium is not fetched (node scripts/fetch-pdfium.mjs)");
            None
        }
    }
}

fn mark(page: u32, rect: [f64; 4]) -> Mark {
    Mark { page, rect }
}

fn text_of(engine: &dyn Engine, bytes: &[u8], page: u32) -> String {
    engine.extract(bytes, &Limits::default()).texts.into_iter().find(|(n, _)| *n == page).map(|(_, t)| t).unwrap_or_default()
}

fn count(bytes: &[u8], pat: &[u8]) -> usize {
    bytes.windows(pat.len()).filter(|w| *w == pat).count()
}

/// The colour at (`x`, `y`) in points of page 1 of a 612 by 792 page drawn by PDFium at 100 dpi.
fn pixel_at(engine: &dyn Engine, bytes: &[u8], x: f32, y: f32) -> [u8; 3] {
    pixel_in(engine, bytes, (612.0, 792.0), x, y)
}

fn pixel_in(engine: &dyn Engine, bytes: &[u8], page: (f32, f32), x: f32, y: f32) -> [u8; 3] {
    pixel_on(engine, bytes, 1, page, x, y)
}

fn pixel_on(engine: &dyn Engine, bytes: &[u8], number: u32, page: (f32, f32), x: f32, y: f32) -> [u8; 3] {
    let mut out = [0u8; 3];
    engine
        .render(bytes, &[number], 100.0, 4000, &mut |_, bitmap| {
            let b = bitmap.unwrap();
            let px = ((x / page.0) * b.width as f32) as usize;
            let py = (((page.1 - y) / page.1) * b.height as f32) as usize;
            let i = (py * b.width as usize + px) * 4;
            out.copy_from_slice(&b.rgba[i..i + 3]);
            false
        })
        .unwrap();
    out
}

fn is_black(p: [u8; 3]) -> bool {
    p.iter().all(|c| *c < 40)
}

fn run(engine: &dyn Engine, bytes: &[u8], marks: &[Mark]) -> Redacted {
    redact(engine, bytes, marks, &Options::default()).unwrap_or_else(|e| panic!("{e}"))
}

fn all_objects(bytes: &[u8]) -> Document {
    Document::load_mem(bytes).unwrap()
}

// ---- no PDFium needed -------------------------------------------------------------------------------------------------------

#[test]
fn rectangles_touch_only_when_they_share_area() {
    let a = Rect::new(10.0, 10.0, 20.0, 20.0);
    assert!(a.hits(&Rect::new(15.0, 15.0, 30.0, 30.0)));
    assert!(!a.hits(&Rect::new(20.0, 10.0, 30.0, 20.0)), "an edge is not a hit");
    assert!(!a.hits(&Rect::new(25.0, 10.0, 30.0, 20.0)));
    let space = Rect { l: 12.0, r: 12.0, b: 10.0, t: 20.0 };
    assert!(space.hits(&a), "a zero-width box strictly inside is a hit");
    assert!(!Rect { l: 20.0, r: 20.0, b: 10.0, t: 20.0 }.hits(&a));
    assert!(Rect::new(12.0, 12.0, 18.0, 18.0).inside(&a) && !a.inside(&Rect::new(12.0, 12.0, 18.0, 18.0)));
}

#[test]
fn marks_are_checked() {
    assert!(matches!(marks_by_page(&[]), Err(Error::Bad(_))));
    assert!(matches!(marks_by_page(&[mark(0, [0.0, 0.0, 10.0, 10.0])]), Err(Error::Bad(_))));
    assert!(matches!(marks_by_page(&[mark(1, [0.0, 0.0, 0.1, 10.0])]), Err(Error::Bad(_))), "too thin");
    assert!(matches!(marks_by_page(&[mark(1, [0.0, f64::NAN, 10.0, 10.0])]), Err(Error::Bad(_))));
    let ok = marks_by_page(&[mark(2, [10.0, 20.0, 0.0, 0.0]), mark(2, [1.0, 1.0, 5.0, 5.0]), mark(1, [0.0, 0.0, 9.0, 9.0])]).unwrap();
    assert_eq!(ok.keys().copied().collect::<Vec<_>>(), [1, 2]);
    assert_eq!(ok[&2][0], Rect::new(0.0, 0.0, 10.0, 20.0), "corners in any order");
}

#[test]
fn needles_leave_out_what_the_document_still_shows() {
    let removed = vec!["ALPHA-7731 ".to_string(), "the".to_string(), "to be".to_string()];
    let kept = vec![squash("The theory stays"), squash("page two")];
    let got = needles(&removed, &kept);
    assert!(got.contains(&"alpha-7731".to_string()));
    assert!(!got.iter().any(|n| n == "the"), "a word that is shown elsewhere cannot be searched for");
    assert!(!got.iter().any(|n| n == "to"), "two letters are too short to search for");
}

#[test]
fn a_file_without_an_engine_is_refused_and_a_certified_one_before_that() {
    let marks = [mark(1, fx::WORD)];
    struct None_;
    impl Engine for None_ {
        fn extract(&self, _: &[u8], _: &Limits) -> pdftext::Extracted {
            pdftext::Extracted::without_text(pdftext::Status::Empty, "")
        }
    }
    assert!(matches!(redact(&None_, &fx::doc(), &marks, &Options::default()), Err(Error::NoEngine(_))));
    let certified = redact(&None_, &fx::signed(Some(1)), &marks, &Options { accept_signatures: true, ..Options::default() });
    assert!(matches!(certified, Err(Error::Certified(1))), "{:?}", certified.err());
    let two = redact(&None_, &fx::signed(Some(2)), &marks, &Options { accept_signatures: true, ..Options::default() });
    assert!(matches!(two, Err(Error::Certified(2))));
    // A signed file needs the user's consent; certified at level 3 only needs that.
    assert!(matches!(redact(&None_, &fx::signed(None), &marks, &Options::default()), Err(Error::NeedsSignatureConsent)));
    assert!(matches!(redact(&None_, &fx::signed(Some(3)), &marks, &Options::default()), Err(Error::NeedsSignatureConsent)));
    assert!(matches!(redact(&None_, &fx::signed(Some(3)), &marks, &Options { accept_signatures: true, ..Options::default() }), Err(Error::NoEngine(_))));
}

#[test]
fn the_scan_finds_a_word_in_a_compressed_stream_and_in_glyph_codes() {
    let original = fx::doc();
    let content_raw_hit = count(&original, b"Secret code ALPHA");
    assert_eq!(content_raw_hit, 0, "the page text is compressed, so a plain search of the file does not see it");
    let found = scan::leaks(&original, &[squash("ALPHA-7731")]).unwrap();
    assert!(found.iter().any(|l| l.contains("a stream (object 6)")), "{found:?}");
    assert!(found.iter().any(|l| l.contains("the text of page 1")), "{found:?}");
    assert!(found.iter().any(|l| l.contains("a text string")), "the annotation text: {found:?}");

    let coded = fx::glyph_coded();
    assert_eq!(count(&coded, b"SAFE"), 0);
    assert_eq!(count(&coded, b"BOAT"), 0);
    let found = scan::leaks(&coded, &["safe".to_string(), "boat".to_string()]).unwrap();
    assert_eq!(found.len(), 2, "both words are found through the ToUnicode map, one of them split by kerning: {found:?}");
    assert!(scan::leaks(&coded, &["nothere".to_string()]).unwrap().is_empty());
}

#[test]
fn cleaning_drops_annotations_fields_metadata_and_history_under_the_marks() {
    let by_page = marks_by_page(&[mark(1, fx::WORD), mark(1, fx::PICTURE)]).unwrap();
    let cleaned = clean::run(&fx::doc(), &by_page, &Options::default(), &[], &[]).unwrap();
    let doc = all_objects(&cleaned.bytes);
    let pages = crate::pdf_annots::page_ids(&doc);
    let annots = doc.get_dictionary(pages[0]).unwrap().get(b"Annots").unwrap().as_array().unwrap().len();
    assert_eq!(annots, 1, "the note under the first mark and the field under the second are gone; the one outside stays");
    assert_eq!((cleaned.annotations, cleaned.fields), (1, 1));
    let text = String::from_utf8_lossy(&cleaned.bytes).into_owned();
    assert!(!text.contains("secret note") && !text.contains("PQRS-4521") && !text.contains("hidden"), "removed annotation and field value are not in the file");
    assert!(text.contains("keep me"));
    let catalog = doc.catalog().unwrap();
    assert!(catalog.get(b"Metadata").is_err() && doc.trailer.get(b"Info").is_err(), "metadata stripped");
    assert!(!text.contains("Secret Project") && !text.contains("Alice"));
    let fields = doc.get_dictionary(catalog.get(b"AcroForm").unwrap().as_reference().unwrap()).unwrap().get(b"Fields").unwrap().as_array().unwrap().len();
    assert_eq!(fields, 0, "the field is out of the form too");
    assert_eq!(count(&cleaned.bytes, b"%%EOF"), 1);

    let kept = clean::run(&fx::doc(), &by_page, &Options { strip_metadata: false, ..Options::default() }, &[], &[]).unwrap();
    let text = String::from_utf8_lossy(&kept.bytes).into_owned();
    assert!(text.contains("Secret Project") && text.contains("Alice"), "metadata stays when the user turns the option off");
}

#[test]
fn cleaning_removes_signatures_and_what_certifies_them() {
    let by_page = marks_by_page(&[mark(1, fx::WORD)]).unwrap();
    for p in [None, Some(3)] {
        let before = fx::signed(p);
        assert!(crate::pdf_annots::security(&before).signed);
        let cleaned = clean::run(&before, &by_page, &Options::default(), &[], &[]).unwrap();
        let after = crate::pdf_annots::security(&cleaned.bytes);
        assert_eq!((after.signed, after.certified), (false, None), "docmdp {p:?}");
        assert!(cleaned.signatures >= 1);
        assert_eq!(count(&cleaned.bytes, b"ByteRange"), 0);
    }
}

#[test]
fn a_bookmark_whose_title_holds_removed_text_is_dropped() {
    let mut b = fx::Builder::new();
    b.add("<< /Type /Catalog /Pages 2 0 R /Outlines 5 0 R >>");
    b.add("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
    b.add("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>");
    b.add("<< >>");
    b.add("<< /Type /Outlines /First 6 0 R /Last 6 0 R /Count 1 >>");
    b.add("<< /Title (Chapter ALPHA-7731) /Parent 5 0 R /Dest [3 0 R /Fit] >>");
    let pdf = b.finish(1, "");
    let by_page = marks_by_page(&[mark(1, [0.0, 0.0, 50.0, 50.0])]).unwrap();
    let kept = clean::run(&pdf, &by_page, &Options::default(), &[], &[]).unwrap();
    assert!(String::from_utf8_lossy(&kept.bytes).contains("Chapter ALPHA-7731"));
    let gone = clean::run(&pdf, &by_page, &Options::default(), &["alpha-7731".to_string()], &[]).unwrap();
    assert!(!String::from_utf8_lossy(&gone.bytes).contains("ALPHA-7731"));
    assert!(gone.warnings.iter().any(|w| w.contains("bookmarks")));
}

// ---- real PDFium -----------------------------------------------------------------------------------------------------------

#[test]
fn text_under_a_mark_is_removed_and_text_outside_stays() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    assert!(text_of(engine, &original, 1).contains("ALPHA-7731"));
    let done = run(engine, &original, &[mark(1, fx::WORD)]);
    let text = text_of(engine, &done.bytes, 1);
    assert!(!text.contains("ALPHA") && !text.contains("7731"), "{text}");
    assert!(text.contains("Public heading"), "{text}");
    assert!(text.contains("Secret code"), "the start of the same line stays: {text}");
    assert!(text.contains("here"), "the end of the same line stays: {text}");
    assert!(text.contains("Footer stays put"), "{text}");
    assert_eq!(text_of(engine, &done.bytes, 2), "Page two text", "a page without marks is untouched");
    assert!(done.report.chars_removed >= 10 && done.report.text_objects_cut == 1, "{:?}", done.report);
    assert!(done.report.checks.len() >= 4);
}

#[test]
fn the_written_file_has_none_of_the_removed_text_in_any_stream() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let done = run(engine, &original, &[mark(1, fx::WORD)]);
    let found = scan::leaks(&done.bytes, &[squash("ALPHA-7731"), squash("ALPHA"), squash("7731")]).unwrap();
    assert!(found.is_empty(), "{found:?}");
    assert!(!scan::leaks(&original, &[squash("ALPHA-7731")]).unwrap().is_empty(), "the same scan does find it in the original");
    // And the file really is a file again: one table, the text still reads.
    assert_eq!(count(&done.bytes, b"%%EOF"), 1);
    assert_eq!(count(&done.bytes, b"startxref"), 1);
    assert!(Document::load_mem(&done.bytes).is_ok());
}

#[test]
fn an_image_under_a_mark_is_changed_and_the_rest_of_it_is_not() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    // The picture is 160 points wide: pixel (x, y) of the 8 by 8 gradient is 20 points.
    let inside = (130.0, 360.0);
    let outside = (210.0, 440.0);
    let before_in = pixel_at(engine, &original, inside.0, inside.1);
    let before_out = pixel_at(engine, &original, outside.0, outside.1);
    assert!(!is_black(before_in) && !is_black(before_out));
    let done = run(engine, &original, &[mark(1, fx::PICTURE)]);
    assert!(is_black(pixel_at(engine, &done.bytes, inside.0, inside.1)), "the marked part is black");
    let after_out = pixel_at(engine, &done.bytes, outside.0, outside.1);
    assert_eq!(after_out, before_out, "the rest of the picture keeps its pixels");
    assert_eq!(done.report.images_edited, 1, "{:?}", done.report);
    // The original picture is not in the file any more: every image stream is the new one.
    let doc = all_objects(&done.bytes);
    let gradient = fx::picture_pixels();
    for (_, o) in doc.objects.iter() {
        if let Object::Stream(s) = o
            && s.dict.get(b"Subtype").ok().and_then(|n| n.as_name().ok()) == Some(b"Image")
        {
            assert_ne!(s.decompressed_content().unwrap_or_else(|_| s.content.clone()), gradient, "the unedited pixels are still in the file");
        }
    }
    let images = doc.objects.values().filter(|o| matches!(o, Object::Stream(s) if s.dict.get(b"Subtype").ok().and_then(|n| n.as_name().ok()) == Some(b"Image"))).count();
    assert!(images <= 2, "the new picture and its soft mask, not the old one beside them: {images}");
    assert!(doc.objects.values().any(|o| matches!(o, Object::Stream(s) if s.dict.get(b"SMask").is_ok())), "PDFium wrote the new picture with a soft mask, as the count above allows for");
}

#[test]
fn a_picture_wholly_inside_a_mark_is_deleted() {
    let Some(engine) = engine() else { return };
    let done = run(engine, &fx::doc(), &[mark(1, [60.0, 290.0, 250.0, 470.0])]);
    assert_eq!(done.report.images_edited, 0);
    assert!(done.report.objects_removed >= 1);
    let doc = all_objects(&done.bytes);
    assert!(!doc.objects.values().any(|o| matches!(o, Object::Stream(s) if s.dict.get(b"Subtype").ok().and_then(|n| n.as_name().ok()) == Some(b"Image"))), "no picture is left in the file");
    assert!(is_black(pixel_at(engine, &done.bytes, 130.0, 360.0)));
}

#[test]
fn paths_under_a_mark_are_removed_and_other_paths_stay() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let red = (360.0, 540.0);
    assert!(pixel_at(engine, &original, red.0, red.1)[0] > 200, "the red rectangle is there before");
    let line = (425.0, 425.0);
    let line_before = pixel_at(engine, &original, line.0, line.1);
    let done = run(engine, &original, &[mark(1, fx::RED)]);
    // The rectangle crosses the mark, so it goes whole (PDFium cannot cut a path); the black box covers the mark.
    let after = pixel_at(engine, &done.bytes, red.0, red.1);
    assert!(after.iter().all(|c| *c > 200), "the red rectangle is gone, the page is white there: {after:?}");
    assert!(is_black(pixel_at(engine, &done.bytes, 400.0, 520.0)));
    assert_eq!(pixel_at(engine, &done.bytes, line.0, line.1), line_before, "a path that does not touch a mark is unchanged");
    assert!(done.report.objects_removed >= 2, "the red rectangle and the green square: {:?}", done.report);
    assert!(done.report.warnings.iter().any(|w| w.contains("removed whole")), "{:?}", done.report.warnings);
    // The fill operator for the red rectangle is gone from the content.
    let content = scan_content(&done.bytes);
    assert!(!content.contains("1 0 0 rg") && !content.contains("1 0 0  rg"), "{content}");
}

fn scan_content(bytes: &[u8]) -> String {
    let doc = all_objects(bytes);
    let page = crate::pdf_annots::page_ids(&doc)[0];
    String::from_utf8_lossy(&doc.get_page_content(page).unwrap()).into_owned()
}

#[test]
fn annotations_and_form_fields_under_marks_are_gone_after_the_whole_run() {
    let Some(engine) = engine() else { return };
    let done = run(engine, &fx::doc(), &[mark(1, fx::WORD), mark(1, fx::PICTURE)]);
    let text = String::from_utf8_lossy(&done.bytes).into_owned();
    assert!(!text.contains("secret note") && !text.contains("PQRS-4521"), "annotation text and field value");
    assert!(text.contains("keep me"));
    assert_eq!((done.report.annotations_removed, done.report.fields_cleared), (1, 1));
}

#[test]
fn a_full_rewrite_leaves_no_earlier_revision() {
    let Some(engine) = engine() else { return };
    let original = fx::doc_with_history();
    assert_eq!(count(&original, b"%%EOF"), 2, "the input has two revisions");
    let found = scan::leaks(&original, &[squash("ALPHA-7731")]).unwrap();
    assert!(found.iter().any(|l| l.contains("the file's bytes") || l.contains("a stream")), "{found:?}");
    let done = run(engine, &original, &[mark(1, fx::WORD)]);
    assert_eq!(count(&done.bytes, b"%%EOF"), 1);
    assert!(scan::leaks(&done.bytes, &[squash("ALPHA-7731")]).unwrap().is_empty());
    assert!(!String::from_utf8_lossy(&done.bytes).contains("Public heading"), "the replaced revision's text is not carried along either way: {}", text_of(engine, &done.bytes, 1));
}

#[test]
fn metadata_is_stripped_unless_the_user_keeps_it() {
    let Some(engine) = engine() else { return };
    let done = run(engine, &fx::doc(), &[mark(1, fx::WORD)]);
    let doc = all_objects(&done.bytes);
    assert!(doc.trailer.get(b"Info").is_err() && doc.catalog().unwrap().get(b"Metadata").is_err());
    assert!(!String::from_utf8_lossy(&done.bytes).contains("Secret Project"));
    assert!(done.report.metadata_stripped);
    let kept = redact(engine, &fx::doc(), &[mark(1, fx::WORD)], &Options { strip_metadata: false, ..Options::default() }).unwrap_or_else(|e| panic!("{e}"));
    assert!(String::from_utf8_lossy(&kept.bytes).contains("Secret Project"));
    assert!(!kept.report.metadata_stripped);
}

#[test]
fn a_signed_file_needs_consent_and_loses_its_signature() {
    let Some(engine) = engine() else { return };
    let signed = fx::signed(None);
    let marks = [mark(1, fx::WORD)];
    assert!(matches!(redact(engine, &signed, &marks, &Options::default()), Err(Error::NeedsSignatureConsent)));
    let done = redact(engine, &signed, &marks, &Options { accept_signatures: true, ..Options::default() }).unwrap_or_else(|e| panic!("{e}"));
    assert!(!crate::pdf_annots::security(&done.bytes).signed);
    assert!(done.report.signatures_removed >= 1);
    assert!(!text_of(engine, &done.bytes, 1).contains("ALPHA"));
    // A certified file that forbids changes is refused whatever the user says.
    for p in [1, 2] {
        let r = redact(engine, &fx::signed(Some(p)), &marks, &Options { accept_signatures: true, ..Options::default() });
        assert!(matches!(r, Err(Error::Certified(q)) if q == p), "{:?}", r.err());
    }
}

#[test]
fn a_file_that_fails_the_checks_is_deleted_and_not_reported_as_done() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let mut done = run(engine, &original, &[mark(1, fx::WORD)]);
    let dir = std::env::temp_dir().join(format!("hivemind-redact-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let path = dir.join("out.pdf");
    // The honest result passes and stays on disk.
    commands::write_checked(engine, &original, &done.bytes, &done.context, &path, |p, b| std::fs::write(p, b).map_err(|e| e.to_string())).unwrap();
    assert!(path.exists());
    std::fs::remove_file(&path).unwrap();
    // A check that cannot pass (a word the page still shows) fails the written file: the output is deleted.
    done.context.needles.push(squash("Public heading"));
    let why = commands::write_checked(engine, &original, &done.bytes, &done.context, &path, |p, b| std::fs::write(p, b).map_err(|e| e.to_string())).unwrap_err();
    assert!(why.contains("did not pass the checks") && why.contains("was discarded"), "{why}");
    assert!(!path.exists(), "no output is left behind");
    // A write that fails is not turned into success either.
    let why = commands::write_checked(engine, &original, &done.bytes, &done.context, &path, |_, _| Err("disk full".into())).unwrap_err();
    assert_eq!(why, "disk full");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_changed_output_fails_the_checks_in_memory_too() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let done = run(engine, &original, &[mark(1, fx::WORD)]);
    // The original is not redacted: the checks on it fail on text, on the word in the streams and on the unfilled area.
    let problems = recheck(engine, &original, &original, &done.context).unwrap_err();
    assert!(problems.iter().any(|p| p.contains("still in the text layer") || p.contains("characters under a mark")), "{problems:?}");
    assert!(problems.iter().any(|p| p.contains("is still in")), "{problems:?}");
    assert!(problems.iter().any(|p| p.contains("not filled")), "{problems:?}");
}

#[test]
fn a_scan_is_blacked_out_and_the_old_ocr_result_does_not_follow_the_new_file() {
    use crate::ocr::{store, OcrLine, OcrPage, OcrWord};
    let Some(engine) = engine() else { return };
    let Some(scan) = crate::ocr::tests::scanned_pdf(&["Quarterly budget review"]) else { return };
    assert!(text_of(engine, &scan, 1).is_empty(), "the fixture has no text layer");
    // Text recognised earlier is kept by the hash of the file it was read from.
    let dir = std::env::temp_dir().join(format!("hivemind-redact-ocr-{}", std::process::id()));
    let line = OcrLine { text: "Quarterly budget review".into(), words: vec![OcrWord { text: "Quarterly".into(), x: 1.0, y: 2.0, w: 3.0, h: 4.0 }] };
    let record = store::Record { lang: "en-US".into(), engine: "fake".into(), pages: std::collections::BTreeMap::from([(1, OcrPage { width: 10, height: 20, lines: vec![line] })]) };
    let old_hash = crate::files::sha256(&scan);
    store::save(&dir, &old_hash, &record).unwrap();

    let ink = (21.0, 104.0);
    assert!(!is_black(pixel_in(engine, &scan, (300.0, 200.0), 250.0, 20.0)), "the page is white away from the text");
    let done = run(engine, &scan, &[mark(1, [15.0, 90.0, 190.0, 125.0])]);
    assert_eq!(done.report.images_edited, 1, "{:?}", done.report);
    for (x, y) in [ink, (60.0, 100.0), (100.0, 110.0), (180.0, 95.0)] {
        assert!(is_black(pixel_in(engine, &done.bytes, (300.0, 200.0), x, y)), "({x}, {y}) under the mark is black");
    }
    assert!(!is_black(pixel_in(engine, &done.bytes, (300.0, 200.0), 250.0, 20.0)), "away from the mark the scan is as it was");
    // The new file is a different file: the recognised words of the old one are not found for it, so the index cannot take them over.
    let new_hash = crate::files::sha256(&done.bytes);
    assert_ne!(new_hash, old_hash);
    assert!(store::load(&dir, &old_hash).is_some());
    assert!(store::load(&dir, &new_hash).is_none(), "no OCR result is copied to the redacted file");
    let _ = std::fs::remove_dir_all(&dir);
}

// ---- review fixes (eeae409 and 8d61207) --------------------------------------------------------------------------------------

fn temp(name: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!("hivemind-redact-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn stamp_of(bytes: &[u8]) -> crate::files::Stamp {
    crate::files::Stamp { sha256: crate::files::sha256(bytes), size: bytes.len() as u64, mtime_ms: 0 }
}

#[test]
fn nothing_points_at_a_removed_annotation_or_field_and_what_they_said_is_searched_for() {
    // R2: a reply outside the marks names the note under one by /IRT, and the form's /CO names the field under the other.
    let linked = fx::doc_variant(fx::Variant::Linked);
    assert!(String::from_utf8_lossy(&linked).contains("/IRT 7 0 R") && String::from_utf8_lossy(&linked).contains("/CO [11 0 R]"));
    let by_page = marks_by_page(&[mark(1, fx::WORD), mark(1, fx::PICTURE)]).unwrap();
    let cleaned = clean::run(&linked, &by_page, &Options::default(), &[], &[]).unwrap();
    let text = String::from_utf8_lossy(&cleaned.bytes).into_owned();
    assert!(!text.contains("secret note") && !text.contains("PQRS-4521"), "the removed objects are not reachable through /IRT or /CO");
    assert!(!text.contains("/IRT"), "the reply's reference to the removed note is gone");
    let doc = all_objects(&cleaned.bytes);
    let form = doc.get_dictionary(doc.catalog().unwrap().get(b"AcroForm").unwrap().as_reference().unwrap()).unwrap();
    assert!(form.get(b"CO").map_or(true, |co| co.as_array().unwrap().is_empty()), "the form's /CO names no removed field");
    assert!(text.contains("keep me"), "the reply stays");
    for n in ["secretnote", "alpha-7731", "pqrs-4521"] {
        assert!(cleaned.needles.iter().any(|x| x.contains(n)), "{n} is searched for: {:?}", cleaned.needles);
    }
    // A word the document still shows is left out, as for text.
    let again = clean::run(&linked, &by_page, &Options::default(), &[], &[squash("Secret code here")]).unwrap();
    assert!(!again.needles.iter().any(|x| x == "secret"));
}

#[test]
fn the_scan_decodes_ascii_hex_and_chains_and_fails_on_a_stream_it_cannot_open() {
    // R6
    let content = b"BT /F1 18 Tf 20 100 Td (Secret code ALPHA-7731 here) Tj ET";
    let hex = fx::filtered("/ASCIIHexDecode", &fx::hex(content), None);
    let found = scan::leaks(&hex, &[squash("ALPHA-7731")]).unwrap();
    assert!(found.iter().any(|l| l.contains("a stream (object 5)")) && found.iter().any(|l| l.contains("the text of page 1")), "{found:?}");
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::default());
    std::io::Write::write_all(&mut z, content).unwrap();
    let chained = fx::filtered("[/ASCIIHexDecode /FlateDecode]", &fx::hex(&z.finish().unwrap()), None);
    assert!(!scan::leaks(&chained, &[squash("ALPHA-7731")]).unwrap().is_empty(), "hex, then Flate");
    assert!(scan::leaks(&hex, &[squash("nothere")]).unwrap().is_empty(), "a clean hex stream is clean");
    let odd = fx::filtered("/ASCIIHexDecode", &fx::hex(content), Some(("/DCTDecode", b"\xff\xd8junk")));
    let found = scan::leaks(&odd, &[squash("nothere")]).unwrap();
    assert!(found.iter().any(|l| l.contains("could not be decoded") && l.contains("DCTDecode")), "a stream that cannot be opened is a failure: {found:?}");
}

#[test]
fn a_map_with_codes_of_no_bytes_does_not_hold_the_scan() {
    // R12: without the fix the decoder takes zero-byte steps for ever.
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let found = scan::leaks(&fx::glyph_coded_bad_map(), &["ss".to_string()]);
        let _ = tx.send(found);
    });
    let found = rx.recv_timeout(std::time::Duration::from_secs(10)).expect("the scan did not finish").unwrap();
    assert!(found.iter().any(|l| l.contains("the text of page 1")), "the real code still decodes: {found:?}");
}

#[test]
fn a_reply_and_the_form_do_not_keep_removed_objects_through_the_whole_run() {
    let Some(engine) = engine() else { return };
    let done = run(engine, &fx::doc_variant(fx::Variant::Linked), &[mark(1, fx::WORD), mark(1, fx::PICTURE)]);
    let text = String::from_utf8_lossy(&done.bytes).into_owned();
    assert!(!text.contains("secret note") && !text.contains("PQRS-4521"));
}

#[test]
fn an_unmarked_page_that_lists_the_picture_without_drawing_it_does_not_keep_it() {
    // R3
    let Some(engine) = engine() else { return };
    let original = fx::doc_variant(fx::Variant::Linked);
    // The picture lies wholly inside the mark, so the page no longer draws it at all.
    let done = run(engine, &original, &[mark(1, [60.0, 290.0, 250.0, 470.0])]);
    let doc = all_objects(&done.bytes);
    assert!(!doc.objects.values().any(|o| matches!(o, Object::Stream(s) if s.dict.get(b"Subtype").ok().and_then(|n| n.as_name().ok()) == Some(b"Image"))), "the original picture is still reachable from the other page");
    let pages = crate::pdf_annots::page_ids(&doc);
    let second = doc.get_dictionary(pages[1]).unwrap();
    let res = second.get(b"Resources").unwrap().as_dict().unwrap();
    assert!(res.get(b"XObject").is_err() || res.get(b"XObject").unwrap().as_dict().unwrap().is_empty(), "the unused entry is gone from page 2");
}

#[test]
fn pages_that_share_one_xobject_dictionary_keep_what_any_of_them_draws() {
    // R8
    let Some(engine) = engine() else { return };
    let original = fx::doc_variant(fx::Variant::Shared);
    let size = (612.0, 792.0);
    let before = pixel_on(engine, &original, 2, size, 100.0, 100.0);
    assert!(!is_black(before) && before != [255, 255, 255], "page 2 draws the picture: {before:?}");
    // Page 1 stops drawing the picture altogether (it lies inside the mark); page 2 still does, through the same dictionary.
    let done = run(engine, &original, &[mark(1, [60.0, 290.0, 250.0, 470.0])]);
    assert_eq!(pixel_on(engine, &done.bytes, 2, size, 100.0, 100.0), before, "page 2 still draws its picture");
    assert!(is_black(pixel_on(engine, &done.bytes, 1, size, 130.0, 360.0)), "page 1 is redacted");
}

#[test]
fn replacing_keeps_the_exact_old_bytes_in_history_even_when_there_is_history_and_tells_the_index() {
    // R1, R4
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let done = run(engine, &original, &[mark(1, fx::WORD)]);
    let dir = temp("replace");
    let (full, hist) = (dir.join("a.pdf"), dir.join("history"));
    std::fs::write(&full, &original).unwrap();
    // The file already has a version, as most files do; the old save path then kept nothing new.
    crate::history::snapshot(&hist, &full, b"%PDF-1.4 an older version", "you", 1).unwrap();
    let told = std::cell::Cell::new(0);
    replace_ok(engine, &hist, &full, &original, &done, &told);
    assert_eq!(told.get(), 1, "the index is told once, after the write");
    assert_eq!(std::fs::read(&full).unwrap(), done.bytes);
    let kept: Vec<_> = crate::history::list(&hist, &full).into_iter().map(|e| e.sha256).collect();
    assert!(kept.contains(&crate::files::sha256(&original)), "the version that was replaced is in History");
    let _ = std::fs::remove_dir_all(&dir);
}

fn replace_ok(engine: &dyn Engine, hist: &std::path::Path, full: &std::path::Path, original: &[u8], done: &Redacted, told: &std::cell::Cell<i32>) {
    commands::replace_checked(engine, hist, full, original, done, &stamp_of(original), crate::files::MAX_READ, || told.set(told.get() + 1)).unwrap();
}

#[test]
fn a_replace_that_cannot_be_made_safely_changes_nothing() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let mut done = run(engine, &original, &[mark(1, fx::WORD)]);
    let dir = temp("refuse");
    let (full, hist) = (dir.join("a.pdf"), dir.join("history"));
    std::fs::write(&full, &original).unwrap();
    let told = std::cell::Cell::new(0);
    let try_it = |done: &Redacted, original: &[u8], limit: u64| commands::replace_checked(engine, &hist, &full, original, done, &stamp_of(original), limit, || told.set(told.get() + 1));
    // R9: the result is over the limit.
    let why = try_it(&done, &original, 10).unwrap_err();
    assert!(why.contains("over the 64 MB limit"), "{why}");
    // The file is not the version the marks were made on.
    std::fs::write(&full, b"changed meanwhile").unwrap();
    assert!(try_it(&done, &original, 1 << 30).unwrap_err().contains("changed on disk"));
    // R5: a signed file on disk is copy only, whatever the caller sent.
    let signed = fx::signed(None);
    let sdone = redact(engine, &signed, &[mark(1, fx::WORD)], &Options { accept_signatures: true, ..Options::default() }).unwrap_or_else(|e| panic!("{e}"));
    std::fs::write(&full, &signed).unwrap();
    let why = try_it(&sdone, &signed, 1 << 30).unwrap_err();
    assert!(why.contains("digitally signed") && why.contains("copy"), "{why}");
    assert_eq!(std::fs::read(&full).unwrap(), signed);
    // R4: too big for History to keep: refused, not replaced without a copy.
    let big = vec![b'x'; crate::history::MAX_SNAPSHOT as usize + 1];
    std::fs::write(&full, &big).unwrap();
    let why = try_it(&done, &big, 1 << 30).unwrap_err();
    assert!(why.contains("16 MB") && why.contains("copy"), "{why}");
    assert_eq!(std::fs::read(&full).unwrap().len(), big.len());
    // After the write the checks run again: when they fail the original comes back.
    std::fs::write(&full, &original).unwrap();
    done.context.needles.push(squash("Public heading"));
    let why = try_it(&done, &original, 1 << 30).unwrap_err();
    assert!(why.contains("the original was put back"), "{why}");
    assert_eq!(std::fs::read(&full).unwrap(), original);
    assert_eq!(told.get(), 0, "the index is told only of a replace that held");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_copy_that_fails_its_checks_puts_back_the_file_it_was_written_over() {
    let Some(engine) = engine() else { return };
    let original = fx::doc();
    let mut done = run(engine, &original, &[mark(1, fx::WORD)]);
    done.context.needles.push(squash("Public heading"));
    let dir = temp("overwrite");
    let path = dir.join("out.pdf");
    std::fs::write(&path, b"a file the user chose to overwrite").unwrap();
    let why = commands::write_checked(engine, &original, &done.bytes, &done.context, &path, |p, b| std::fs::write(p, b).map_err(|e| e.to_string())).unwrap_err();
    assert!(why.contains("did not pass the checks"), "{why}");
    assert_eq!(std::fs::read(&path).unwrap(), b"a file the user chose to overwrite", "not deleted, put back");
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn part_of_a_glyph_coded_line_stays_readable() {
    let Some(engine) = engine() else { return };
    let original = fx::glyph_coded();
    let done = redact(engine, &original, &[mark(1, [15.0, 95.0, 41.0, 125.0])], &Options::default()).unwrap_or_else(|e| panic!("{e}"));
    let after = text_of(engine, &done.bytes, 1);
    assert!(after.contains("FE") && !after.contains("SA") && !after.contains("SAFE"), "the first two glyphs go, the last two stay: {after:?}");
    assert!(after.contains("BOAT"), "the second line is untouched: {after:?}");}

#[test]
fn text_shown_by_glyph_codes_is_removed_and_the_codes_are_not_in_the_file() {
    let Some(engine) = engine() else { return };
    let original = fx::glyph_coded();
    let before = text_of(engine, &original, 1);
    assert!(before.contains("SAFE"), "PDFium reads the ToUnicode map: {before}");
    // Mark the whole first line (y 100) and leave the second (y 60).
    let done = redact(engine, &original, &[mark(1, [10.0, 95.0, 200.0, 125.0])], &Options::default());
    match done {
        Ok(done) => {
            let after = text_of(engine, &done.bytes, 1);
            assert!(!after.contains("SAFE"), "{after}");
            assert!(scan::leaks(&done.bytes, &["safe".to_string()]).unwrap().is_empty());
        }
        Err(e) => panic!("{e}"),
    }
}
