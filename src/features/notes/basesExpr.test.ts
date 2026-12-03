// OBS-2 Stage H: the Bases expression language, its functions, date maths and its errors.
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExprError, Unavailable, compareVal, evalAst, evalTruth, formulaValue, makeFormulas, parseBasesExpr, parseDuration, show, shortError, staticProblems, type Val } from "./basesExpr";
import type { QueryRow } from "./queries";
import type { TypeMap } from "./propertyTypes";

const row = (props: QueryRow["props"] = {}, extra: Partial<QueryRow> = {}): QueryRow => ({ notebook: "nb", path: "Books/Dune.md", title: "Dune", hash: "h", props, ...extra });
const run = (src: string, props: QueryRow["props"] = {}, types?: TypeMap, extra: Partial<QueryRow> = {}, formulas: Record<string, string> = {}): Val =>
  evalAst(parseBasesExpr(src), row(props, extra), makeFormulas(formulas, types));
const text = (src: string, props: QueryRow["props"] = {}, types?: TypeMap) => show(run(src, props, types));
const local = (y: number, m: number, d: number, h = 0, mi = 0) => new Date(y, m - 1, d, h, mi).getTime();

afterEach(() => vi.useRealTimers());

describe("reading expressions", () => {
  it("reads literals, operators with their precedence, lists and parentheses", () => {
    expect(run("1 + 2 * 3")).toBe(7);
    expect(run("(1 + 2) * 3")).toBe(9);
    expect(run("10 - 4 - 3")).toBe(3);
    expect(run("7 % 4")).toBe(3);
    expect(run("-2 + 5")).toBe(3);
    expect(run("2.5 * 2")).toBe(5);
    expect(run('"a" + "b"')).toBe("ab");
    expect(run("'it\\'s'")).toBe("it's");
    expect(run("true && false || true")).toBe(true);
    expect(run("!false")).toBe(true);
    expect(run("[1, 2, 3]")).toEqual([1, 2, 3]);
    expect(run("null")).toBeNull();
    expect(run("1 < 2 == true")).toBe(true);
  });

  it("names the place of a syntax error and refuses what is not in the language", () => {
    const bad = ["1 +", "(1", "a b", '"open', "1 = 2", "a..b", "x[", "[1,", "", "   ", "1 @ 2", "(1)(2)"];
    for (const s of bad) expect(() => parseBasesExpr(s), s).toThrow(ExprError);
    expect(() => parseBasesExpr("1 +")).toThrow(/ends too soon/);
    expect(() => parseBasesExpr("1 @ 2")).toThrow(/at 3/);
    expect(() => parseBasesExpr("(".repeat(200) + "1" + ")".repeat(200))).toThrow(/too deeply/);
    expect(() => parseBasesExpr("1".repeat(3000))).toThrow(/too long/);
  });

  it("does not run JavaScript: a function that is not in the list is an error, not a call", () => {
    expect(() => run('eval("1")')).toThrow(Unavailable);
    expect(() => run("constructor.constructor('return 1')()")).toThrow(ExprError);
    expect(() => run('"a".constructor()')).toThrow(Unavailable);
    expect(() => run("note.__proto__")).not.toThrow();
    expect(run("note.__proto__")).toBeNull();
  });
});

