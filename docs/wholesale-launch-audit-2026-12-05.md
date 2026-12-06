# StockChief wholesale launch audit — December 5, 2026

## Decision and scope

Launch one flexible inventory product for small and midsize nonperishable B2B wholesalers and distributors. Packaging and hardware/industrial supply are initial marketing verticals, not technical eligibility restrictions. Preserve working features, integrations, data, prices and architecture. Do not add accounting, manufacturing, POS, commerce or speculative AI modules.

Status: **local qualification passed; remote CI and production acceptance pending**.

## Release baseline

- Original workspace: `codex/commercial-launch-capacity`, commit `9d244232`, with extensive pre-existing tracked and untracked changes. It is not the current production branch. No pre-existing changes were reset, committed or discarded.
- Render production web: `srv-dc33rg1ksfps738tg9fg`, live deploy `dep-dc9c7bmtlv9c73eot980`, commit `aa6226938e22901145a4b85482446f057efb3a41`.
- Render production worker: `srv-dc34mr1ksfps7390caog`, live deploy `dep-dc92hsm7bikc739g5ln0`, commit `cca0d407ccf11c5b43c195186d8b6b532799090f`.
- Verified GitHub production branch: `codex/production-pilot`, at `aa622693`. `main` remains at `9d244232`; deploying from main would omit recent releases.
- Isolated implementation checkout: `.worktrees/wholesale-launch-20261205`, branch `codex/wholesale-launch-20261205`, based on the deployed web commit. No production configuration or customer records changed during discovery.
- Web/worker skew is explained by PR 323 (browser upload compression). Compatibility and the final deployment sequence still need verification; a live deploy alone is not workflow certification.
- PR 324 is not included. Its saved evidence records a failed 64-second large-import timing gate (64.720 and 65.080 seconds) despite passing integrity checks. Do not silently merge it or weaken its threshold.

## Existing capability and launch evidence to collect

Source and existing tests establish implementation presence, not a new production acceptance pass.

| Workflow | Reusable implementation / regression evidence | Launch disposition |
| --- | --- | --- |
| Products, SKUs, warehouse locations, bins, search | PostgreSQL catalog/location services; catalog, large-catalog and navigation suites | Reuse; qualify native create/import/search paths |
| Purchase packs and stocking quantities | `operations/postgres-business-workflows.js` stores explicit purchase unit and units per purchase unit; exact quantity conversion and inconsistent-quantity rejection | Reuse; verify case receipt and individual sale, costs, replay and partial receipt |
| Purchasing, sales, reservations, fulfillment | `tests/postgres/business-workflows.test.js`, `reservation-concurrency.test.js` | P0: rerun with final source and verify stock and financial totals |
| Transfers, counts, adjustments | `transfers-ui.test.js`, `round16-count-reviews.test.js`, inventory engine | P0: verify custody, stale-count rejection, reservations and valuation |
| Customer/vendor returns | `customer-returns-ui.test.js`, `supplier-returns-ui.test.js`, return reconciliation suites | P0: qualify physical and financial effects separately |
| Prices, costs, valuation, profitability | PostgreSQL costing, pricing and reporting; existing-stock-costs and report suites | P0: verify partial, zero-value and missing-cost handling |
| CSV/Excel import/export | PostgreSQL staged imports, approval and reconciliation; deployed compressed upload | Reuse; verify original bytes, quantities, costs and tenant boundaries |
| Barcodes and labels | Existing scan/print and warehouse routes | P1: verify usable native scan/print path; carrier-label purchase is optional |
| Low stock, replenishment, AI | Existing deterministic reports, planning, approval and governed execution | Reuse; no speculative AI additions; verify missing facts and authority boundaries |
| Permissions and tenant isolation | Server-side context/permission checks; existing security and cross-workspace tests | P0: negative tests required |
| Onboarding and subscription | Paid signup, plan navigation, verification, billing and release gates | Reuse; preserve approved plan terms; qualify without real charges |
| Optional integrations | Existing provider registry, qualification and public status presentation | Preserve working connections and records. Do not make new integrations launch prerequisites |
| Marketing | Generic inventory/operations positioning, apparel signup example, no packaging/hardware landing pages in public sitemap | P1: focused copy and two shared-template vertical pages; no industry gating |
| Recovery and operations | Backup/restore, durable workers, health and readiness gates | P0: local recovery tests plus fresh deployed recovery/monitoring evidence |

