import { describe, expect, it } from "vitest";
import { parseJsonWithComments } from "../src/shared/json.js";

describe("parseJsonWithComments", () => {
  it("parses comments and trailing commas without changing strings", () => {
    expect(
      parseJsonWithComments(`{
        // comment
        "url": "https://example.test/a/*not a comment*/",
        "quote": "escaped \\" // still a string",
        "items": [1, 2,], /* comment */
      }`)
    ).toEqual({
      url: "https://example.test/a/*not a comment*/",
      quote: 'escaped " // still a string',
      items: [1, 2],
    });
  });

  it.each([
    "",
    "null",
    "[]",
    "1",
    '"text"',
    '{"ok": true}/* unterminated',
    '{"count": 1/* comment */2}',
    '{"ok": true, "broken": }',
    '{"ok": true} extra',
    String.fromCharCode(0xfeff) + '{"ok":true}',
  ])("rejects invalid or non-object input: %s", (input) => {
    expect(parseJsonWithComments(input)).toBeNull();
  });

  it("preserves prototype keys and ordinary object prototypes at every level", () => {
    const input =
      '{"__proto__":{"polluted":true},"nested":[{"__proto__":{"value":1}}],"duplicate":1,"duplicate":2,"negativeZero":-0,"large":1e999}';
    const parsed = parseJsonWithComments(input);
    expect(parsed).toStrictEqual(JSON.parse(input));
    expect(Object.hasOwn(parsed ?? {}, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });
});