describe("properties", () => {
  it("reads a bare name, note.x and note[\"x y\"] as the page's property, and a missing one as null", () => {
    expect(run("price", { price: "10" })).toBe(10);
    expect(run("note.price", { price: "10" })).toBe(10);
    expect(run('note["page count"]', { "page count": "3" })).toBe(3);
    expect(run("missing")).toBeNull();
    expect(run("missing + 1")).toBeNull();
    expect(run("missing.contains('x')")).toBeNull();
  });

  it("reads a property by its type: text stays text, a number is a number, a checkbox a boolean, a date a date, a list a list", () => {
    const types: TypeMap = { code: "text", year: "number", done: "checkbox", due: "date", tags2: "multitext" };
    const props = { code: "001", year: "1965", done: "TRUE", due: "2026-01-31", tags2: "solo" };
    expect(run("code", props, types)).toBe("001");
    expect(run("code == 1", props, types)).toBe(false);
    expect(run("year + 1", props, types)).toBe(1966);
    expect(run("done", props, types)).toBe(true);
    expect(run("due.year", props, types)).toBe(2026);
    expect(run("tags2", props, types)).toEqual(["solo"]);
    // With no type a value is a number or a boolean when it looks like one, as the index compares it.
    expect(run("code == 1", props)).toBe(true);
    expect(run("done", props)).toBe(true);
  });

  it("reads file properties, with the creation time and size from the index row", () => {
    const extra = { mtimeMs: local(2026, 3, 4, 10, 30), ctimeMs: local(2026, 1, 2), size: 120 };
    expect(text("file.name", {}, undefined)).toBe("Dune.md");
    expect(run("file.basename")).toBe("Dune");
    expect(run("file.path")).toBe("Books/Dune.md");
    expect(run("file.folder")).toBe("Books");
    expect(run("file.ext")).toBe("md");
    expect(show(run("file.mtime", {}, undefined, extra))).toBe("2026-03-04 10:30");
    expect(show(run("file.ctime", {}, undefined, extra))).toBe("2026-01-02");
    expect(run("file.size", {}, undefined, extra)).toBe(120);
    expect(run("file.size")).toBeNull();
    expect(run("file.inFolder('Books')")).toBe(true);
    expect(run("file.inFolder('books/')")).toBe(true);
    expect(run("file.inFolder('Other')")).toBe(false);
    expect(run("file.hasProperty('x')", { x: "1" })).toBe(true);
    expect(run("file.hasProperty('y')", { x: "1" })).toBe(false);
    expect(show(run("file.asLink()"))).toBe("Dune.md");
    expect(show(run("link(file, 'Shown')"))).toBe("Shown");
  });

  it("says that tags, links and this are not read, as Unavailable", () => {
    for (const s of ["file.tags", "file.links", "file.hasTag('a')", "file.hasLink('B')", "this.x"]) expect(() => run(s), s).toThrow(Unavailable);
    expect(staticProblems(parseBasesExpr("file.hasTag('a') && file.tags.contains('b') && foo.bar()"))).toEqual([
      "file.hasTag() is not read from the index", "file.tags is not read from the index", "bar() is not supported",
    ]);
    expect(staticProblems(parseBasesExpr("if(x > 1, file.name.lower(), now())"))).toEqual([]);
  });
});

describe("formulas", () => {
  const f = { ppu: "price / pages", label: 'status + ": " + formula.ppu.round(2)', loop: "formula.loop + 1", a: "formula.b", b: "formula.a", bad: "1 +" };

  it("reads other formulas, and says a formula that refers to itself, an undefined one and a bad one are errors", () => {
    const props = { price: "10", pages: "4", status: "ok" };
    expect(run("formula.ppu", props, undefined, {}, f)).toBe(2.5);
    expect(run("formula.label", props, undefined, {}, f)).toBe("ok: 2.5");
    expect(() => run("formula.loop", props, undefined, {}, f)).toThrow(/refers to itself/);
    expect(() => run("formula.a", props, undefined, {}, f)).toThrow(/refers to itself/);
    expect(() => run("formula.nope", props, undefined, {}, f)).toThrow(/not defined/);
    expect(() => run("formula.bad", props, undefined, {}, f)).toThrow(/ends too soon/);
  });

  it("computes per row, and an error in one formula does not stop the next", () => {
    const fx = makeFormulas({ x: "1 / n", y: "n * 2" });
    expect(() => formulaValue(row({ n: "0" }), "x", fx)).toThrow(/Division by zero/);
    expect(formulaValue(row({ n: "0" }), "y", fx)).toBe(0);
    expect(formulaValue(row({ n: "4" }), "x", fx)).toBe(0.25);
    expect(shortError(new ExprError("x".repeat(200))).length).toBeLessThan(90);
  });

  it("reads formula[\"name\"] and a formula in a filter, treating an error as false and Unavailable as unknown", () => {
    const fx = makeFormulas({ big: "price > 5" });
    expect(evalTruth(parseBasesExpr("formula.big"), row({ price: "9" }), fx)).toBe(true);
    expect(evalTruth(parseBasesExpr('formula["big"]'), row({ price: "1" }), fx)).toBe(false);
    expect(evalTruth(parseBasesExpr("1 / 0"), row(), fx)).toBe(false);
    expect(evalTruth(parseBasesExpr("file.tags.contains('a')"), row(), fx)).toBeNull();
  });
});

