'use strict';
// One evidence record as a line a person can read: "Status: Partially received · Open: Yes".
// Ids and raw minor units mean nothing to a person; codes read as words, true/false as
// Yes/No, and fields with nothing in them, or an unhit truncation flag, are left out.
const CODED = /(?:status|state|stage|kind|type|reason|operation|direction|priority|severity|outcome|mode)$/i;
const CODE = /^(?:[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*|[a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/;
const NAMES = { sku: 'SKU', skuCode: 'SKU', sku_code: 'SKU' };

function label(key) {
  return NAMES[key] || String(key).replace(/_/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase()
    .replace(/^is /, '').replace(/\bsku\b/g, 'SKU').replace(/\bpo\b/g, 'PO').replace(/^./, (letter) => letter.toUpperCase());
}
function value(key, raw) {
  if (typeof raw === 'boolean') return raw ? 'Yes' : 'No';
  if (typeof raw === 'string' && CODED.test(key) && CODE.test(raw)) return raw.replace(/_/g, ' ').toLowerCase().replace(/^./, (letter) => letter.toUpperCase());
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

module.exports = { line, label, value };
