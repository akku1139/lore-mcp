import { describe, expect, it } from "./harness.ts";
import { AtomReducer, parseAtomFeed, reduceAtomXml } from "../src/lore/atom.ts";
import { fixture } from "./fixtures.ts";

const td = new TextDecoder();

describe("Atom reducer", () => {
  it("parses a real lore Atom page (MT6589 page 2)", () => {
    const xml = td.decode(fixture("search-mt6589-page2.atom"));
    const feed = parseAtomFeed(reduceAtomXml(xml, 3));
    expect(feed.items.length).toBe(3);
    for (const item of feed.items) {
      expect(item.link).toMatch(/^https:\/\/lore\.kernel\.org\//);
      expect(item.subject.length).toBeGreaterThan(0);
    }
  });

  it("keeps only the requested number of entries, even when a later entry is huge", () => {
    const big = "x".repeat(5_000_000);
    const entry = (i: number, content: string) => `<entry><title>t${i}</title><link href="https://lore.kernel.org/all/m${i}@x/"/><id>urn:${i}</id><updated>2026-12-10T00:00:00Z</updated><author><name>n</name><email>e${i}@x.org</email></author><content type="html">${content}</content></entry>`;
    const xml = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>s</title>${entry(1, "small")}${entry(2, big)}${entry(3, "after")}</feed>`;
    const reduced = reduceAtomXml(xml, 2);
    expect(reduced.length).toBeLessThan(20_000);
    const feed = parseAtomFeed(reduced);
    expect(feed.items.map((i) => i.subject)).toEqual(["t1", "t2"]);
    expect(feed.items[1]!.snippet.length).toBeLessThanOrEqual(2_000);
    expect(feed.items[1]!.snippet.startsWith("xxxx")).toBe(true);
  });

  it("gives the same result regardless of how the stream is chunked", () => {
    const xml = td.decode(fixture("search-takano32-from.atom"));
    const whole = reduceAtomXml(xml, 5);
    for (const size of [1, 7, 61, 4096]) {
      const reducer = new AtomReducer(5);
      for (let i = 0; i < xml.length; i += size) {
        if (reducer.push(xml.slice(i, i + size))) break;
      }
      expect(parseAtomFeed(reducer.finish()).items.map((i) => i.id))
        .toEqual(parseAtomFeed(whole).items.map((i) => i.id));
    }
  });

  it("does not split an HTML entity inside a truncated snippet", () => {
    const content = "a&amp;".repeat(5000);
    const xml = `<feed><entry><title>t</title><link href="https://lore.kernel.org/all/a@x/"/><id>i</id><content type="html">${content}</content></entry></feed>`;
    const feed = parseAtomFeed(reduceAtomXml(xml, 1, 40));
    expect(feed.items[0]!.snippet).toMatch(/^(a&)+a?$/); // no half-cut entity left behind
  });
});

describe("Atom content types", () => {
  it("does not decode entities of xhtml content a second time", () => {
    // The body literally contains "&lt;b&gt;". lore escapes it for XML, so the entry carries
    // "&amp;lt;b&amp;gt;"; xmlString() decodes that once and the snippet must keep "&lt;b&gt;",
    // exactly as lore_get_message reports the same body.
    const xml = `<feed><entry><title>t</title><link href="https://lore.kernel.org/all/a@x/"/><id>i</id>` +
      `<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><pre>a &amp;lt;b&amp;gt; x</pre></div></content>` +
      `</entry></feed>`;
    expect(parseAtomFeed(reduceAtomXml(xml, 5)).items[0]!.snippet).toBe("a &lt;b&gt; x");
  });
});

describe("XHTML content (as lore sends it)", () => {
  it("keeps every entry when a huge XHTML body is cut mid-element", () => {
    const hugePre = "<pre style=\"white-space:pre-wrap\">" + "line of log output\n".repeat(400_000) + "</pre>";
    const xhtml = (inner: string) => `<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">${inner}</div></content>`;
    const entry = (i: number, inner: string) =>
      `<entry><title>t${i}</title><link href="https://lore.kernel.org/all/m${i}@x/"/><id>urn:${i}</id><updated>2026-12-10T00:00:00Z</updated>${xhtml(inner)}</entry>`;
    const xml = `<feed xmlns="http://www.w3.org/2005/Atom"><title>s</title>${entry(1, hugePre)}${entry(2, "<pre>Hi Joe,\n\nthanks</pre>")}${entry(3, "x")}</feed>`;
    const reduced = reduceAtomXml(xml, 2);
    expect(reduced.length).toBeLessThan(20_000);
    const feed = parseAtomFeed(reduced);
    expect(feed.items.map((i) => i.subject)).toEqual(["t1", "t2"]);
    expect(feed.items[0]!.snippet.startsWith("line of log output")).toBe(true);
    expect(feed.items[1]!.snippet).toContain("Hi Joe");
  });

  it("returns a non-empty snippet for every entry of a real XHTML page", () => {
    const xml = td.decode(fixture("search-takano32-from.atom"));
    const feed = parseAtomFeed(reduceAtomXml(xml, 5));
    expect(feed.items.length).toBe(5);
    expect(feed.items.every((i) => i.snippet.length > 0)).toBe(true);
    expect(feed.items[0]!.snippet).toContain("Hi Joe");
  });
});