describe("functions", () => {
  it("if is lazy and takes two or three arguments", () => {
    expect(run("if(true, 1, 1 / 0)")).toBe(1);
    expect(run("if(false, 1 / 0, 2)")).toBe(2);
    expect(run("if(false, 1)")).toBeNull();
    expect(run("if(price > 5, 'high', 'low')", { price: "9" })).toBe("high");
    expect(() => run("if(true)")).toThrow(/2 or 3/);
  });

  it("number functions", () => {
    expect(run("(-3).abs()")).toBe(3);
    expect(run("(2.2).ceil()")).toBe(3);
    expect(run("(2.8).floor()")).toBe(2);
    expect(run("(2.5).round()")).toBe(3);
    expect(run("(3.14159).round(2)")).toBe(3.14);
    expect(run("(3).toFixed(2)")).toBe("3.00");
    expect(run("number('42')")).toBe(42);
    expect(run("number(true)")).toBe(1);
    expect(() => run("number('x')")).toThrow(/not a number/);
    expect(run("min(3, 1, 2)")).toBe(1);
    expect(run("max([3, 9], 4)")).toBe(9);
    expect(run("max()")).toBeNull();
  });

  it("string functions", () => {
    const s = (src: string) => run(src, { t: "Hello World" }, { t: "text" });
    expect(s("t.contains('World')")).toBe(true);
    expect(s("t.contains('world')")).toBe(false);
    expect(s("t.containsAll('Hello', 'World')")).toBe(true);
    expect(s("t.containsAny('x', 'World')")).toBe(true);
    expect(s("t.startsWith('Hell')")).toBe(true);
    expect(s("t.endsWith('d')")).toBe(true);
    expect(s("t.lower()")).toBe("hello world");
    expect(s("t.upper()")).toBe("HELLO WORLD");
    expect(s("'the quick fox'.title()")).toBe("The Quick Fox");
    expect(s("'  a '.trim()")).toBe("a");
    expect(s("t.replace('o', '0')")).toBe("Hell0 W0rld");
    expect(s("'ab'.repeat(3)")).toBe("ababab");
    expect(s("'abc'.reverse()")).toBe("cba");
    expect(s("t.slice(0, 5)")).toBe("Hello");
    expect(s("t.split(' ')")).toEqual(["Hello", "World"]);
    expect(s("t.length")).toBe(11);
    expect(s("''.isEmpty()")).toBe(true);
    expect(s("t.isEmpty()")).toBe(false);
    expect(() => s("'a'.repeat(100000)")).toThrow(/out of range/);
  });

  it("list functions, with value, index and acc in filter, map and reduce", () => {
    const l = (src: string) => run(src, { xs: ["3", "1", "2", "2"] }, { xs: "multitext" });
    expect(l("xs.length")).toBe(4);
    expect(l("xs.contains('1')")).toBe(true);
    expect(l("xs.containsAll('1', '3')")).toBe(true);
    expect(l("xs.containsAny('9', '2')")).toBe(true);
    expect(l("xs.sort()")).toEqual(["1", "2", "2", "3"]);
    expect(l("xs.unique()")).toEqual(["3", "1", "2"]);
    expect(l("xs.reverse()")).toEqual(["2", "2", "1", "3"]);
    expect(l("xs.join('-')")).toBe("3-1-2-2");
    expect(l("xs.slice(1, 3)")).toEqual(["1", "2"]);
    expect(l("[[1, 2], [3]].flat()")).toEqual([1, 2, 3]);
    expect(l("xs[0]")).toBe("3");
    expect(l("xs[9]")).toBeNull();
    expect(l("list('a')")).toEqual(["a"]);
    expect(l("list(xs).length")).toBe(4);
    expect(l("[1, 2, 3, 4].filter(value > 2)")).toEqual([3, 4]);
    expect(l("[1, 2, 3].map(value * 10)")).toEqual([10, 20, 30]);
    expect(l("[5, 6].map(index)")).toEqual([0, 1]);
    expect(l("[1, 2, 3].reduce(acc + value, 0)")).toBe(6);
    expect(l("[1, 2, 3].sum()")).toBe(6);
    expect(l("[1, 2, 3].mean()")).toBe(2);
    expect(l("[4, 2].min()")).toBe(2);
    expect(l("[].isEmpty()")).toBe(true);
    expect(l("note.xs.isEmpty()")).toBe(false);
  });

  it("any-value methods: isTruthy, isType, toString", () => {
    expect(run("(0).isTruthy()")).toBe(false);
    expect(run("'a'.isTruthy()")).toBe(true);
    expect(run("(1).isType('number')")).toBe(true);
    expect(run("'a'.isType('number')")).toBe(false);
    expect(run("[1].isType('list')")).toBe(true);
    expect(run("(12).toString()")).toBe("12");
    expect(run("today().isType('date')")).toBe(true);
  });

  it("link and unsupported functions", () => {
    expect(show(run("link('Notes/A.md')"))).toBe("A.md");
    expect(show(run("link('Notes/A.md', 'Alpha')"))).toBe("Alpha");
    for (const s of ["html('x')", "image('a.png')", "icon('x')", "escapeHTML('x')"]) expect(() => run(s), s).toThrow(/not supported/);
    expect(() => run("nope()")).toThrow(/Unknown function/);
    expect(() => run("(1).nope()")).toThrow(/no method/);
    expect(() => run("(1).round(1, 2)")).toThrow(/takes/);
  });
});

