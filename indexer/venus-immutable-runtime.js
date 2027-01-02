function collectImmutableDeclarations(ast, output = new Map()) {
  if (!ast || typeof ast !== "object") return output;
  if (ast.nodeType === "VariableDeclaration" && ast.mutability === "immutable") {
    output.set(String(ast.id), { name: ast.name, type: ast.typeDescriptions?.typeString ?? "" });
  }
  for (const value of Object.values(ast)) {
    if (Array.isArray(value)) {
      for (const child of value) collectImmutableDeclarations(child, output);
    } else if (value && typeof value === "object") {
      collectImmutableDeclarations(value, output);
    }
  }
  return output;
}

export function linkImmutableRuntime({ bytecode, immutableReferences, sourceAsts, values }) {
  if (typeof bytecode !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(bytecode)) {
    throw new Error("A non-empty compiler runtime bytecode string is required");
  }
  if (!immutableReferences || typeof immutableReferences !== "object" || !Object.keys(immutableReferences).length) {
    throw new Error("Compiler immutableReferences are required");
  }
  if (!Array.isArray(sourceAsts) || !sourceAsts.length) throw new Error("Compiler source ASTs are required");
  if (!values || typeof values !== "object") throw new Error("Deployed immutable values are required");

  const declarations = new Map();
  for (const ast of sourceAsts) collectImmutableDeclarations(ast, declarations);
  const edits = [];
  const unresolved = [];

  for (const [id, references] of Object.entries(immutableReferences)) {
    const declaration = declarations.get(String(id));
    if (!declaration) throw new Error("No immutable declaration found for compiler AST id " + id);
    const value = values[declaration.name];
    if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
      unresolved.push(declaration.name);
      continue;
    }
    for (const reference of references) {
      if (!Number.isInteger(reference.start) || !Number.isInteger(reference.length) || reference.length !== 32) {
        throw new Error("Unsupported immutable reference span for " + declaration.name);
      }
      edits.push({
        start: reference.start,
        length: reference.length,
        value: value.slice(2).toLowerCase().padStart(reference.length * 2, "0"),
        name: declaration.name
      });
    }
  }

  if (unresolved.length) throw new Error("Missing deployed immutable values: " + [...new Set(unresolved)].join(", "));
  edits.sort((a, b) => b.start - a.start);
  const original = bytecode.slice(2);
  let linked = original;
  let previousStart = Number.POSITIVE_INFINITY;
  for (const edit of edits) {
    if (edit.start + edit.length > original.length / 2) throw new Error("Immutable reference exceeds runtime bytecode");
    if (edit.start + edit.length > previousStart) throw new Error("Overlapping immutable reference spans");
    const start = edit.start * 2;
    const end = start + edit.length * 2;
    linked = linked.slice(0, start) + edit.value + linked.slice(end);
    previousStart = edit.start;
  }
  return "0x" + linked;
}
