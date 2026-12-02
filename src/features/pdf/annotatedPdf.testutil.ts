import { PDFDocument, PDFName, PDFString, StandardFonts } from "pdf-lib";

/** A one-page PDF with a yellow highlight over (100, 700)-(300, 720) and a link to https://example.com, as Acrobat writes them. */
export async function pdfWithAnnotations(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const ctx = doc.context;
  const ap = ctx.stream("1 1 0 rg 0 0 200 20 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 20] });
  const highlight = ctx.obj({
    Type: "Annot", Subtype: "Highlight", Rect: [100, 700, 300, 720], QuadPoints: [100, 720, 300, 720, 100, 700, 300, 700],
    C: [1, 1, 0], F: 4, Contents: PDFString.of("check this"), T: PDFString.of("Reviewer"), AP: { N: ctx.register(ap) },
  });
  const link = ctx.obj({
    Type: "Annot", Subtype: "Link", Rect: [100, 600, 200, 620], Border: [0, 0, 0],
    A: { Type: "Action", S: "URI", URI: PDFString.of("https://example.com") },
  });
  page.node.set(PDFName.of("Annots"), ctx.obj([ctx.register(highlight), ctx.register(link)]));
  return doc.save();
}

/** A one-page PDF with a /Text (sticky note) annotation that has no appearance stream, as some apps write them. */
export async function pdfWithBareNote(userUnit?: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const ctx = doc.context;
  const note = ctx.obj({
    Type: "Annot", Subtype: "Text", Rect: [50, 700, 70, 720], Contents: PDFString.of("remember this"), T: PDFString.of("Reviewer"), Name: "Note", F: 4,
  });
  page.node.set(PDFName.of("Annots"), ctx.obj([ctx.register(note)]));
  if (userUnit) page.node.set(PDFName.of("UserUnit"), ctx.obj(userUnit));
  return doc.save();
}

/** The text and where it is drawn on page 1 of `pdfWithLinks`, so a test can mark a word of it. */
export const LINKS_TEXT = { text: "Alpha beta gamma", x: 72, y: 700, size: 12 };

/** A two-page PDF for the links and the annotation sidebar.
 *  Page 1: the text "Alpha beta gamma", a yellow highlight over "beta" (author Reviewer, contents "check this"), a note by Ann with no appearance,
 *  and nine links (top to bottom): to page 2 by `/Dest`, by a named destination (`chapter2`), `https://example.com`, `mailto:`, `javascript:`,
 *  `file:`, a Launch action, a GoToR action and the NextPage named action.
 *  Page 2: the text "Chapter two" and a strike-out by Bob. The outline has "Chapter 1" and "Chapter 2" with the child "Section 2.1" (named). */
export async function pdfWithLinks(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([612, 792]);
  const p2 = doc.addPage([612, 792]);
  const ctx = doc.context;
  const { text, x, y, size } = LINKS_TEXT;
  p1.drawText(text, { x, y, size, font });
  p2.drawText("Chapter two", { x: 72, y: 400, size, font });
  const beta = [x + font.widthOfTextAtSize("Alpha ", size), x + font.widthOfTextAtSize("Alpha beta", size)];
  const top = y + size, bottom = y - 3;
  const ap = ctx.stream("1 1 0 rg 0 0 40 15 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 40, 15] });
  const highlight = ctx.obj({
    Type: "Annot", Subtype: "Highlight", Rect: [beta[0], bottom, beta[1], top], QuadPoints: [beta[0], top, beta[1], top, beta[0], bottom, beta[1], bottom],
    C: [1, 1, 0], F: 4, Contents: PDFString.of("check this"), T: PDFString.of("Reviewer"), M: PDFString.of("D:20260102030405Z"), AP: { N: ctx.register(ap) },
  });
  const note = ctx.obj({
    Type: "Annot", Subtype: "Text", Rect: [50, 600, 70, 620], Contents: PDFString.of("remember this"), T: PDFString.of("Ann"), M: PDFString.of("D:20260301000000Z"), Name: "Note", F: 4, C: [1, 0.8, 0],
  });
  const dest2 = ctx.obj([p2.ref, PDFName.of("XYZ"), 72, 400, null]);
  let row = 540;
  const link = (extra: Record<string, unknown>) => {
    const l = ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [72, row - 14, 200, row], Border: [0, 0, 0], ...extra });
    row -= 20;
    return ctx.register(l);
  };
  const uri = (u: string) => link({ A: { Type: "Action", S: "URI", URI: PDFString.of(u) } });
  p1.node.set(PDFName.of("Annots"), ctx.obj([
    ctx.register(highlight), ctx.register(note),
    link({ Dest: dest2 }),
    link({ A: { Type: "Action", S: "GoTo", D: PDFString.of("chapter2") } }),
    uri("https://example.com"), uri("mailto:someone@example.com"), uri("javascript:alert(1)"), uri("file:///C:/Windows/System32/calc.exe"),
    link({ A: { Type: "Action", S: "Launch", F: PDFString.of("calc.exe") } }),
    link({ A: { Type: "Action", S: "GoToR", F: PDFString.of("other.pdf"), D: ctx.obj([0, PDFName.of("Fit")]) } }),
    link({ A: { Type: "Action", S: "Named", N: PDFName.of("NextPage") } }),
  ]));
  const strike = ctx.obj({
    Type: "Annot", Subtype: "StrikeOut", Rect: [72, 397, 140, 412], QuadPoints: [72, 412, 140, 412, 72, 397, 140, 397], C: [1, 0, 0], F: 4,
    Contents: PDFString.of("cut"), T: PDFString.of("Bob"), M: PDFString.of("D:20260215120000Z"),
  });
  p2.node.set(PDFName.of("Annots"), ctx.obj([ctx.register(strike)]));
  // Named destinations: the catalog's /Names /Dests name tree.
  const named = ctx.obj({ Names: [PDFString.of("chapter2"), dest2, PDFString.of("section21"), ctx.obj([p2.ref, PDFName.of("XYZ"), 72, 300, null])] });
  doc.catalog.set(PDFName.of("Names"), ctx.obj({ Dests: named }));
  // Outline: Chapter 1 (page 1), Chapter 2 (page 2, with a child by name).
  const root = ctx.nextRef(), c1 = ctx.nextRef(), c2 = ctx.nextRef(), s21 = ctx.nextRef();
  ctx.assign(root, ctx.obj({ Type: "Outlines", First: c1, Last: c2, Count: 3 }));
  ctx.assign(c1, ctx.obj({ Title: PDFString.of("Chapter 1"), Parent: root, Next: c2, Dest: [p1.ref, PDFName.of("Fit")] }));
  ctx.assign(c2, ctx.obj({ Title: PDFString.of("Chapter 2"), Parent: root, Prev: c1, First: s21, Last: s21, Count: 1, Dest: [p2.ref, PDFName.of("XYZ"), 72, 400, null] }));
  ctx.assign(s21, ctx.obj({ Title: PDFString.of("Section 2.1"), Parent: c2, Dest: PDFString.of("section21") }));
  doc.catalog.set(PDFName.of("Outlines"), root);
  return doc.save();
}

