import { PDFDocument, PDFName, PDFString } from "pdf-lib";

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
