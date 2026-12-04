import { parseTree, type Node, type ParseError } from "jsonc-parser";

function getObjectValue(node: Node) {
  // jsonc-parser's parse() can treat __proto__ as a prototype instead of a property.
  return Object.fromEntries(
    (node.children ?? []).map((property) => {
      const [key, value] = property.children ?? [];
      return [key.value, getValue(value)];
    })
  );
}

function getValue(node: Node): unknown {
  if (node.type === "object") return getObjectValue(node);
  if (node.type === "array") return (node.children ?? []).map(getValue);
  return node.value;
}

export function parseJsonWithComments(input: string) {
  try {
    const errors: ParseError[] = [];
    const tree = parseTree(input, errors, { allowTrailingComma: true });
    if (errors.length > 0 || tree?.type !== "object") return null;
    return getObjectValue(tree);
  } catch {
    return null;
  }
}