/** A two-page PDF whose page 1 has links that look like web links but are not URI actions: a Launch and a GoToR action whose file is an
 *  https address, and a script that calls `app.launchURL`; then a `javascript:` URI (pdf.js draws no anchor for it) and a real https URI. */
export async function pdfWithDisguisedLinks(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const p1 = doc.addPage([612, 792]);
  doc.addPage([612, 792]);
  const ctx = doc.context;
  let row = 700;
  const link = (A: Record<string, unknown>) => {
    const l = ctx.obj({ Type: "Annot", Subtype: "Link", Rect: [72, row - 14, 200, row], Border: [0, 0, 0], A } as never);
    row -= 20;
    return ctx.register(l);
  };
  p1.node.set(PDFName.of("Annots"), ctx.obj([
    link({ Type: "Action", S: "Launch", F: PDFString.of("https://launch.example/x.exe") }),
    link({ Type: "Action", S: "GoToR", F: PDFString.of("https://remote.example/other.pdf"), D: ctx.obj([0, PDFName.of("Fit")]) }),
    link({ Type: "Action", S: "JavaScript", JS: PDFString.of('app.launchURL("https://js.example/", true);') }),
    link({ Type: "Action", S: "URI", URI: PDFString.of("javascript:alert(1)") }),
    link({ Type: "Action", S: "URI", URI: PDFString.of("https://example.com") }),
  ]));
  return doc.save();
}