describe("dates and durations", () => {
  it("reads date(), today() and now(), and their parts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 14, 30, 5));
    expect(show(run("today()"))).toBe("2026-06-15");
    expect(show(run("now()"))).toBe("2026-06-15 14:30");
    expect(show(run("date('2026-02-03 04:05')"))).toBe("2026-02-03 04:05");
    expect(run("date('2026-02-03').year")).toBe(2026);
    expect(run("date('2026-02-03').month")).toBe(2);
    expect(run("date('2026-02-03').day")).toBe(3);
    expect(run("now().hour")).toBe(14);
    expect(run("now().minute")).toBe(30);
    expect(run("now().second")).toBe(5);
    expect(show(run("now().date()"))).toBe("2026-06-15");
    expect(run("now().time()")).toBe("14:30:05");
    expect(() => run("date('2026-02-30')")).toThrow(/not a date/);
    expect(() => run("date('soon')")).toThrow(/not a date/);
    expect(run("date(null)")).toBeNull();
  });

  it("formats with Moment tokens and says how long ago", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 12, 0, 0));
    expect(run("date('2026-02-03 04:05').format('YYYY/MM/DD HH:mm')")).toBe("2026/02/03 04:05");
    expect(run("date('2026-02-03').format('dddd D MMMM')")).toBe("Tuesday 3 February");
    expect(run("date('2026-06-12').relative()")).toBe("3 days ago");
    expect(run("date('2026-06-18').relative()")).toBe("in 2 days");
    expect(run("now().relative()")).toBe("just now");
  });

  it("adds and takes away durations by the calendar, in the units Bases uses", () => {
    const d = (src: string) => show(run(src));
    expect(d("date('2026-01-31') + '1M'")).toBe("2026-02-28");
    expect(d("date('2026-01-31') + '1 month'")).toBe("2026-02-28");
    expect(d("date('2026-01-01') + '2w'")).toBe("2026-01-15");
    expect(d("date('2026-01-01') + '1y'")).toBe("2027-01-01");
    expect(d("date('2026-01-01') - '1d'")).toBe("2025-12-31");
    expect(d("date('2026-01-01 10:00') + '90m'")).toBe("2026-01-01 11:30");
    expect(d("date('2026-01-01 10:00') + '2h'")).toBe("2026-01-01 12:00");
    expect(d("date('2026-01-01') + duration('1 year and 2 months')")).toBe("2027-03-01");
    expect(parseDuration("1M")?.months).toBe(1);
    expect(parseDuration("1m")?.ms).toBe(60_000);
    expect(parseDuration("soon")).toBeNull();
    expect(() => run("date('2026-01-01') + 'soon'")).not.toThrow();
    expect(() => run("date('2026-01-01') - 'soon'")).toThrow(/not a duration/);
  });

  it("subtracts dates into a duration with fields, and compares dates", () => {
    expect(run("(date('2026-01-10') - date('2026-01-01')).days")).toBe(9);
    expect(run("(date('2026-01-01 12:00') - date('2026-01-01')).hours")).toBe(12);
    expect(run("(date('2026-01-10') - date('2026-01-01')).days.round(0)")).toBe(9);
    expect(show(run("date('2026-01-10') - date('2026-01-01')"))).toBe("1 week, 2 days");
    expect(run("date('2026-01-10') > date('2026-01-01')")).toBe(true);
    expect(run("date('2026-01-10') == date('2026-01-10 00:00')")).toBe(true);
    expect(run("(date('2026-01-10') - date('2026-01-01')) > duration('1w')")).toBe(true);
    expect(show(run("duration('2d') * 2"))).toBe("4 days");
    expect(show(run("duration('2d') + duration('1d')"))).toBe("3 days");
  });

  it("compares a date with text that reads as a date, and a typed date property with today()", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 5, 15, 9, 0, 0));
    expect(run("due < today()", { due: "2026-06-01" }, { due: "date" })).toBe(true);
    expect(run("due < today()", { due: "2026-07-01" }, { due: "date" })).toBe(false);
    expect(run("due >= '2026-06-15'", { due: "2026-06-15" }, { due: "date" })).toBe(true);
    expect(run("due + '1d' == date('2026-06-02')", { due: "2026-06-01" }, { due: "date" })).toBe(true);
    // Untyped text that is a date still works with the date functions.
    expect(run("date(due) < today()", { due: "2026-06-01" })).toBe(true);
    expect(run("(today() - date(start)).days", { start: "2026-06-10" })).toBe(5);
  });

  it("gives an error for a date out of range and for arithmetic on the wrong types", () => {
    expect(() => run("date('9999-12-31') + '300000y'")).toThrow(/out of range/);
    expect(() => run("[1] + 1")).toThrow(/Cannot use \+/);
    expect(() => run("'a' - 1")).toThrow(/Cannot use -/);
    expect(() => run("1 % 0")).toThrow(/Division by zero/);
  });
});

