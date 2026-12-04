function parseJsonOutput(value, label = '命令') {
  const text = String(value || '').trim();
  if (!text) throw new Error(`${label}没有返回 JSON 结果`);
  const candidates = [text, ...text.split(/\r?\n/).map(line => line.trim()).filter(Boolean).reverse()];
  let index = text.lastIndexOf('{');
  while (index >= 0) {
    candidates.push(text.slice(index).trim());
    if (index === 0) break;
    index = text.lastIndexOf('{', index - 1);
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  throw new Error(`${label}返回了无效 JSON：${text.slice(0, 160)}`);
}

module.exports = { parseJsonOutput };
