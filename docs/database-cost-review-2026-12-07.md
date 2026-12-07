# StockChief database cost review — December 7, 2026

Read-only measurements identified a modest compute saving. The owner then explicitly approved a controlled resize; execution results are below. No records, storage allocations or network rules were changed.

## Measured state

Ohio RDS PostgreSQL 17.11, `stockchief-qualification-postgres`, uses Single-AZ `db.m7g.large` (2 vCPU, 8 GiB), 100 GiB gp3, seven-day backups and deletion protection. No instance modifications were pending. The latest recoverable time was 13:49:52 UTC at the 13:53 UTC measurement.

CloudWatch returned all 168 hourly samples over November 30–December 7: CPU average 13.99%, highest hourly average 64.72%, highest observed CPU peak 95.73%, minimum freeable memory 4,290,117,632 bytes, peak connections 28. Historical minimum free disk was 4,450,996,224 bytes. The last six hours of five-minute readings show roughly 41.5 GiB free disk and 4.6 GiB freeable memory; current CPU averaged 6.99% in the latest interval. Historical peaks include qualification activity and do not predict future paid-customer capacity.

Production SQL reports 43,169,912,499 bytes for `stockchief` (~40.2 GiB), 14,636,889,779 for `stockchief_qualification` (~13.6 GiB), and 109,844,147 for `stockchief_rehearsal` (~0.10 GiB). Only `stockchief` and the AWS internal database had active connections during the observation. No retained replication slots were present.

The synthetic `live-150k-20261129b` workspace contains 50,000 SKUs and 1,050,000 movements. Its import rows number 1,100,000; `live-1m-20261130` has 1,000,000 import rows, and the customer-readiness test workspace has 1,600,006 import rows. These are identifiable cleanup candidates, not permission to delete them. Customer/demo records, completed integration qualifications and their evidence must be preserved. Deleting rows alone does not reduce allocated-storage billing or necessarily return table/index space to the filesystem.

## Verified price comparison

AWS's December 2 regional price list was retrieved on December 7 for PostgreSQL Single-AZ instance usage in Ohio. Estimates use 730 hours/month; exclude tax, discounts, credits, networking, backup overages, KMS, Secrets Manager and any burst CPU charges.

| Option | CPU / memory | Compute per month | Compute saving |
| --- | --- | --- | --- |
| Current db.m7g.large | 2 / 8 GiB | $122.64 | — |
| Proposed db.t4g.large | 2 / 8 GiB | $94.17 | $28.47 |
| Further reduction db.t4g.medium | 2 / 4 GiB | $47.45 | $75.19 |

The proposed large keeps memory capacity but changes to burstable, older-generation compute. T4g Unlimited can incur CPU credit charges, so this saving is not guaranteed under sustained load. Four GiB has not been qualified for current production/maximum-plan workloads; it is not the immediate recommendation. At the previously verified gp3 rate of $0.115/GiB-month, 100 GiB costs $11.50/month. Even 100→20 GiB would save only $9.20/month before migration overhead.

Cost Explorer for December 1–7 UTC, unblended costs excluding credits, displayed $29.52 total posted estimated AWS charges, including $28.24 RDS. This is month-to-date account spending, not a full invoice, per-customer allocation or complete StockChief cost. Render, AI providers and support are additional.

## Concrete proposed change and verification

With owner approval for a brief production outage, change only the existing instance class from `db.m7g.large` to `db.t4g.large`. Keep storage, backups, encryption, endpoint, credentials, network rules and deletion protection. Confirm the target is orderable and no conflicting operation or business job is running. Record preflight instance, queue and application health. AWS documents downtime for a class change; no exact outage duration is guaranteed.

After the instance returns to available, verify the class, PostgreSQL connection/recovery, web and worker health, inventory reads and zero dead/stale jobs. Check memory, CPU/credit metrics and errors. If service or performance regresses, restore `db.m7g.large` (a second maintenance interruption). No new replica, backup copy or additional paid resource is authorized by this proposal.

Keep 100 GiB storage while launching. A later archive/cleanup proposal must identify exact synthetic databases/workspaces, preserve recoverable evidence, check dependencies and obtain deletion approval. Reclaiming and moving to a smaller disk is a separate migration/cutover; AWS cannot shrink this disk by editing its allocated-storage field. PostgreSQL Blue/Green supports storage reduction with at least 20% free space above the used amount, but adds migration work and temporary cost. It is deferred.

## Approved execution result

The owner approved the controlled resize in chat. Preflight confirmed the exact Ohio/account instance, target availability, healthy application readiness, zero dead/stale jobs, current recoverability and no active import/assistant jobs. One routine autopilot evaluation was running. `ModifyDBInstance` requested only the class change at 14:06:59 UTC. AWS reported `available` on `db.t4g.large` with no pending changes at 14:12:36 UTC. Storage remained 100 GiB, its maximum remained 100, encryption/deletion protection stayed enabled and seven-day backups remained configured.

Application readiness was intermittently unavailable during maintenance, including subsequent service restarts. The first observed failing sample was 14:09:12 UTC; a first passing sample at 14:10:24 was followed by additional failures, last observed at 14:13:42. Do not report only the first 72-second interval as the total outage. The retained ten-second sample log documents the observation window and does not establish the precise first/last failed customer request.

At 14:15:26 UTC, a fresh production SQL connection confirmed primary operation (not recovery), 50,099 SKUs and eight workspaces, and read existing inventory products. Since 14:12:30, the worker completed 182 jobs across reconciliation, mailbox checks, catalog sync, evaluations and other existing handlers. No dead jobs or expired running leases were found. All six live pricing/detail/comparison routes passed, 642 comparison cells rendered, the original pricing stylesheet hash matched, and web/readiness checks passed with zero dead/stale jobs. The application release was unchanged (`9d28b2c0fd94ebf479d6881b25a56fb9adf6b928`, 532 migrations).

Initial post-restart memory remained about 4.6 GiB freeable. Warm-up CPU samples vary and early credit metrics are incomplete; sustained savings and maximum customer capacity are not certified by this maintenance check. The estimated compute saving remains $28.47/month before any T4g surplus-credit charges. No new backup copy or database resource was created. Rollback remains available if subsequent checks show regression.

Sources: [AWS regional price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonRDS/current/us-east-2/index.json), [instance modification settings](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/USER_ModifyInstance.Settings.html), [T4g burst credits](https://aws.amazon.com/rds/instance-types/), [Blue/Green creation and storage reduction](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/blue-green-deployments-creating.html).

Private receipts are in `data/database-cost-review-20261207/{utilization,recent,prices}.json` and `data/launch-validation-20261207/aws-cost-explorer.json`. No credentials are included in these receipts.
