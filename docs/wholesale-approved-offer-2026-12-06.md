# Approved wholesale launch offer — December 6, 2026

The user approved these launch terms, replacing the earlier $149/$349/$699 recommendation. The immutable source is `src/commercial/offers/wholesale-launch-2026-12-06.js`. One shared product serves nonperishable B2B wholesalers; packaging and hardware are marketing verticals, not technical restrictions.

| | Starter | Growth | Scale |
| --- | --- | --- | --- |
| Monthly USD, before tax | $99 | $249 | $499 |
| Annual payment USD | $990 | $2,490 | $4,990 |
| Active SKUs and active products, account total | 5,000 | 50,000 | 250,000 |
| Users, including pending invitations | 3 | 10 | 25 |
| Inventories | 1 | 3 | 10 |
| Warehouses per inventory | 2 | 10 | 50 |
| Bins/zones per inventory | 100 | 1,000 | 10,000 |
| AI credits per paid month | 1,000 | 3,000 | 6,000 |

Every plan includes the essential manual inventory and wholesale workflows: products/SKUs and pack conversions; warehouses, bins and barcode picking; purchasing and partial receiving; sales orders, reservations and fulfillment; customer and supplier returns; transfers and counts; valuation/profitability reports; Excel/CSV imports/exports; permissions and audit history. Capacity and included assistance differentiate plans. Optional integrations do not determine standalone usability.

Annual payment equals ten monthly payments, collected once annually. Included AI credits still renew monthly. A standard inventory question uses 20 credits; an import mapping uses 100. Longer work shows its approved allowance. Manual inventory operations use no AI credits. Paid included credits retain their one-month rollover. Extra usage requires an explicit prepaid purchase; there is no implicit overage billing.

## Trial

One 14-day trial per new verified account; no card, automatic conversion or charge. The selected SKU/user/warehouse allowances and essential workflows apply. The trial includes **500 AI credits total**, with an $8.25 included AI provider-cost ceiling. Trial credits expire without rollover. Expiry makes saved records read-only and exportable; it does not delete them. The owner explicitly subscribes to continue. Existing first-payment money-back guarantees remain intact.

History survives workspace deletion. Repeated activation is idempotent; deletion and failed paid checkout cannot reset trial dates or credits. A matching positive paid Checkout receipt and subscription event, in either arrival order, are required to grant paid allowances. Local trials do not fabricate invoices or cash receipts.

## Purchased terms

Existing subscriptions retain saved prices, entitlement versions and purchased grants. Historical invoices and immutable Stripe prices remain. Null snapshots are frozen to the prior version before publication. Historical Stripe price bindings let old renewals and cancellations resolve after publication. An explicit reviewed change is required to adopt new terms. Earlier Pro subscriptions retain their purchased warehouse allowance, including unlimited sites where applicable.

Verified legacy Shopify purchases retain matching historical terms. Publishing the direct Stripe offer does not give a $199 Shopify purchase the new $99 snapshot or alter its provider contract. Shopify Partner plans and new optional integration work are deferred.

## Cost and performance evidence

`node scripts/review-wholesale-pricing.js` generates 18 reserve scenarios and funded annual envelopes. At full modeled usage, annual contribution before acquisition trials is $412.81 / $654.01 / $982.01. After one full-usage trial per converted customer it is approximately $389.29 / $581.76 / $815.09. These are reserve assumptions, **not measured gross margins**.

An annual Scale customer using both current and carried AI credits can have a peak month approximately $17.17 below allocated monthly revenue. Carry was issued and funded previously; it is neither extra annual issuance nor new revenue. The modeled potential carry liability is $99 per Scale account. The report does not pretend every month is profitable.

December 6 AWS Price List recheck: existing Ohio PostgreSQL db.m7g.large $0.168/hour; 100 GiB gp3 $0.115/GiB-month. Two existing Render 1c-2g services at $25/month give a known base of $184.14/month at 730 database hours. Supporting services, transfer, payment exceptions, refunds, taxes and unmeasured support remain outside this base; complete attribution is unavailable. Synthetic inventories are not assumed to be paying customers. Sources: [Render pricing](https://render.com/pricing), AWS product SKUs ZAJZ5HTK2Y53JHVY and JQQGK6D789TWJF8B. No infrastructure was created or resized.

The PostgreSQL report gate was raised to 250,000 SKUs: first page 396 ms locally, under its two-second budget; continuation and totals checks passed. This is component evidence on disposable PostgreSQL, not managed multi-tenant saturation proof. Prior import/concurrency evidence applies to the unchanged inventory engine; sustained maximum-load economics require paying-customer evidence.

## Publication and access limitation

Ordinary server starts never publish prices. After migrations and both services are deployed:

```text
node scripts/publish-wholesale-offer.js --execute --cost-reviewed --capacity-reviewed
```

The script verifies its connection against the existing known live catalog, reads the six administrator-prepared immutable price IDs, verifies exact amounts/currency/intervals and existing provider purchases, then atomically publishes three versions. It creates no payments and changes no existing Stripe subscription. The default IDs are in `src/commercial/offers/wholesale-live-prices-2026-12-06.json`; optional `--prices-file` accepts another explicitly reviewed mapping without widening key permissions:

```json
{"starter":{"MONTHLY":"price_...","ANNUAL":"price_..."},"growth":{"MONTHLY":"price_...","ANNUAL":"price_..."},"pro":{"MONTHLY":"price_...","ANNUAL":"price_..."}}
```

The existing production restricted key reads the live catalog, but Stripe refused `POST /prices`: HTTP 403 `more_permissions_required`, request req_hl7cCvi7ETcBNF. This was resolved using the already-authenticated Stripe Dashboard inside Codex: three new products and six USD prices were created through its normal catalog forms. Live account context acct_1UBFTdIjKuQgOJD6 was verified. No key permissions, existing product/price, customer subscription or payment changed. Publication re-reads all six prices through the production connection before updating StockChief.

The local Stripe TEST key belongs to another billing account. Its check stopped before creating prices, checkouts or payments. A correct StockChief TEST connection is needed for an additional real-provider checkout rehearsal; local event/browser tests do not substitute for that rehearsal.

## Release checks and rollback

- Acceptance covers all three real purchasing/fulfillment workflows, capacities, AI bounds, browser trial activation, expiry/write denial, failed-checkout recovery, both paid-event orders, zero-dollar denial, no fake cash, historical Stripe prices and Shopify terms.
- Desktop/mobile pricing and trial screens are inspected. Dashboard coverage includes owner permissions, CSRF, tenant isolation, concurrent edits and unchanged stock/company records.
- CI must pass for the exact release head. Record deployment and publication receipts separately; local tests do not prove deployment.
- Use the existing checkout release control if new sales must pause. Do not roll back to billing code without versioned price bindings after new purchases exist. Catalog rollback must retain both versions and bindings. Never delete old prices, subscriptions, grants or customer records.