describe("comparing values", () => {
  it("compares numbers by value, text without regard to case, and values of different kinds as unequal", () => {
    expect(run("10 > 9")).toBe(true);
    expect(run("'a' == 'A'")).toBe(true);
    expect(run("'b' > 'A'")).toBe(true);
    expect(run("1 == '1'")).toBe(false);
    expect(run("1 != '1'")).toBe(true);
    expect(run("1 < 'a'")).toBe(false);
    expect(run("null == null")).toBe(true);
    expect(run("null != 1")).toBe(true);
    expect(run("null < 1")).toBe(false);
    expect(run("[1, 2] == [1, 2]")).toBe(true);
    expect(run("[1, 2] == [2, 1]")).toBe(false);
    expect(run("true > false")).toBe(true);
  });

  it("compares by the property type: text 001 is not 1, a number 10 is more than 9, a checkbox is a boolean", () => {
    expect(run("code == '001'", { code: "001" }, { code: "text" })).toBe(true);
    expect(run("code == 1", { code: "001" }, { code: "text" })).toBe(false);
    expect(run("code == 1", { code: "001" }, { code: "number" })).toBe(true);
    expect(run("n > 9", { n: "10" }, { n: "number" })).toBe(true);
    expect(run("n > '9'", { n: "10" }, { n: "text" })).toBe(false);
    expect(run("done == true", { done: "True" }, { done: "checkbox" })).toBe(true);
    expect(run("tags2.contains('a')", { tags2: ["a", "b"] }, { tags2: "multitext" })).toBe(true);
  });
});

