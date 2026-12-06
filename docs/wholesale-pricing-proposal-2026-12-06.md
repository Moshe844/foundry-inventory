# Wholesale pricing proposal — December 6, 2026

**Superseded.** The user approved $99/$249/$499, rather than the draft amounts below. The current decision, trial, cost limitations and publication instructions are in [the approved offer record](wholesale-approved-offer-2026-12-06.md). The earlier positive-margin conclusion below does not apply to the approved lower prices.

Recommended offer for new subscriptions: one shared product for nonperishable B2B wholesalers, with packaging and hardware as initial marketing verticals. These are proposed terms, not live checkout prices.

| | Starter | Growth | Scale |
| --- | --- | --- | --- |
| Monthly price, USD before tax | $149 | $349 | $699 |
| Annual payment, USD before tax | $1,490 | $3,490 | $6,990 |
| Active SKUs across account | 5,000 | 50,000 | 250,000 |
| Active products across account | 5,000 | 50,000 | 250,000 |
| Users, including invitations | 3 | 10 | 25 |
| Inventories | 1 | 3 | 10 |
| Warehouses per inventory | 2 | 10 | 50 |
| Bins/zones per inventory | 100 | 1,000 | 10,000 |
| Included AI credits/month | 1,000 | 3,000 | 6,000 |
| Existing question-cost equivalent | 50 questions | 150 questions | 300 questions |
| Stored business data/attachments | 2 GB | 20 GB | 100 GB |

Annual billing charges ten monthly payments upfront. AI equivalents are illustrative: questions currently cost 20 credits; imports, documents and other AI work have their own displayed costs. Existing one-month AI-credit rollover, other operating allowances and prepaid extra-usage mechanisms are retained in the proposal. No unlimited AI claim or automatic overage charge is introduced.

Every proposed plan includes the daily wholesale workflow: product/SKU and pack conversions, warehouses and bins, barcode picking, purchase orders and partial receipts, customer orders and reservations, picking/fulfillment, returns, transfers, counts, valuation/profitability reports, imports/exports, permissions and audit history. Standing authority still requires the current waiting period, permissions, review and approved limits. Higher plans retain their existing additional planning, authority and support capabilities. Optional integrations do not determine standalone usability.

Existing subscribers keep their purchased prices, limits, version snapshots and accepted credit grants. An opt-in plan change must explain the new price and reduced AI/catalog allowances where relevant. Never rewrite historical invoices or silently move a customer onto this offer. Internal plan keys remain starter/growth/pro; Scale is the proposed visible name for pro.

## Why these prices

The lower entry price targets a small wholesaler replacing spreadsheets. Growth is the main team offer; Scale serves larger catalogs and more staff. Differentiation is primarily capacity and included assistance, rather than withholding basic warehouse tasks. Packaging and hardware use the same prices.

Current primary benchmarks were read December 6, 2026. [inFlow's current page](https://www.inflowinventory.com/software-pricing-inflow) lists $99/$299/$499/$699 monthly equivalents with annual billing, 2/5/10/20 included users, and tiered locations. Its older indexed pricing page differed, so the current direct page was used. [Zoho's official comparison](https://www.zoho.com/us/inventory/pricing-comparison/) also separates users, warehouses and capabilities. These products have different inclusions; this is positioning evidence, not a claim of identical feature coverage or proof of customer willingness to pay.

## Cost check

Run `node scripts/review-wholesale-pricing.js`. It creates a review-only HTML pricing page and an 18-scenario cost report under `data/wholesale-pricing-20261206`. The scenarios reuse StockChief's approved support, infrastructure, payment, communication and connected-operation reserves, applying the proposed prices and AI allowances. Half usage, full usage and peak one-month rollover are checked with monthly and annual billing.

All modeled contributions are positive; the lowest is approximately 24.64%. This is a reserve model, not an observed gross margin. Cloud cost attribution remains incomplete. Support effort, large imports and maximum catalog capacity need actual pilot evidence. Extra provider work remains subject to prepaid usage and existing cost/authority controls.

## Activation boundary

The proposal module is isolated from the active catalog and billing. It creates no Stripe prices, changes no subscription and grants no live entitlement. Before activation, publish a new approved immutable offer/version, update all displayed and charged amounts from that same version, retain existing customer snapshots, and regression-test checkout, annual billing, plan changes and refunds. The $149/$349/$699 amounts and included allowances are the concrete commercial decision to approve; they are not delegated back to the owner to invent.
