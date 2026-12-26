import assert from "node:assert/strict";
import type { Expression, File } from "@babel/parser";

export type Statement = File["program"]["body"][number];
type Syntax =
  | Statement
  | Expression
  | Extract<Statement, { type: "VariableDeclaration" }>["declarations"][number]
  | File["program"]["directives"][number]["value"]
  | Extract<Expression, { type: "TemplateLiteral" }>["quasis"][number]
  | Extract<Extract<Expression, { type: "TSAsExpression" }>["typeAnnotation"], { type: "TSTypeReference" }>["typeName"]
  | Extract<Expression, { type: "TSAsExpression" }>["typeAnnotation"];

export function* nodesOf<Kind extends Syntax["type"]>(
  root: unknown,
  ...kinds: Kind[]
): Generator<Extract<Syntax, { type: Kind }>> {
  function* visit(value: unknown): Generator<Extract<Syntax, { type: Kind }>> {
    if (Array.isArray(value)) {
      for (const item of value) yield* visit(item);
    } else if (value && typeof value === "object" && "type" in value) {
      if (kinds.some((kind) => kind === value.type)) yield value as Extract<Syntax, { type: Kind }>;
      for (const child of Object.values(value)) if (child && typeof child === "object") yield* visit(child);
    }
  }
  yield* visit(root);
}

export function* moduleLiterals(program: File["program"], includeRequire = false) {
  for (const node of nodesOf(
    program,
    "ImportDeclaration",
    "ExportNamedDeclaration",
    "ExportAllDeclaration",
    "ImportExpression",
    "CallExpression",
  )) {
    const literal =
      node.type !== "CallExpression"
        ? node.source
        : includeRequire && node.callee.type === "Identifier" && node.callee.name === "require"
          ? node.arguments[0]
          : null;
    if (literal?.type === "StringLiteral") {
      const { start, end, value } = literal;
      assert.ok(start != null && end != null, "parsed module specifier lacks offsets");
      yield { start, end, value };
    }
  }
}

export const nameOf = (node: { type: "Identifier"; name: string } | { type: "StringLiteral"; value: string }) =>
  node.type === "Identifier" ? node.name : node.value;
type Declaration = NonNullable<Extract<Statement, { type: "ExportNamedDeclaration" }>["declaration"]>;
type Pattern = Extract<Declaration, { type: "VariableDeclaration" }>["declarations"][number]["id"];
type Binding = Expression | NonNullable<Extract<Pattern, { type: "ArrayPattern" }>["elements"][number]>;
function bindings(pattern: Binding): string[] {
  switch (pattern.type) {
    case "Identifier":
      return [pattern.name];
    case "RestElement":
      return bindings(pattern.argument);
    case "AssignmentPattern":
      return bindings(pattern.left);
    case "ArrayPattern":
      return pattern.elements.flatMap((item) => (item ? bindings(item) : []));
    case "ObjectPattern":
      return pattern.properties.flatMap((item) => bindings(item.type === "RestElement" ? item.argument : item.value));
    default:
      return [];
  }
}
function declaredNames(declaration: Declaration) {
  if (declaration.type === "VariableDeclaration") return declaration.declarations.flatMap((item) => bindings(item.id));
  if ("id" in declaration && declaration.id?.type === "Identifier") return [declaration.id.name];
  return [];
}

export function exportedNames(stmt: Statement): string[] {
  if (stmt.type === "ExportDefaultDeclaration") return ["default"];
  if (stmt.type !== "ExportNamedDeclaration") return [];
  return [
    ...(stmt.declaration ? declaredNames(stmt.declaration) : []),
    ...stmt.specifiers.map((item) => nameOf(item.exported)),
  ];
}
