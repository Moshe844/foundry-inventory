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

test('a single read keeps its columns, without a truncation flag that never tripped', () => {
  const columns = ['order', 'status', 'isOpen', 'invoiceDocumentsTruncated'];
  assert.deepEqual(evidence.table(columns, [{ invoiceDocumentsTruncated: false }, {}]), ['order', 'status', 'isOpen']);
  assert.deepEqual(evidence.table(columns, [{ invoiceDocumentsTruncated: false }, { invoiceDocumentsTruncated: true }]), columns);
  assert.equal(evidence.value('status', 'PARTIALLY_RECEIVED'), 'Partially received');
  assert.equal(evidence.value('isOpen', false), 'No');
  assert.equal(evidence.value('state', 'NY'), 'NY', 'an address state is not a status code');
});

test('a written answer says a copied status code in words and leaves names and codes alone', () => {
  const rows = [{ order: 'PO-00002', status: 'PARTIALLY_RECEIVED', sku: 'BOLT-RECEIVED' }, { order: 'PO-00003', status: 'RECEIVED' }];
  assert.equal(evidence.prose('PO-00002 is PARTIALLY_RECEIVED; PO-00003 is RECEIVED. BOLT-RECEIVED-2 is unchanged.', rows.slice(0, 1).concat({ status: 'RECEIVED' })),
    'PO-00002 is partially received; PO-00003 is RECEIVED. BOLT-RECEIVED-2 is unchanged.', 'a code that is also part of a product code is left as written');
  assert.equal(evidence.prose('RECEIVED: PO-00003.', [rows[1]]), 'Received: PO-00003.');
  assert.equal(evidence.prose('The DRAFT order is RECEIVED.', [rows[1]]), 'The DRAFT order is received.', 'only codes these records hold');
});
