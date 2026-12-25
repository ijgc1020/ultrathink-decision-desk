// Compare decimals without rounding the input to a JS number. Equivalent
// spellings (1.50, 15e-1) are fine, a discarded significant digit is not.
function decimal(token) {
  const [base, exponent = '0'] = token.split(/[eE]/);
  const point = base.indexOf('.');
  const fraction = point < 0 ? 0 : base.length - point - 1;
  const digits = base.replace(/^-/, '').replace('.', '').replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end-1] === '0') end--;
  return (base.startsWith('-') ? '-' : '') + digits.slice(0,end) + 'e' +
    (Number(exponent) - fraction + digits.length - end);
}

function ambiguous() {
  throw Object.assign(new Error('Ambiguous JSON field or number. Use the original gateway response.'), {code:'RESULT_INVALID'});
}

export function hasRepeatedJsonKeys(text) {
  const objects = [];
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 123) objects.push(new Set()); // '{'
    else if (code === 125) objects.pop(); // '}'
    else if (code === 34) { // '"'
      const start = i;
      let hasEscape = false;
      while (i + 1 < len) {
        const ch = text.charCodeAt(++i);
        if (ch === 34) break;
        if (ch === 92) { hasEscape = true; i++; }
      }
      let next = i + 1;
      while (next < len) {
        const w = text.charCodeAt(next);
        if (w !== 32 && w !== 9 && w !== 10 && w !== 13) break;
        next++;
      }
      if (text.charCodeAt(next) !== 58) { i = next - 1; continue; } // ':'
      let key;
      try {
        key = hasEscape ? JSON.parse(text.slice(start, i + 1)) : text.slice(start + 1, i);
      } catch {
        return true;
      }
      const keys = objects[objects.length - 1];
      if (!keys || keys.has(key)) return true;
      keys.add(key);
      i = next;
    }
  }
  return false;
}

// JSON.parse keeps only the last value for a repeated key. A checksum over that
// object cannot detect what another importer might read from the same file.
export function parseResultJson(text) {
  const value = JSON.parse(text);
  const objects = [];
  const len = text.length;
  // Syntax is already checked. Skip string contents, collecting keys only,
  // and decode escapes only when a backslash is present so "owner" and "\u006fwner" collide.
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code === 123) objects.push(new Set()); // '{'
    else if (code === 125) objects.pop(); // '}'
    else if (code === 34) { // '"'
      const start = i;
      let hasEscape = false;
      while (true) {
        const ch = text.charCodeAt(++i);
        if (ch === 34) break;
        if (ch === 92) { hasEscape = true; i++; }
      }
      let next = i + 1;
      while (next < len) {
        const w = text.charCodeAt(next);
        if (w !== 32 && w !== 9 && w !== 10 && w !== 13) break;
        next++;
      }
      if (text.charCodeAt(next) !== 58) { i = next - 1; continue; } // ':'
      const key = hasEscape ? JSON.parse(text.slice(start, i + 1)) : text.slice(start + 1, i);
      const keys = objects[objects.length - 1];
      if (keys.has(key)) ambiguous();
      keys.add(key);
      i = next;
    } else if (code === 45 || (code >= 48 && code <= 57)) { // '-' or '0'-'9'
      const start = i;
      while (i + 1 < len) {
        const nc = text.charCodeAt(i + 1);
        if ((nc >= 48 && nc <= 57) || nc === 46 || nc === 101 || nc === 69 || nc === 43 || nc === 45) i++;
        else break;
      }
      const token = text.slice(start, i + 1);
      const n = Number(token);
      if (!Number.isFinite(n) || (String(n) !== token && decimal(token) !== decimal(String(n)))) ambiguous();
    }
  }
  return value;
}
