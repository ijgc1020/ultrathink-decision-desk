// Input must already have passed the result checksum check. This code is shared
// with the browser preview. Keep it self-contained and free of network I/O.
export function prepareSecTable(record) {
  function invalid() {
    throw Object.assign(new Error('Cannot export this SEC result. Check the original rows and filing links.'), {code:'SEC_TABLE_INVALID'});
  }
  const text = (v, max = 4096) => {
    if (typeof v !== 'string' || !v.trim() || v.length > max) invalid();
    return v;
  };
  const date = v => {
    if (!/^\d{4}-\d\d-\d\d$/.test(text(v,10)) || !Number.isFinite(Date.parse(v)) ||
        new Date(v).toISOString().slice(0,10) !== v) invalid();
    return v;
  };
  const number = v => {
    if (!Number.isFinite(v) || v < 0 || v > Number.MAX_SAFE_INTEGER) invalid();
    return v;
  };
  const integer = v => Number.isInteger(number(v)) ? v : invalid();
  const cell = value => {
    if (value == null) return '';
    if (typeof value === 'number') return String(value);
    // Keep each transaction on one physical line. Spreadsheet applications
    // can interpret even quoted fields as formulas, including Unicode variants.
    let s = value.replace(/[\p{Cc}\u2028\u2029]/gu,' ');
    if (/^[\s\p{Cf}]*[=+@-]/u.test(s.normalize('NFKC'))) s = "'" + s;
    return '"' + s.replaceAll('"','""') + '"';
  };
  const {engine, company, cluster_summary: summary, insider_trades: trades} = record || {};
  if (!['demo-equity-dd','x402-equity-dd','x402-insider-trades'].includes(engine) ||
      !/^\d{10}$/.test(text(company?.cik,10)) || !Number(company.cik) ||
      !Array.isArray(trades) || trades.length > 25000 || !summary ||
      !/^[a-f0-9]{64}$/.test(text(record.receipt_sha256,64))) invalid();
  text(company.name);
  text(company.ticker,64);
  text(record.timestamp_utc,32);
  const parsed = integer(summary.filings_parsed);
  const missing = integer(summary.filings_unavailable);
  const cap = engine === 'x402-insider-trades' ? 10 : 8;
  const limit = !Object.hasOwn(summary, 'filing_limit') ? cap : integer(summary.filing_limit);
  if (!limit || limit > cap || parsed + missing > limit ||
      (Object.hasOwn(summary,'filings_with_amendments') && integer(summary.filings_with_amendments) > parsed) || (Object.hasOwn(summary,'transactions_returned') &&
      summary.transactions_returned !== trades.length) ||
      (Object.hasOwn(summary,'transactions_parsed') && integer(summary.transactions_parsed) < trades.length)) invalid();
  const partial = record.partial === true || missing > 0;
  const links = new Map();
  const header = 'row,issuer_ticker,issuer_cik,issuer_name,reported_ticker,filing_date,form_type,filing_row,transaction_date,owner,title,table,security_title,transaction_code,transaction_type,acquired_disposed,transaction_shares,transaction_price_per_share,transaction_value_usd,shares_owned_after,accession,filing_url,coverage,filings_unavailable,engine,timestamp_utc,receipt_sha256';
  const lines = [header];
  let size = 0;
  for (const t of trades) {
    const match = /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/([1-9]\d{0,9})\/(\d{18})\/(\d{10}-\d{2}-\d{6})-index\.html?$/.exec(text(t?.filing_url,180));
    if (!match || match[1] !== String(Number(company.cik)) || match[2] !== match[3].replaceAll('-','')) invalid();
    const form = t.form_type;
    if ((form != null && !['4','4/A','5','5/A'].includes(form)) ||
        (t.filing_row != null && integer(t.filing_row) < 1) ||
        !['non_derivative','derivative'].includes(t.table) ||
        !/^[A-Z]$/.test(text(t.transaction_code,1)) ||
        (t.acquired_disposed != null && !['A','D'].includes(t.acquired_disposed))) invalid();
    const link = links.get(match[3]) || {date:t.filing_date,form,rows:new Set()};
    if (link.date !== t.filing_date || link.form !== form || link.rows.has(t.filing_row)) invalid();
    if (t.filing_row != null) link.rows.add(t.filing_row);
    links.set(match[3],link);
    if (links.size > parsed) invalid();
    const price = t.transaction_price_per_share, usd = t.transaction_value_usd;
    const priced = t.table === 'non_derivative' && ['P','S'].includes(t.transaction_code);
    if (number(t.transaction_shares) === 0 || (price === null) !== (usd === null) ||
        (priced && (price === null || price === 0)) ||
        (priced && t.acquired_disposed && t.acquired_disposed !== (t.transaction_code === 'P' ? 'A' : 'D'))) invalid();
    if (price !== null) {
      number(price);
      number(usd);
      // Check the individual row, never sum rounded cents to check a filing.
      // The source rounds a decimal product once; parsed factors are doubles.
      const extended = price * t.transaction_shares;
      const tolerance = 0.005 + 4 * Number.EPSILON * Math.max(1, extended);
      if (usd > Number.MAX_SAFE_INTEGER / 100 || Number(usd.toFixed(2)) !== usd ||
          Math.abs(extended - usd) > tolerance) invalid();
    }
    if (t.shares_owned_after !== null) number(t.shares_owned_after);
    const line = [lines.length, company.ticker, company.cik, company.name, text(t.ticker,64),
      date(t.filing_date), form, t.filing_row, t.transaction_date === null ? null : date(t.transaction_date),
      text(t.name), text(t.title), t.table, t.security_title == null ? null : text(t.security_title),
      t.transaction_code, text(t.transaction_type), t.acquired_disposed, t.transaction_shares,
      price, usd, t.shares_owned_after, match[3], t.filing_url, partial ? 'partial' : 'complete',
      missing, engine, record.timestamp_utc, record.receipt_sha256].map(cell).join(',');
    size += line.length;
    if (size > 16 * 1024 * 1024) invalid();
    lines.push(line);
  }
  if (links.size > parsed) invalid();
  return {csv:lines.join('\r\n') + '\r\n', partial, rows:trades.length, sources:links.size};
}
