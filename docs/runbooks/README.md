# Runbooks

Operating Trekk Delivery on AWS (eu-west-2). Each runbook is a procedure to follow step by step.

| Runbook | When |
|---|---|
| [first-deploy.md](first-deploy.md) | Setting up staging or production in a new AWS account |
| [deploy-and-rollback.md](deploy-and-rollback.md) | Every release; undoing a bad one |
| [secrets.md](secrets.md) | Adding provider keys, rotating secrets |
| [backup-restore.md](backup-restore.md) | Restoring the database; the quarterly restore drill |
| [incident-response.md](incident-response.md) | An alarm fired, or customers report a problem |
| [tenant-go-live.md](tenant-go-live.md) | Taking a company (the pilot: Jino Express) live |

Contacts and access: the AWS account owner holds the root credentials (MFA, locked away); day-to-day access is through IAM Identity Center. Alarms go to the address in `alarm_email`.
