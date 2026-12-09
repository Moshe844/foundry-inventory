'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const evidence = require('../../src/assistant/evidence-text');

test('an evidence record reads as words, not database codes', () => {
  const line = evidence.line(Object.entries({
    order: 'PO-00002', status: 'PARTIALLY_RECEIVED', isOpen: true, currency: 'USD', sku: 'HEX-M6',
    sourceKind: 'customer_return', reason: '', invoiceDocumentsTruncated: false, supplier_id: 'sup_1', totalMinor: 1000, href: '/x',
  }));
  assert.equal(line, 'Order: PO-00002 · Status: Partially received · Open: Yes · Currency: USD · SKU: HEX-M6 · Source kind: Customer return');
});

test('codes are only reworded in status-like fields, and a hit truncation still shows', () => {
  const line = evidence.line(Object.entries({ code: 'BOLT_M6', status: 'DRAFT', truncated: true, note: 'keep_this' }));
  assert.equal(line, 'Code: BOLT_M6 · Status: Draft · Truncated: Yes · Note: keep_this');
});
