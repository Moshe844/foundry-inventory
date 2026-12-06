# StockChief wholesale launch results — December 5, 2026

Status: **local launch qualification passed; production sign-off remains pending**. Candidate application source: `556ada9d032e5df239c4ad4a110d57f0aa9a0c10`, [draft PR #325](https://github.com/Moshe844/foundry-inventory/pull/325), based on the owner-confirmed December production release. Remote CI and the production-only audit remain separate gates.

## Completed implementation

- Kept one configurable product for small and midsize nonperishable B2B wholesalers and distributors. No industry eligibility restriction, inventory schema change or data migration was introduced.
- Repositioned homepage, public metadata, pricing context, signup example and demo context around wholesale operations and standalone use.
- Added `/industries/packaging` and `/industries/hardware`, using one shared template and the existing design system. Their numerical workflows are exercised against real PostgreSQL services.
- Kept approved plan prices, subscription terms and the 14-day automatic-action lock. Updated the public copy to distinguish approvals from authorization for routine automatic work.
- Kept completed integrations and their existing records. Coming-soon and early-access providers stay off the homepage; the integration catalog continues to disclose their actual status.
- Added standalone case, box and pallet acceptance tests, plus desktop/mobile public journey tests. Included both in the existing inventory CI core group.
- Added `test:wholesale-core`, `test:wholesale-data`, `test:wholesale-ui`, `test:wholesale-navigation` and `test:wholesale-launch` commands to make the bounded acceptance group reproducible.
- Corrected stale documentation about the production database and import-cost handling. The production inventory, costing, permissions and integration implementations were reused.
- Fixed Windows checkout conversion of the pinned CA bundle with a path-specific LF rule in `.gitattributes`. The committed certificate bytes and expected hash remain unchanged.

## Test results

All business records used for these tests are disposable local fixtures. Billing-provider behavior in subscription UI tests is simulated. No real charge, postage purchase, supplier/customer message or production stock edit was made by this work.

| Check | Result | Evidence |
| --- | --- | --- |
| New standalone wholesale and public browser acceptance | 5 passed, 0 failed initially; final-copy public journey also passed | `output/stockchief-wholesale-acceptance-20261205.log` |
| Existing business workflows, concurrent reservations, tracked-stock invariants, counts, audit and backup/restore | 18 passed, 0 failed | `output/stockchief-wholesale-core-qualified-20261205.log` |
| Existing returns, transfers, warehouse and onboarding/browser contracts | 13 passed, 0 failed | `output/stockchief-wholesale-operations-ui-20261205.log` |
| Existing import formats, compressed uploads, pagination, valuation and replenishment | 13 passed, 0 failed | `output/stockchief-wholesale-data-20261205.log` |
| Existing unit and HTTP integration regression pack | Final: 3,351 passed, 0 failed, 1 existing skip (3,352 tests) | `output/stockchief-wholesale-regression-20261205.log`; `output/stockchief-wholesale-regression-final-20261205.log` |
| Full customer click/navigation gate | Passed: 362 pages, 2,735 links clicked, 457 button/control checks, 0 forbidden non-GET actions | `output/stockchief-wholesale-navigation-20261205.log` |
| Existing public-page/video/plan regression after section fix | 1 passed, 0 failed | `output/stockchief-wholesale-public-regression-fixed-20261205.log` |
| 100,000-SKU report page budget | Passed, original two-second page assertions retained | `output/stockchief-wholesale-large-catalog-20261205.log` |
| Locked dependency audit | 0 reported vulnerabilities at every severity | `output/stockchief-wholesale-dependency-audit-20261205.json` |
| Product-brain and template compilation | Passed on final source; 668 customer templates compiled | Final validator output |
| Desktop/mobile screenshots | Final copy captured at 1440 and 390 pixels; mobile packaging and desktop hardware visually inspected | `output/wholesale-launch-20261205/` |

Evidence paths above are relative to the original workspace root, not this isolated checkout. Initial failed setup attempts were retained: Windows sandbox restrictions prevented `initdb`, and a native binary download initially failed certificate verification. Disposable PostgreSQL execution permission and Windows' trusted certificate store resolved these without weakening application checks or TLS verification.

An initial public-page regression caught a duplicate homepage section class; the original section contract was restored without weakening its test. Its focused rerun passed and is recorded separately. The broad regression also caught CRLF conversion of a pinned CA bundle in the Windows checkout: committed SHA-256 `d46e1bdfda05c8e7644e50930806a19b139a222542bf0348082fb59ece2b5fa5` matches the existing expected hash. Restoring the committed bytes and enforcing LF in Git resolved all 3 certificate/connection tests (`output/stockchief-wholesale-ca-regression-20261205.log`), with certificate, pin and TLS checks preserved. Initial failed logs remain available.

## Production deployment status

The candidate has **not** been deployed by this work. Production remains on the verified `codex/production-pilot` source:

- Web: `aa6226938e22901145a4b85482446f057efb3a41` (PR 323).
- Worker: `cca0d407ccf11c5b43c195186d8b6b532799090f` (PR 322).
- Public `/healthz`: HTTP 200, PostgreSQL, 530 migrations, web release identity matches Render.
- Public `/readyz`: HTTP 200, zero stale jobs, zero telemetry persistence failures, **six dead jobs**, `completeCostCoverage: false`.
- The explicitly dated December 5 Render error-log query returned no entries. Historical results include earlier worker ownership failures; absence of new logs does not prove the six dead jobs have been reviewed.
- The HTTP readiness predicate checks runnable stale work and telemetry persistence. It does not replace `operations/postgres-readiness.js` certification for restore, rollback, complete browser regressions, load, worker throughput, incidents and reconciliation.

Public response evidence is saved in `output/stockchief-production-readiness-20261205.json`. No job was retried, dismissed or deleted to alter a health indicator.

## Deferred functionality

New integrations, new industries as marketing campaigns, full accounting expansion, manufacturing/POS/commerce modules, speculative AI features and architecture specialization are P2. Existing completed functionality stays available under its current permissions and plan. PR 324 remains outside this candidate, including its unresolved performance threshold decision.

## Remaining launch gates and limitations

1. Complete the remote CI checks for the exact candidate. All local groups passed. The full customer click gate is a navigation check; transactional assertions in the business, warehouse and returns suites establish correctness separately.
2. Review the six production dead jobs through authorized operational access. Establish their workspace, job kind, failure cause and business impact before classifying or safely recovering them. Do not blindly replay consequential work.
3. Obtain fresh managed recovery/rollback evidence, exact-release deployed capacity and worker evidence, and the full operations certification report. The local successful restore is useful engineering evidence, but it is not a managed-production recovery rehearsal.
4. Confirm live subscription/account management under the existing approved provider configuration. Simulated billing tests do not prove a live funded charge/refund, and new real charges are not needed merely to exercise local acceptance.
5. Have a packaging or hardware prospect complete an uncoached import → receive → order → pick/fulfill walkthrough. Record friction and actual suitability. Repository tests cannot establish market validation.
6. Deploy only the final qualified commit using the existing production branch and web-first/worker rollout, then verify release IDs, page content, startup, health, readiness and operational reconciliation. Keep the previous release available for rollback; this change needs no database migration of its own.

## Final launch-readiness checklist

- [x] Shared product and flexible industry architecture preserved
- [x] Packaging/hardware positioning and shared vertical pages implemented
- [x] Standalone case/box/pallet receipts and individual sales reconcile quantities and cost
- [x] Partial fulfillment, cancellation and idempotent replay verified in new scenarios
- [x] Existing concurrency, tracked-stock, count, audit and local recovery regressions passed
- [x] 100,000-SKU report page performance passed unchanged two-second limits
- [x] No reported dependency vulnerabilities
- [x] Existing returns, transfers, onboarding and import/report/replenishment packs complete
- [x] Corrected full unit and HTTP integration regression complete
- [x] Full customer navigation sweep complete (362 pages, 2,735 link clicks)
- [ ] Remote CI checks complete for the exact candidate
- [x] Final public-copy screenshots and regression rerun complete
- [ ] Production dead jobs reviewed and impact resolved
- [ ] Managed recovery, rollback, deployed load and worker certification current
- [ ] Final candidate deployed and verified
- [ ] Independent prospective-customer walkthrough and go-live acceptance recorded

## Actions requiring owner involvement

The existing AWS `stockchief` session is expired (confirmed by `sts get-caller-identity` outside the sandbox). The owner approved sign-in. The initial browser authorization expired; a fresh `aws login --profile stockchief --region us-east-2` is running and awaiting browser completion. Provide or restore authorized operational access to review production-only failures and existing certification evidence; participate in any required MFA/provider consent personally. Arrange the independent prospective-customer walkthrough and decide whether its evidence supports taking paying customers. Any paid recovery resource or real transaction should be separately scoped before execution. No new infrastructure, checkout change or optional integration is required by this code candidate.

## Independent customer acceptance session

Use a designated test inventory and its existing authorized test account. Give the operator these business tasks without teaching click paths; record completion time, confusion, errors and any help required. Provider billing in the automated evidence is simulated; this session does not require a charge, supplier email or postage purchase.

| Business task | Expected business result |
| --- | --- |
| Import a small catalog using the operator’s usual spreadsheet format; review and approve it | Correct SKU identities and opening quantities; no changes before approval |
| Packaging example: configure one supplier case as 24 individual cartons, costing $1.25 each; prepare and approve an order for 10 cases | 240 individual cartons ordered; $300 goods cost; placement remains a separate authorized action |
| Record a physical delivery of 6 cases against that order | 144 on hand, 96 still incoming; recorded stock cost $180 |
| Create a pickup sale for 30 individual cartons at $2 each and reserve it | 144 on hand, 30 reserved, 114 available |
| Pick and fulfill 20 cartons, leaving the balance open | 124 on hand, 10 reserved, 114 available; fulfilled revenue $40, fulfilled cost $25 |
| Cancel the unfulfilled remainder | 124 on hand, zero reserved, 124 available; the already fulfilled sale remains recorded |
| Receive the final 4 cases | 220 on hand; recorded remaining stock cost $275 |
| Ask how many cartons are available and inspect the movement/report evidence | Answer agrees with the records; unsupported history or missing costs are disclosed |
| Print a product barcode label and use the actual warehouse scanner in a normal picking/count task | Label resolves to the correct SKU; rejected/mismatched scans make no stock change |
| Repeat the operator’s normal return, transfer and physical-count task | Correct custody, availability, cost and audit records; no duplicate effect on resubmission |

Hardware alternative: a box contains 100 fasteners costing $0.02 each. Order 5 boxes, receive 3, reserve 75 and fulfill 50. Expect 250 on hand, 25 reserved and 225 available, with $5 remaining recorded stock cost. Cancel the remainder and receive the final 2 boxes: 450 on hand, no reservations and $9 recorded stock cost. The initial receiving/reservation/fulfillment/cancellation arithmetic is covered by the new standalone acceptance tests; this human session validates actual operability and hardware use.

The owner should record a pass/fail for each task and attach the operator’s wording for each difficulty. A coached demonstration or the implementer’s own success does not satisfy independent acceptance.
