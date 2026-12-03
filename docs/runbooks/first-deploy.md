# First deploy (new AWS account)

Time: about 2 hours, most of it waiting for the database and certificates. Do **staging first**, then production.

## Before you start
- An AWS account (ideally two: staging and production, under AWS Organizations), with IAM Identity Center access.
- The domain (for example `trekk.delivery`) as a Route 53 hosted zone; note its zone id.
- Terraform 1.6+ and the AWS CLI v2 on your machine (or run them in Docker, as CI does).
- An email address for alarms.

## 1. State bucket (once per account)
```
cd infra/terraform/bootstrap
terraform init
terraform apply -var bucket=<company>-trekk-tfstate
```
Put the bucket name in `infra/terraform/envs/staging.backend.hcl` and `production.backend.hcl` and commit.

## 2. Infrastructure
```
cd infra/terraform
terraform init -backend-config=envs/staging.backend.hcl
terraform plan  -var-file=envs/staging.tfvars -var domain=trekk.delivery -var hosted_zone_id=Z... -var alarm_email=ops@... -out staging.tfplan
terraform apply staging.tfplan
```
Read the plan before applying: it must only create resources. Confirm the SNS email that arrives ("AWS Notification - Subscription Confirmation").

The services start with no image yet (tag `bootstrap`): that is expected until step 4.

## 3. Secrets and GitHub
1. Add the provider keys to the secret `trekk/staging/app` ([secrets.md](secrets.md)). At minimum: `SMTP_URL`, `TERMII_API_KEY`, `TERMII_SENDER_ID`, `GOOGLE_MAPS_SERVER_KEY`, `DOJAH_APP_ID`, `DOJAH_SECRET_KEY`.
2. In GitHub → Settings → Environments, create `staging` (and later `production` with **required reviewers**). Add the variables, from `terraform output`:
   - `AWS_DEPLOY_ROLE_ARN` = `deploy_role_arn`
   - `ECR_API` = `ecr_api`, `ECR_WEB` = `ecr_web`
   - `API_URL` = `api_url`, `APP_URL` = `app_url`

## 4. First release
Push to `main` (or re-run the latest CI). The Deploy workflow builds the images, runs the migrations, rolls out api/worker/web and smoke-tests `/v1/health/ready`. Watch it in GitHub Actions.

## 5. Platform owner and first company
The database is empty. Invite the first platform owner with a one-off task (same image, command override):
```
aws ecs run-task --cluster trekk-staging --launch-type FARGATE --task-definition trekk-staging-api \
  --network-configuration 'awsvpcConfiguration={subnets=[<private subnet ids>],securityGroups=[<tasks sg>]}' \
  --overrides '{"containerOverrides":[{"name":"api","command":["node","dist/main.js","create-platform-owner","you@company.com","Your Name"]}]}'
```
(subnets and security group: `terraform output migrate_network`). The invitation is emailed; the link is also in the task's log (`/trekk/staging/api`), shown once. Accept it, sign in at `https://app.<host>/staff/sign-in?tenant=platform`, set up the authenticator, and create the first company from the Platform console ([tenant-go-live.md](tenant-go-live.md)).

## 6. Checks before anyone uses it
- `https://api.<host>/v1/health/ready` → `{"status":"ready"}`.
- Staff sign-in, invitation email received, password reset email received.
- Paystack test payment end to end; webhook URL set in Paystack (**Test** webhook field) to `https://api.<host>/v1/webhooks/paystack/<company>`.
- A test text message from Setup.
- Alarms: stop the worker service once (desired count 0) and check the "no worker" alarm email arrives; restore it.
- Restore drill on staging ([backup-restore.md](backup-restore.md)).
- Full-peak load test on staging from a separate machine (`scripts/load`, Phase 9 report).
- External penetration test on staging.

Production: repeat 2–4 with `envs/production.tfvars` and `envs/production.backend.hcl`; releases go out by tagging (`git tag v1.0.0 && git push --tags`) and approving in GitHub.
