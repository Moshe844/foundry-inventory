'use strict';
// One evidence record as a line a person can read: "Status: Partially received · Open: Yes".
// Ids and raw minor units mean nothing to a person; codes read as words, true/false as
// Yes/No, and fields with nothing in them, or an unhit truncation flag, are left out.
// A single read keeps its own columns; table() and value() give that table the same words.
const CODED = /(?:status|state|stage|kind|type|reason|operation|direction|priority|severity|outcome|mode)$/i;
const CODE = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*|[a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/;
const NAMES = { sku: 'SKU', skuCode: 'SKU', sku_code: 'SKU' };

function label(key) {
  return NAMES[key] || String(key).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/^is /, '').replace(/\bsku\b/g, 'SKU').replace(/\bpo\b/g, 'PO').replace(/^./, (letter) => letter.toUpperCase());
}
function value(key, raw) {
  if (typeof raw === 'boolean') return raw ? 'Yes' : 'No';
  // A short capital value is an abbreviation ("NY", "ACH"), not a status code.
  if (typeof raw === 'string' && CODED.test(key) && CODE.test(raw) && !/^[A-Z]{1,3}$/.test(raw)) return raw.replace(/_/g, ' ').toLowerCase().replace(/^./, (letter) => letter.toUpperCase());
  return raw;
}
function shown([key, raw]) {
  if (key === 'href' || /(?:^id|_id|Id|minor|Minor)$/.test(key)) return false;
  if (raw === null || raw === undefined || typeof raw === 'object') return false;
  if (typeof raw === 'string' && !raw.trim()) return false;
  return !(/truncated$/i.test(key) && raw === false);
}
function line(entries, limit = 900) {
  return entries.filter(shown).map(([key, raw]) => `${label(key)}: ${value(key, raw)}`).join(' · ').slice(0, limit);
}
// The columns worth showing: a truncation flag that no row hit says nothing.
function table(columns, rows) {
  return columns.filter((column) => !(/truncated$/i.test(column) && rows.every((row) => !row[column])));
}
// A written answer that copied a status code from its records ("PO-2 is PARTIALLY_RECEIVED")
// says it in words. Only codes those records hold as a status are touched, and never one that
// is also part of a name or a product code.
function prose(text, rows) {
  const codes = new Set(), names = new Set();
  for (const row of rows) for (const [key, raw] of Object.entries(row || {})) {
    if (typeof raw !== 'string') continue;
    if (CODED.test(key) && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/.test(raw) && raw.length > 3) codes.add(raw);
    else for (const word of raw.split(/[^A-Za-z0-9_]+/)) names.add(word);
  }
  let out = String(text);
  for (const code of codes) if (!names.has(code)) {
    out = out.replace(new RegExp('(^|[^A-Za-z0-9_-])' + code + '(?![A-Za-z0-9_-])', 'g'), (all, before, at) => {
      const words = code.replace(/_/g, ' ').toLowerCase();
      return before + (at + before.length === 0 ? words.replace(/^./, (letter) => letter.toUpperCase()) : words);
    });
  }
  return out;
}

module.exports = { line, label, value, table, prose };