## Prioritized implementation plan

1. **P0 — Reproducible release and acceptance:** isolate deployed source, install locked dependencies under supported Node 22, run real PostgreSQL workflow, concurrency, permissions and recovery suites. The first attempt in the original checkout was blocked by Windows sandbox `initdb` permissions, so it supplies no functional pass evidence. Use a disposable fixture with adequate execution permission; never use customer databases.
2. **P1 — Reposition without redesign:** update public landing, pricing context, signup example and public metadata; add packaging and hardware/industrial supply pages using existing styling and one shared template. Explain standalone operation and approval controls. Keep flexible product setup and existing plan contracts.
3. **P0/P1 — Fix demonstrated blockers:** make the smallest service/UI fixes justified by failed workflow assertions, with regression after each change. Review case/pack/pallet conversions and native barcode/label paths. Avoid parallel unrelated feature development.
4. **P0 — Final qualification:** run the focused wholesale acceptance group, relevant existing browser tests, template/product checks, and release regressions. Record failures and environmental blocks explicitly. Inspect final diff for destructive migrations and unrelated changes.
5. **P0 — Release and acceptance:** prepare exact change set and rollback sequence; deploy only the qualified source. Verify web/worker release state, startup, readiness, backup recovery and real operator onboarding. Do not open checkout, buy infrastructure, send supplier/customer messages or exercise real payments merely to make tests pass.

## Deferred P2

New integrations; broader industry campaigns; manufacturing/POS/e-commerce expansions; full accounting redesign; new AI capabilities; architectural specialization; pricing changes; speculative optimization beyond established launch budgets. Existing features and completed integrations remain intact.

## Final acceptance checklist

- [ ] Case/pack receipt, individual sale and exact quantity/cost reconciliation
- [ ] Partial receipts/fulfillment, cancellation and reservation recovery
- [ ] Customer and vendor returns; supported refund behavior
- [ ] Transfer custody, adjustments, counts and movement audit
- [ ] Native barcode scan and label print workflow
- [ ] Large catalog import/search and unchanged performance gates
- [ ] Tenant isolation, role permissions and concurrent stock protection
- [ ] Valuation and profitability agree with underlying records
- [ ] Standalone onboarding, paid signup and subscription lifecycle
- [ ] Grounded AI answers and enforced action approvals
- [ ] Packaging/hardware positioning without technical industry restrictions
- [ ] Optional integrations accurately labeled and unnecessary dependencies absent
- [ ] Exact release regression, managed backup/restore, rollback and monitoring evidence
- [ ] Deployment verified and independent prospective-customer walkthrough recorded

## Outstanding owner/external evidence

Confirm a packaging or hardware prospect can complete an uncoached import-to-fulfillment walkthrough. Market fit has not been established by repository tests. Supply any required release or provider consent only after a concrete tested candidate exists. No claim of commercial readiness is justified until the P0/P1 checklist is evidenced.

## Qualification update

The final unit and HTTP integration regression passed 3,351 tests with zero failures and one existing skip. Focused groups passed: core business/recovery 18; operations/browser 13; imports/reports/replenishment 13; new wholesale acceptance 5 initially; final public journey and existing public regression passed after the section-class fix; 100,000-SKU report performance passed its original two-second page limits. Dependency audit reported zero vulnerabilities. See the results document for exact logs, repaired initial failures, navigation status and production gates. No production-readiness declaration has been made.

The full local customer-navigation gate also passed: 362 pages, 2,735 actual link clicks, 457 button/control checks and zero forbidden non-GET actions. Draft PR #325 holds the candidate; it is not merged or deployed. The owner approved the December baseline and AWS sign-in; browser authentication remains pending.
