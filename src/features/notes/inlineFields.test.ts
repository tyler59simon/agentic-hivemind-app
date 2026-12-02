import { describe, expect, it } from "vitest";
import cases from "./fixtures/inline_fields.json";
import { FIELD_CHARS, MAX_FIELDS, fieldName, inlineFields, lineFields } from "./inlineFields";

describe("inline fields", () => {
  for (const c of cases as { name: string; lines: string[]; fields: [number, number, string, string][] }[]) {
    it(`reads the shared case: ${c.name}`, () => {
      const got = inlineFields(c.lines).map((f) => [f.line, f.item ? 1 : 0, f.key, f.value]);
      expect(got).toEqual(c.fields);
    });
  }

  it("skips the front matter lines and caps a page", () => {
    expect(inlineFields(["---", "a:: b", "---", "c:: d"], 3)).toHaveLength(1);
    const many = Array.from({ length: MAX_FIELDS + 20 }, (_, i) => `k${i}:: v`);
    expect(inlineFields(many)).toHaveLength(MAX_FIELDS);
    expect(inlineFields([`k:: ${"x".repeat(FIELD_CHARS + 50)}`])[0].value).toHaveLength(FIELD_CHARS);
  });

  it("cuts a value at the cap only for the index, not for drawing", () => {
    const long = "x".repeat(FIELD_CHARS + 100);
    expect(lineFields(`k:: ${long}`).fields[0].value).toBe(long);
    expect(lineFields(`[k:: ${long}] end`).fields[0].value).toBe(long);
    expect(inlineFields([`k:: ${long}`])[0].value).toHaveLength(FIELD_CHARS);
  });

  it("gives each field's span for drawing", () => {
    const line = "Some (a:: 1) and [b:: two] end";
    const { fields } = lineFields(line);
    expect(fields.map((f) => line.slice(f.from, f.to))).toEqual(["(a:: 1)", "[b:: two]"]);
    const bare = lineFields("- [ ] key:: value  ");
    expect(bare.item).toBe(true);
    expect(bare.fields[0]).toMatchObject({ key: "key", value: "value", from: 6, to: 17, bare: true });
  });

  it("names a field the way Dataview does", () => {
    expect(fieldName("Due Date")).toBe("due-date");
    expect(fieldName("a_b  c")).toBe("a-b-c");
  });
});
