# Industry dashboard implementation — December 6, 2026

The previous release changed marketing without substantially changing the logged-in dashboard. This change adds an explicit, persistent industry profile to the customer's actual daily workspace.

Owners choose Packaging wholesale, Hardware & industrial supply, or Other wholesale & distribution. The selection is available on Home, during inventory setup and in General settings. Existing businesses start unselected rather than having an industry invented for them. Each inventory can have its own profile.

Home shows a prominent industry title, contextual catalog and receiving language, and direct shortcuts to existing catalog, receiving, fulfillment and replenishment workflows. Shortcuts follow the member's permissions. Existing figures, approval queues, AI controls and business operations remain in place. The shared inventory engine and flexible architecture are unchanged.

The additive migration `558-wholesale-industry-profile.sql` adds one nullable column to the existing company-profile table. Saves check the current workspace membership and owner role, require CSRF protection and the current revision, share the company-details transaction lock, and record an audit event. Profile changes update only the selected industry; invoice names, addresses, stock, costs, permissions and subscription terms are preserved. Concurrent company/industry edits require a reload rather than overwriting newer details.

## Validation

- New PostgreSQL/browser acceptance checks saved profile changes, separate tenant state, rejected cross-tenant actors, invalid selections, missing CSRF, stale/concurrent edits, retained company details, and unchanged stock/journal records.
- The browser uses a disposable local database and headless Chromium. It checks both 1440px and 390px layouts, visible contextual headings, real workflow destinations, industry changes through the form, and persistence after reload. Screenshots are retained in `data/wholesale-dashboard-20261206`.
- Existing Home and Settings-integrity regressions passed.
- Existing onboarding passed in Chromium and Firefox at desktop and phone widths, preserving upload preview and source selection.
- Existing company/invoice PDF, print and email regression passed.
- Approved-price presentation and pricing-calculator unit groups passed all 10 checks.
- New industry acceptance is included in the existing wholesale CI step and full browser certification suite.

Initial test-only failures (HTML CSRF errors redirect rather than returning the JSON status; a test import path) were corrected. Browser testing also found the industry selector's accessible name included its help text; the component now explicitly separates its label and description. Visual inspection found a global style reducing the industry heading; the scoped heading style and a browser assertion now preserve its prominence.

## Pricing is a separate commercial decision

The same branch prepares a review-only $149/$349/$699 wholesale offer, annual prices and included capacity/AI allowances. `node scripts/review-wholesale-pricing.js` generates its HTML preview and 18 cost scenarios. It is not imported by the active catalog or billing. The existing checkout prices and subscription snapshots are unchanged. See `wholesale-pricing-proposal-2026-12-06.md` for the recommendation and activation boundary.

Deployment status: implementation and local qualification completed; production deployment is not claimed by this document. The live production release remains separately recorded until a verified rollout occurs.
