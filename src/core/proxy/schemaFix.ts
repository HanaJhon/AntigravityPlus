const INT_KEYS = new Set([
  'maxItems',
  'minItems',
  'maxLength',
  'minLength',
  'maxProperties',
  'minProperties',
  'minContains',
  'maxContains',
]);

const ENUM_TYPES = new Set([
  'STRING',
  'NUMBER',
  'INTEGER',
  'BOOLEAN',
  'ARRAY',
  'OBJECT',
  'NULL',
]);

/**
 * 递归就地修正 JSON Schema 中的数字字符串字段与大写枚举类型，返回是否发生改动。
 * 例如：{ type: "ARRAY", maxItems: "10" } -> { type: "array", maxItems: 10 }
 */
export function fixSchema(node: unknown): boolean {
  let changed = false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (fixSchema(item)) changed = true;
    }
    return changed;
  }
  if (!node || typeof node !== 'object') {
    return false;
  }

  const record = node as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const val = record[key];
    if (INT_KEYS.has(key) && typeof val === 'string' && /^-?\d+$/.test(val.trim())) {
      const parsed = Number.parseInt(val.trim(), 10);
      if (Number.isSafeInteger(parsed)) {
        record[key] = parsed;
        changed = true;
        continue;
      }
    }
    if (key === 'type' && typeof val === 'string' && ENUM_TYPES.has(val)) {
      record[key] = val.toLowerCase();
      changed = true;
      continue;
    }
    if (val && typeof val === 'object') {
      if (fixSchema(val)) changed = true;
    }
  }
  return changed;
}

/** 递归修正 Gemini genai 请求体中所有工具声明的 JSON Schema，返回是否发生改动 */
export function normalizeGeminiTools(data: unknown): boolean {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return false;
  }
  const obj = data as Record<string, unknown>;
  const tools = obj.tools;
  if (!Array.isArray(tools)) return false;

  let changed = false;
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue;
    const decls = (tool as Record<string, unknown>).functionDeclarations;
    if (!Array.isArray(decls)) continue;
    for (const decl of decls) {
      if (!decl || typeof decl !== 'object') continue;
      const d = decl as Record<string, unknown>;
      if (d.parameters && fixSchema(d.parameters)) changed = true;
      if (d.parametersJsonSchema && fixSchema(d.parametersJsonSchema)) changed = true;
    }
  }
  return changed;
}