describe("show", () => {
  it("writes each kind of value as a cell shows it", () => {
    expect(show(null)).toBe("");
    expect(show(1.5)).toBe("1.5");
    expect(show(1 / 3)).toBe("0.333333");
    expect(show(true)).toBe("true");
    expect(show(["a", 1, null])).toBe("a, 1, ");
    expect(show(run("date('2026-01-02 03:04')"))).toBe("2026-01-02 03:04");
    expect(shortError(new ExprError("bad"))).toBe("Error: bad");
  });
});

describe("review fixes of e5a5949", () => {
  it("stops nested list callbacks with an error in the cell instead of running without bound (R1)", () => {
    const l = `[${Array.from({ length: 40 }, (_, i) => i).join(",")}]`;
    const f = { l, deep: "formula.l.map(formula.l.map(formula.l.map(formula.l.map(value))))" };
    const t0 = Date.now();
    expect(() => run("formula.deep", {}, undefined, {}, f)).toThrow(/too large/);
    expect(Date.now() - t0).toBeLessThan(2000);
    // A modest nesting still runs, and so does a growing text up to its cap.
    expect(run("formula.l.map(formula.l.length).length", {}, undefined, {}, f)).toBe(40);
    expect(() => run("[1].reduce(acc + acc, 'x'.repeat(5000))")).not.toThrow();
    expect(() => run(`[${"1,".repeat(30)}1].reduce(acc + acc, 'x'.repeat(5000))`)).toThrow(ExprError);
  });

  it("orders mixed kinds by kind first, so a sort gives one answer whatever the input order (R5)", () => {
    const vals: Val[] = [10, "9", 2, "b", "A", true, null, [1], 3.5];
    const sorted = (xs: Val[]) => [...xs].sort(compareVal);
    const want = sorted(vals);
    expect(want).toEqual([null, true, 2, 3.5, 10, "9", "A", "b", [1]]);
    for (const seed of [1, 2, 3, 4, 5]) {
      const shuffled = [...vals].sort((a, b) => ((String(a).length * seed) % 7) - ((String(b).length * seed) % 7) || seed % 2 - 0.5);
      expect(sorted(shuffled)).toEqual(want);
    }
    expect(compareVal(Number.NaN, 1)).toBeGreaterThan(0);
  });

  it("refuses a repeat count that is not a finite whole number as a cell error, not a thrown RangeError (R7)", () => {
    expect(() => run("'a'.repeat(number('1e999'))")).toThrow(ExprError);
    expect(() => run("''.repeat(number('1e999'))")).toThrow(/out of range/);
    expect(() => run("'a'.repeat(1.5)")).toThrow(/out of range/);
    expect(() => run("'a'.repeat(-1)")).toThrow(/out of range/);
    expect(run("'ab'.repeat(2)")).toBe("abab");
  });

  it("finds an unavailable value through bracket access and through formulas (R6)", () => {
    const defs = makeFormulas({ t: "file.tags", u: "formula.t.length", v: "1" }).defs;
    expect(staticProblems(parseBasesExpr('file["tags"].contains("x")'))).toEqual(["file.tags is not read from the index"]);
    expect(staticProblems(parseBasesExpr("formula.u > 1"), [], defs)).toEqual(["file.tags is not read from the index"]);
    expect(staticProblems(parseBasesExpr('formula["u"] > 1'), [], defs)).toEqual(["file.tags is not read from the index"]);
    expect(staticProblems(parseBasesExpr("formula.v > 1"), [], defs)).toEqual([]);
  });
});
