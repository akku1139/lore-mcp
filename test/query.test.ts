import { describe, expect, it } from "vitest";
import { buildSearchQuery } from "../src/lore/query";

describe("structured search filters", () => {
  it("maps each filter to its public-inbox prefix", () => {
    expect(buildSearchQuery({ from: "takano32@gmail.com" })).toBe('f:"takano32@gmail.com"');
    expect(buildSearchQuery({ to: "a@b.org" })).toBe('t:"a@b.org"');
    expect(buildSearchQuery({ cc: "akkun11.open@gmail.com" })).toBe('c:"akkun11.open@gmail.com"');
    expect(buildSearchQuery({ subject: "dma-buf" })).toBe('s:"dma-buf"');
  });

  it("maps after / before to an inclusive d: range and fills the open side", () => {
    expect(buildSearchQuery({ after: "2026-12-01", before: "2026-12-09" })).toBe("d:2026-12-01..2026-12-09");
    expect(buildSearchQuery({ after: "2026-12-01" })).toBe("d:2026-12-01..2099-12-31");
    expect(buildSearchQuery({ before: "2026-12-09" })).toBe("d:1970-01-01..2026-12-09");
  });

  it("combines the free-form query with filters", () => {
    expect(buildSearchQuery({ query: "MT6589", from: "a@b.org" })).toBe('MT6589 f:"a@b.org"');
  });

  it("rejects malformed input", () => {
    expect(() => buildSearchQuery({ from: "not-an-address" })).toThrow(/email address/);
    expect(() => buildSearchQuery({ after: "2026-02-30" })).toThrow(/valid calendar date/);
    expect(() => buildSearchQuery({ after: "12/01/2026" })).toThrow(/YYYY-MM-DD/);
    expect(() => buildSearchQuery({ after: "2026-12-09", before: "2026-12-01" })).toThrow(/later/);
    expect(() => buildSearchQuery({})).toThrow(/at least one/);
  });

  it("strips double quotes from quoted values so they cannot break the query", () => {
    expect(buildSearchQuery({ subject: 'a"b' })).toBe('s:"ab"');
  });
});
