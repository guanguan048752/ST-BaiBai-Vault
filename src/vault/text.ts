/** 中文二元切分 + 英文/数字词。不引入分词 WASM，短文本记忆足够且零依赖。 */
export function tokenize(text: string): string[] {
  const s = String(text ?? '').toLowerCase();
  const out: string[] = [];
  const chunks = s.match(/[\u4e00-\u9fff]+|[a-z0-9_]+/gu) ?? [];
  for (const c of chunks) {
    if (/^[a-z0-9_]+$/.test(c)) { if (c.length > 1) out.push(c); continue; }
    for (let i = 0; i < c.length; i++) {
      out.push(c[i]);
      if (i + 1 < c.length) out.push(c.slice(i, i + 2));
    }
  }
  return out;
}
