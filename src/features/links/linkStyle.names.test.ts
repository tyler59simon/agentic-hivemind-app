// NS-9A: a name that ends or splits a wiki link is written as the Markdown link, which escapes it.
import { describe, expect, it } from "vitest";
import { linkTo, type LinkStyle } from "./linkStyle";

const files = ["Inbox.md", "Plans/Q1.md", "assets/shot.png"];
const wiki = (format: LinkStyle["format"]): LinkStyle => ({ markdown: false, format });

describe("names a wiki link cannot hold", () => {
  const odd = ["assets/plot [1].png", "assets/a|b.png", "assets/c#d.png", "assets/e^f.png", "assets/g]h.png"];
  it.each(odd)("%s", (path) => {
    const link = linkTo(wiki("shortest"), path, "Inbox.md", [...files, path]);
    expect(link).toMatch(/^!\[[^\]]*\]\([^)]*\)$/);
    expect(link.slice(link.indexOf("](") + 2)).not.toMatch(/[|#^]/);
    expect(link).toContain(`(${encodeURIComponent(path.split("/").pop()!)})`);
  });

  it("writes the exact link for a picture, and keeps the path form that was asked for", () => {
    expect(linkTo(wiki("shortest"), "assets/plot [1].png", "Inbox.md", files)).toBe("![plot 1.png](plot%20%5B1%5D.png)");
    expect(linkTo(wiki("absolute"), "assets/plot [1].png", "Inbox.md", files)).toBe("![plot 1.png](assets/plot%20%5B1%5D.png)");
    expect(linkTo(wiki("shortest"), "Plans/Q1 #2.md", "Inbox.md", files)).toBe("[Q1 #2](Q1%20%232.md)");
    // The wiki link stays for a name without them.
    expect(linkTo(wiki("shortest"), "assets/plot 1.png", "Inbox.md", files)).toBe("![[plot 1.png]]");
  });
});
