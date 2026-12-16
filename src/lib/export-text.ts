export function svgText(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function csvCell(value: string | number) {
  const text = String(value);
  const literal = typeof value === 'string' && /^\s*[=+@-]/.test(text) ? "'" + text : text;
  return /[",\r\n]/.test(literal) ? `"${literal.replace(/"/g, '""')}"` : literal;
}
