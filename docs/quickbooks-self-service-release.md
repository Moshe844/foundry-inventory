# QuickBooks customer authorization

The customer authorization and accounting read/sync path is implemented, but public enrollment remains disabled until Intuit approval is recorded. Configuring OAuth credentials alone does not enable it.

After approval for the exact production Intuit application, deployment configuration must explicitly set both:

- `STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_CLIENT_ID` to that reviewed application's configured `QUICKBOOKS_CLIENT_ID`.
- `STOCKCHIEF_QUICKBOOKS_SELF_SERVICE_APPROVED=1`.

Production runtime, production QuickBooks environment, configured credentials, an eligible active subscription and current owner authorization are also required. These settings are deployment approval records, not replacements for Intuit's assessment or payment/PCI evidence. This release does not set them in production.

OAuth verifies the company identity before saving credentials. The saved customer qualification is bound to the application, workspace, provider company and authorizing owner. Existing grants survive a failed/revoked authorization. Enrollment can be paused by clearing the approval flag while preserving previously qualified accounting reads. Posting still requires its existing entitlement, authority selection, mapping and approval controls.

Validation covers Starter/Growth/Pro private qualification, a customer outside every private allowlist, verified OAuth completion, shadow comparison, unchanged subscriptions, company-bound evidence, enrollment pause and preservation of existing grants. Provider responses and costs in these tests are isolated fixtures; they do not establish live Intuit approval.
