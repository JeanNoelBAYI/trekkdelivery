# Backup and restore

## What is backed up
| Data | Backup | Kept |
|---|---|---|
| Postgres (everything: orders, ledger, users) | RDS automated backups with point-in-time recovery (any second in the window) | 7 days staging, 14 days production |
| Postgres, disaster copy | Automated backups replicated to eu-west-1 (production) | 14 days |
| Uploads (S3) | Versioning: every overwritten or deleted file is kept | Until deleted by lifecycle |
| Redis | Daily snapshot (only rate limits and transient state: losing it is harmless) | 3 days |
| Secrets | Secrets Manager versions; 30-day recovery window on deletion | — |

Targets: **at most 5 minutes of data lost** (point-in-time recovery), **back in service within 2 hours**.

## Restore the database to a point in time
Use for: data destroyed by a bug or a mistaken action. The current database is **not** overwritten: you restore a copy, check it, then switch.

1. Stop the damage spreading: scale the worker to 0 (no dispatch or notifications), and if needed suspend the affected company from the Platform console (its customers, stores and riders are refused until it is reactivated).
2. Choose the moment just before the damage (audit log `audit_logs.at`, application logs).
3. Restore a copy:
   ```
   aws rds restore-db-instance-to-point-in-time \
     --source-db-instance-identifier trekk-production \
     --target-db-instance-identifier trekk-production-restore-<date> \
     --restore-time 2027-03-01T10:14:00Z \
     --db-subnet-group-name trekk-production --vpc-security-group-ids <data sg> \
     --db-parameter-group-name trekk-production-pg16 --multi-az
   ```
4. Check the copy (connect from an ECS exec session): the damaged rows are present and the ledger balances (queries in `scripts/ops/restore-drill.sh`).
5. Switch: either copy the lost rows back into the live database (small, targeted damage: preferred, no downtime), or point the services at the restored instance (`DB_HOST` in the task definitions through Terraform: `terraform import` / rename, then deploy). Rename instances only in a maintenance window.
6. Record it ([incident-response.md](incident-response.md)).

## Quarterly restore drill (required)
A backup that has never been restored is not a backup.
1. Restore staging (or a production copy, kept inside the production account) to a point in time 1 hour ago, as above.
2. Run the checks of `scripts/ops/restore-drill.sh` against both (row counts, ledger totals, every account balance, row-level security).
3. Note the time taken in PROGRESS.md (target: under 2 hours from decision to verified copy). Delete the restored instance.

Local rehearsal of the same checks (dump, restore into a new database, compare): `bash scripts/ops/restore-drill.sh`. Last run 2026-12-03: identical row counts, ledger balanced (NGN 25,983,682 kobo each side), every account balance identical, row-level security intact; dump and restore of a 10 MB database in 12 s.

## Lost region (eu-west-2 unavailable for hours)
Restore the latest replicated backup in eu-west-1, apply Terraform with `region=eu-west-1` (new VPC, services) and move DNS. Expect several hours of downtime; warn the companies (tenants) so they can tell their customers. Practice once a year.
