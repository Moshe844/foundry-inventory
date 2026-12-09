'use strict';

const {
  TRACKING_MODES,
  LOCATION_KINDS,
  ADJUSTMENT_REASONS,
  ISSUE_REASONS,
  CONDITIONS,
  OPERATIONS,
  ROLES,
  labelFor,
} = require('../domain/constants');

const { icon } = require('./icons');

const numberFormat = new Intl.NumberFormat('en-US',{maximumFractionDigits:6});

function qty(value) {
  const n = Number(value || 0);
  return numberFormat.format(n);
}

function money(amountMinor, currency = 'USD') {
  if (amountMinor === null || amountMinor === undefined) return 'Price not set';
  return require('../domain/currency').format(amountMinor,currency);
}

const { unitCount, unitLabel } = require('../lib/units');

function plural(count, one, many) {
  return Number(count) === 1 ? one : many || unitLabel(count, one);
}
// The CSS width of a bar showing part of a whole. Any part that is not zero
// stays visible (at least 4px), however small its share: 32 of 52,574 is a
// sliver, never an empty track. A zero part draws nothing.
function barWidth(part, whole) {
  const p = Math.abs(Number(part) || 0), w = Math.abs(Number(whole) || 0);
  if (!p || !w) return '0%';
  return `max(4px, ${Math.round(Math.min(100, p / w * 100) * 100) / 100}%)`;
}
function displayName(value){return String(value||'').trim().split(/\s+/u).map(word=>{const letters=Array.from(word.toLocaleLowerCase());return letters.length?letters[0].toLocaleUpperCase()+letters.slice(1).join(''):'';}).join(' ');}
function customerCopy(value){return String(value??'').replace(/^Business-calendar posting for journal \d+$/i,'Accounting date correction').replace(/\b(?:reportdelivery|supportmessage|support|pgprop|goal|rjob)_[a-z0-9]{12,}\b/gi,'saved record').replace(/(?<![\w.-])1(?:\.0+)?\s+units\b/g,'1 unit');}
function businessDay(value,timeZone='UTC'){if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return value;return new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(value));}
function deadlineTag(entry,today){const due=entry?.dueDate||entry?.due_date||entry?.dueAt||entry?.deadlineAt;if(!due)return null;const date=String(due).slice(0,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(date)||!/^\d{4}-\d{2}-\d{2}$/.test(String(today)))return null;return date<today?'Overdue':date===today?'Due today':null;}

/**
 * Calendar dates (lot expiry, received-on) are stored as UTC midnight and mean
 * a day, not an instant, so they are formatted in UTC. Formatting them locally
 * would show "Oct 29" for an October 30th expiry west of Greenwich.
 */
function shortDate(iso,timeZone='UTC') { return require('./presentation/formatting').forTimeZone(timeZone).date(iso); }

function dateInputValue(iso) {
  if(!iso)return '';if(iso instanceof Date)return Number.isNaN(iso.getTime())?'':iso.toISOString().slice(0,10);return /^\d{4}-\d{2}-\d{2}/.test(String(iso))?String(iso).slice(0,10):'';
}

function timeAgo(iso,timeZone='UTC') {
  if (!iso) return '';
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.floor((Date.now() - then) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  return shortDate(iso,timeZone);
}

function dateTime(iso,timeZone='UTC') { return require('./presentation/formatting').forTimeZone(timeZone).dateTime(iso); }

// Products with variants get an internal placeholder code when the owner gave none.
// Show the owner's own code, otherwise a real SKU, never the placeholder.
function productCode(code, fallback) {
  const own = String(code || '').trim();
  return own && !/^PRODUCT-ITEM_[A-Z0-9]+$/i.test(own) ? own : (fallback || '');
}

function trackingLabel(mode, hasVariants) {
  const base = TRACKING_MODES[mode] ? TRACKING_MODES[mode].label : mode;
  return hasVariants ? `${base} · Variants` : base;
}

function trackingBadgeClass(mode) {
  return `badge badge--${mode}`;
}

function operationLabel(op) {
  return labelFor(OPERATIONS, op);
}

function locationKindLabel(kind) {
  return labelFor(LOCATION_KINDS, kind);
}

function reasonText(operation, code) {
  if (!code) return '';
  return operation === 'adjust' ? labelFor(ADJUSTMENT_REASONS, code) : labelFor(ISSUE_REASONS, code);
}

function conditionLabel(id) {
  return labelFor(CONDITIONS, id);
}

function roleLabel(id) {
  return labelFor(ROLES, id);
}

function initials(name) {
  return String(name || '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('');
}

/** Rebuilds the current query string with some values replaced. */
function queryString(current, changes) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries({ ...current, ...changes })) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const str = params.toString();
  return str ? `?${str}` : '';
}

function expiryState(iso) {
  if (!iso) return null;
  const days = Math.ceil((new Date(iso).getTime() - Date.now()) / (24 * 60 * 60 * 1000));
  if (Number.isNaN(days)) return null;
  if (days < 0) return { tone: 'danger', text: 'Expired' };
  if (days <= 30) return { tone: 'warn', text: `${days}d left` };
  return { tone: 'muted', text: shortDate(iso) };
}

