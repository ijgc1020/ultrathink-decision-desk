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

// JSON.parse keeps only the last value for a repeated key. A checksum over that
// object cannot detect what another importer might read from the same file.
export function parseResultJson(text) {
  const value = JSON.parse(text);
  const objects = [];
  // Syntax is already checked. Skip string contents, collecting keys only,
  // and decode escapes so "owner" and "\u006fwner" count as the same key.
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') objects.push(new Set());
    else if (c === '}') objects.pop();
    else if (c === '"') {
      const start = i;
      while (text[++i] !== '"') if (text[i] === '\\') i++;
      let next = i + 1;
      while (/\s/.test(text[next])) next++;
      if (text[next] !== ':') continue;
      const key = JSON.parse(text.slice(start, i + 1));
      const keys = objects.at(-1);
      if (keys.has(key)) ambiguous();
      keys.add(key);
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      const start = i;
      while (i + 1 < text.length && /[0-9.eE+-]/.test(text[i+1])) i++;
      const token = text.slice(start, i+1);
      const n = Number(token);
      if (!Number.isFinite(n) || (String(n) !== token && decimal(token) !== decimal(String(n)))) ambiguous();
    }
  }
  return value;
}
