'use strict';

/*
 * How many single units a supplier ships in one case, box or pack.
 *
 * A wholesaler's price list says "24", "case of 24", "24/cs" or "100 per box".
 * Before this field existed, a "Pack size" column was auto-mapped to a variant
 * axis, which would have split every product into a "24" variant. The value
 * belongs on the supplier link (purchase unit + units per purchase unit), the
 * same fields a person fills in by hand on that link.
 */
const UNIT_WORDS = [
  ['case', /\b(?:cases?|cs)\b/], ['box', /\b(?:box(?:es)?|bx)\b/], ['carton', /\b(?:cartons?|ctns?)\b/],
  ['pack', /\b(?:packs?|pk|pkg)\b/], ['bag', /\bbags?\b/], ['bundle', /\bbundles?\b/], ['roll', /\brolls?\b/],
  ['inner', /\binners?\b/], ['outer', /\bouters?\b/], ['pallet', /\bpallets?\b/],
];
const MAX_UNITS = 1000000;

function unitWord(text) {
  const clean = String(text || '').toLowerCase().replace(/[_/\\-]+/g, ' ');
  return UNIT_WORDS.find(([, pattern]) => pattern.test(clean))?.[0] || null;
}

// A heading names the purchase unit only when it says which one: "units per
// box", "inner pack". "Pack size" and "case pack" are the generic idea, a case.
function headerUnit(header) {
  const clean = String(header || '').toLowerCase().trim();
  const per = /(?:per|\/|\bin(?:\s+(?:a|one|each))?)\s*([a-z]+)\s*$/.exec(clean);
  if (per) return unitWord(per[1]);
  const first = /^(inner|outer|carton|box|bag|bundle|roll|pallet)\b/.exec(clean);
  return first ? first[1] : null;
}

// Returns {units, unit} for a readable pack size, null for a blank cell, and
// {invalid:true} for text that is not one clear count of units.
function readPackSize(value, header = '') {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (/[-\u2212]\s*\d|[$\u00a3\u20ac\u00a5%]/u.test(text)) return { invalid: true };
  const numbers = text.replace(/(\d),(?=\d{3}\b)/g, '$1').match(/\d+(?:\.\d+)?/g) || [];
  if (numbers.length !== 1) return { invalid: true };
  const units = Number(numbers[0]);
  if (!Number.isFinite(units) || units <= 0 || units > MAX_UNITS) return { invalid: true };
  // Units per case can be fractional (a 2.5 kg bag), but no finer than the supplier-link field stores.
  if (Math.abs(Math.round(units * 1e6) - units * 1e6) > 1e-6) return { invalid: true };
  return { units, unit: unitWord(text) || headerUnit(header) || 'case' };
}

module.exports = { readPackSize, unitWord };
