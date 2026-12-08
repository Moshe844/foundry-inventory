'use strict';

// Goods can come back from a customer order once some of it actually left.
// The order status alone is not enough: "Cancel the rest" on a part-shipped
// order sets it to CANCELLED, yet the shipped units still reached the customer
// and must stay returnable. The per-line limit (fulfilled minus already
// returned) still decides how many of each line can come back.
const SHIPPED_STATES = Object.freeze(['PARTIALLY_FULFILLED', 'FULFILLED']);
const RETURNABLE_STATES = Object.freeze([...SHIPPED_STATES, 'CANCELLED']);

function goodsLeft(status, lines) {
  if (SHIPPED_STATES.includes(status)) return true;
  return status === 'CANCELLED' && (lines || []).some((line) => Number(line.quantity_fulfilled) > 0);
}

module.exports = { goodsLeft, RETURNABLE_STATES };
