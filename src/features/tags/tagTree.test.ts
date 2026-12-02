import { describe, expect, it } from "vitest";
import { buildTagTree } from "./tagTree";

describe("buildTagTree", () => {
  it("nests tags by slash and counts each page once under every tag above its own", () => {
    const tree = buildTagTree([{ tags: ["a", "a/b"] }, { tags: ["a/b/c"] }, { tags: ["a/b", "a/b"] }, { tags: ["z"] }]);
    expect(tree.map((n) => [n.tag, n.count, n.own])).toEqual([["a", 3, 1], ["z", 1, 1]]);
    const b = tree[0].children[0];
    expect([b.tag, b.name, b.count, b.own]).toEqual(["a/b", "b", 3, 2]);
    expect(b.children.map((n) => [n.tag, n.count, n.own])).toEqual([["a/b/c", 1, 1]]);
  });

  it("makes a parent that no page uses by itself, and orders by count then name", () => {
    const tree = buildTagTree([{ tags: ["x/one"] }, { tags: ["x/two"] }, { tags: ["x/two"] }, { tags: ["b"] }, { tags: ["a"] }, { tags: [] }]);
    expect(tree.map((n) => [n.tag, n.count, n.own])).toEqual([["x", 3, 0], ["a", 1, 1], ["b", 1, 1]]);
    expect(tree[0].children.map((n) => n.tag)).toEqual(["x/two", "x/one"]);
  });

  it("keeps the exact indexed key of a tag with an empty part instead of normalizing it", () => {
    const tree = buildTagTree([{ tags: ["a//b"] }, { tags: ["/x"] }, { tags: ["a/c"] }]);
    const keys = (nodes: typeof tree): string[] => nodes.flatMap((n) => [n.tag, ...keys(n.children)]);
    expect(keys(tree).sort()).toEqual(["/x", "a", "a//b", "a/c"]);
    expect(tree.find((n) => n.tag === "a//b")?.own).toBe(1);
  });
});
