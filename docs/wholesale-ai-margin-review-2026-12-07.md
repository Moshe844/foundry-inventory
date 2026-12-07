# December 7 wholesale AI and prepaid usage revision

This is a prospective offer revision requested after lowering subscription prices. Publication requires explicit, independently verified Stripe bindings. Ordinary startup never changes a purchased plan or publishes prices.

| Plan | Monthly / annual price | New AI credits per paid month | Standard 20-credit questions | Full-use monthly contribution estimate | Annual contribution after one fully used trial |
| --- | --- | --- | --- | --- | --- |
| Starter | $99 / $990 | 500 | 25 | $58.24 (58.82%) | $488.29 (49.32%) |
| Growth | $249 / $2,490 | 1,500 | 75 | $118.94 (47.77%) | $878.76 (35.29%) |
| Scale | $499 / $4,990 | 2,500 | 125 | $219.44 (43.98%) | $1,508.09 (30.22%) |

The reserve model assumes full use of every issued AI and communication allowance, 1.5 cents per AI credit plus a 10% failed-call reserve, payment costs of 3.6% plus $0.35, existing per-tier infrastructure/support reserves, and one fully used trial per annual customer. Annual billing still collects ten monthly payments and issues credits monthly. Previously unused paid credits can carry for one additional month, funded from their original issuance.

These are contribution estimates, not measured company profit. Shared infrastructure needs enough paying customers; synthetic inventories are not paying customers. Acquisition, tax, unusual refunds, unmeasured support and maximum managed-service concurrency remain outside the model. Current complete invoice allocation is unavailable. A subsequent read-only AWS console check verified $29.52 posted estimated December 1–7 unblended charges excluding credits, including $28.24 RDS. This partial-period account total excludes Render, AI providers and support and is not a per-customer cost. The [database cost review](database-cost-review-2026-12-07.md) records utilization and a proposed compute saving; no saving is assumed in the margin floor. Re-run `node scripts/review-wholesale-ai-margins.js` to reproduce the calculations and the 30% annual-after-trial floor.

## Purchased terms and essential workflows

- Existing $199/$499/$999 subscriptions and December 6 $99/$249/$499 subscriptions retain their original immutable versions, credit allowances, capacities and grants. A price identity cannot silently bind to a different version.
- New monthly included AI provider budgets are $8.25 / $24.75 / $41.25, plus independently funded rollover or paid grants. Request, account, workspace, model-rate and lifetime grant budgets remain enforced.
- All essential manual wholesale workflows and approved SKU/user/warehouse allowances remain included across all three plans. The pricing page retains its established styles and components.
- The no-card trial remains 14 days, with 500 AI credits total and an $8.25 provider budget. It never automatically converts to a charge.

## Optional prepaid AI

| One-time pack | Price | Maximum provider funding | Contribution after payment/provider reserves |
| --- | --- | --- | --- |
| 500 credits | $29 | $8.25 | $19.36 (66.74%) |
| 2,500 credits | $149 | $41.25 | $102.04 (68.48%) |
| 10,000 credits | $599 | $165.00 | $412.09 (68.80%) |

These new version-5 packs use the existing checkout, payment verification, wallet, refund/dispute and optional consented auto-top-up mechanisms. They are shared across inventories and expire after 12 months. No existing grant changes. Automatic purchases remain off unless an owner explicitly consents and sets a monthly cap. The older recurring 5,000-credit/$49 product stays behind its actual-usage review; this change does not bypass that review.

Migration 560 is additive. It snapshots Claude ceilings and verified standard short-context GPT-6.1 Sol rates from [OpenAI pricing](https://developers.openai.com/api/docs/pricing). Existing native wire policy limits cache TTL to 30 minutes and rejects extended writes. The existing internal cache-operation names use that 30-minute price. [Claude pricing](https://platform.claude.com/docs/en/about-claude/pricing) confirms the existing Haiku 4.5 and Sonnet 5 rates. No inference access, model switch, credential or provider permission is enabled by the migration.

## Publication and acceptance

1. Complete local wholesale, commercial, browser, tenant/concurrency and funding regressions, then required checks for the exact candidate commit.
2. Obtain approval for six new immutable live recurring prices at the unchanged subscription dollar amounts, and three one-time pack prices above. Automatic approval review rejected the initial live catalog creation before qualification; no new live Stripe object was created.
3. Create and independently retrieve the approved Stripe price objects. Save their exact IDs in release manifests; never rebind the December 6 prices.
4. Deploy the qualified candidate with additive migration 560. Use the existing explicit `publish-wholesale-offer.js --execute --cost-reviewed --capacity-reviewed --prices-file ...` and `publish-wholesale-ai-packs.js --execute --prices-file ...` operations. Do not include credentials in the manifests or logs.
5. Verify both deployed release identities, all three plan pages, monthly/annual terms, visible and purchasable pack bindings, zero dead/stale jobs and error logs. Retain the current release if verification fails.

Local browser tests use real PostgreSQL and browser interactions with simulated provider payments. They do not prove a funded live customer purchase. A funded live checkout/refund requires the account owner's participation; it must be reported separately from test-mode and local payment evidence. No production readiness or perfect-operation claim follows from a test count alone.

The bounded live Anthropic probe also passed against a disposable PostgreSQL business: 15 settled model calls cost 10.5818 US cents, with zero unresolved cost holds. It answered from the seeded seven-unit inventory and prepared stock receipt/purchase order drafts while leaving stock and placed purchase orders unchanged. The probe had a $1 provider cap. This small correctness probe is not a statistically representative cost forecast.