/** Column headings for Ask StockChief results, which come back as plain keys. */
const COLUMN_LABELS = {
  label: 'Item',
  code: 'Code',
  onHand: 'On hand',
  location: 'Location',
  occurredAt: 'When',
  operation: 'What',
  delta: 'Change',
  actor: 'Who',
  reason: 'Reason',
  expected: 'Before',
  counted: 'After',
  lot: 'Lot',
  quantity: 'Quantity',
  expiresAt: 'Expires',
  lastOutbound: 'Last issued',
  issued: 'Issued',
  movements: 'Movements',
  severity: 'Priority',
  summary: 'Detail',
  // A pre-formatted figure is the row's value, not a column called "Display".
  display: '',
  // A summary row is a label and its figure. Printing "Value 4986628" beside
  // "Units on hand" names the column instead of answering the question.
  measure: '',
  value: '',
  sku: 'SKU',
  source_kind: 'Source',
  quantity_delta: 'Quantity change',
  book_cost_change_minor: 'Book cost change',
  book_cost_minor: 'Book value',
  recorded_on: 'Recorded on',
  used_in_kits: 'Used in kits',
  kit_sales_90_days: 'Used in kits sold (90 days)',
  kit_assembly_90_days: 'Used to assemble kits (90 days)',
  other_use_90_days: 'Other use (90 days)',
  saved_kit_targets: 'Saved kit targets',
  already_waiting: 'Already waiting for approval',
};

/*
 * A sentence with its figures written the way a person would write them.
 *
 * Eighty-seven answers in the query service build their sentence with raw
 * numbers, and the model's phrasing of them echoes the same digits — so the
 * page said "99359 packs" and "4986628 units", which nobody can read at a
 * glance. Fixing every builder is the wrong place: this is the boundary where
 * the text meets the reader, and one pass here covers all of them, including
 * the ones written next month.
 *
 * What it must not touch: identifiers and dates. A bare run of four or more
 * digits is a quantity only when nothing that makes it a code sits against it
 * — no letter, dot, comma, hyphen, slash or hash on either side — so SKU000001,
 * 2026-09-14, PO-4471 and #10234 pass through untouched. A four-digit number in
 * the range a year lives in is left alone too, which costs a comma on a
 * quantity of exactly 1,900–2,099 units and saves "Sep 14, 2,026".
 */
const thousands = new Intl.NumberFormat('en-US');
function figures(text, protectedNames = []) {
  if (text === null || text === undefined) return '';
  const format = (part) => customerCopy(part).replace(/(?<![\w.,#/-])(\d{4,})(?![\w.,/-])/g, (run) => {
    if (run.length === 4 && Number(run) >= 1900 && Number(run) <= 2099) return run;
    return thousands.format(Number(run));
  });
  const names = [...new Set(protectedNames.map((name) => String(name || '').trim()).filter(Boolean))]
    .sort((left, right) => right.length - left.length);
  if (!names.length) return format(String(text));
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(names.map(escape).join('|'), 'gi');
  let result = ''; let cursor = 0;
  const source = String(text);
  for (const match of source.matchAll(expression)) {
    result += format(source.slice(cursor, match.index)) + match[0];
    cursor = match.index + match[0].length;
  }
  return result + format(source.slice(cursor));
}

function columnLabel(key) {
  if (Object.prototype.hasOwnProperty.call(COLUMN_LABELS, key)) return COLUMN_LABELS[key];
  return String(key)
    .replaceAll('_', ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^is (?=\S)/, '')
    .replace(/^./, (c) => c.toUpperCase());
}

module.exports = {
  evidenceText:require('../assistant/evidence-text'),
  ownerCardText:require('./presentation/owner-card-text').ownerCardText,
  orderedTimeZones: require('./presentation/time-zones').ordered,
  businessDay,
  displayName,
  customerCopy,
  deadlineTag,
  connectionCards:require('./presentation/connections').cards,
  connectionPresentation:require('./presentation/connections'),
  paymentSummary:require('./presentation/payment-summary').present,
  importSourceFormats: require('../imports/source-formats'),
  regions: require('../lib/regions'),
  orderStatus:require('../sales/order-status').label,
  aiCustomerMeter:require('../commercial/ai-spending-limits').customerMeter,
  currencyExponent:require('../domain/currency').exponent,
  unitCount,
  unitLabel,
  // "3.75 kg, 12 m": measured stock, never added to counted units.
  measuredStock:require('../domain/stock-totals').measuredText,
  // What a support form opened from a link is about (presentation/support-topics.js).
  supportTopic:require('./presentation/support-topics').topic,
  // "22 units and 1.25 kg" still without a recorded cost.
  missingCost:require('../domain/stock-totals').missingCostText,
  icon,
  qty,
  barWidth,
  money,
  moneyInput:(value,currency='USD')=>require('../domain/currency').fromMinor(value,currency),
  moneyDecimal:(value,currency='USD')=>{const m=require('../domain/currency');return m.format(m.toMinor(value,currency),currency);},
  plural,
  columnLabel,
  figures,
  shortDate,
  dateInputValue,
  dateTime,
  timeAgo,
  trackingLabel,
  productCode,
  trackingBadgeClass,
  operationLabel,
  locationKindLabel,
  reasonText,
  conditionLabel,
  roleLabel,
  initials,
  queryString,
  expiryState,
  TRACKING_MODES,
  LOCATION_KINDS,
  ADJUSTMENT_REASONS,
  ISSUE_REASONS,
  CONDITIONS,
  OPERATIONS,
  ROLES,
};
