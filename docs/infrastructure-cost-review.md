# Infrastructure cost evidence

The private Owner console provides `/commercial-admin/infrastructure-cost-review`.
It saves an immutable draft before verification. A fresh Owner MFA session and
explicit confirmation of the saved evidence hash are required for verification.
Saving a draft does not clear a warning. Verification only resolves the
infrastructure warning; it preserves checkout switches, economics/readiness
approval records, plan prices, customer allowances and customer invoices. If
this is the final blocker and the existing checkout approvals are enabled,
paid checkout can resume. Complete the current-release readiness review before
verifying the evidence; the confirmation explicitly includes that consequence.

Use real provider billing/usage reports and the active service inventory.
Provider estimates remain labelled `PROVIDER_ESTIMATE`; they are not imported
into the provider invoice ledger. Credits and refunds must be excluded when
identifying gross service costs. Shared/idle overhead is not assigned to tenants.
The existing broad `completeCostCoverage`/tenant-profitability flag stays false.

Evidence shape:

```json
{
  "currency": "USD",
  "observedAt": "<resource inventory observation ISO timestamp>",
  "validUntil": "<review expiry ISO timestamp>",
  "inventoryReference": "<dated complete resource/service inventory reference>",
  "sources": [{
    "id": "<source identity>",
    "provider": "<provider>",
    "scope": "<project or workspace identity>",
    "classification": "PROVIDER_ESTIMATE",
    "currency": "USD",
    "amountMinor": "<replace with actual non-negative integer cents>",
    "periodStart": "<inclusive ISO timestamp>",
    "periodEnd": "<exclusive ISO timestamp>",
    "observedAt": "<report observation ISO timestamp>",
    "evidenceReference": "<source reference>",
    "evidenceSha256": "<SHA-256 of retained evidence>",
    "primary": true,
    "grossBeforeCredits": true,
    "lines": [{"id": "<line identity>", "description": "<source line>", "amountMinor": "<actual integer cents>"}]
  }],
  "resources": [{"id": "<actual resource identity>", "provider": "<provider>", "sourceIds": ["<source identity>"]}],
  "coverage": [{
    "category": "hosting",
    "treatment": "COVERED",
    "sourceIds": ["<source identity>"],
    "rateReference": "<dated verified prices or contract>",
    "usageReference": "<measured quantities/provider charges>"
  }],
  "differences": [{"description": "<unresolved reconciliation>", "amountMinor": "<actual integer cents>"}]
}
```

This is a shape, not submittable evidence. Replace placeholders from source
records. Cover all eight categories: hosting, database, storage, backups, network,
builds, workspace and other. `NOT_USED` requires an explicit dated finding and a
source; it must not be inferred from a rounded zero or a missing report.

Source lines must total exactly to the source amount. Only one primary source
per provider/scope is allowed; comparison sources remain separately visible.
Conflicting totals for the same provider/scope/period and all explicitly reported
differences prevent verification. All observed web/worker resources from the last
24 hours must be covered, with a primary source for each resource provider.

Inventory and source observations must be within48hours when verified. Choose a
validity period of at most35days for one billing cycle. Approved observations are
checked against their verification time, so a valid review does not unexpectedly
expire every48hours. Checkout rechecks the chosen expiry, newly observed resources
and missing rates. Expired verified evidence closes
checkout even if its previous warning was resolved. Other release blockers remain
enforced independently.

The application validates the saved evidence and source arithmetic. It does not
authenticate a provider invoice or prove an exhaustive audit of every future
execution path. An Owner remains responsible for reviewing the referenced facts.
