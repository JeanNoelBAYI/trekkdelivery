# Environments

Per AWS account, once: `cd bootstrap && terraform init && terraform apply -var bucket=<unique>-trekk-tfstate`,
then put the bucket name in `staging.backend.hcl` and `production.backend.hcl`.

Per environment (staging first):
```
terraform init -backend-config=envs/staging.backend.hcl
terraform apply -var-file=envs/staging.tfvars \
  -var domain=trekk.delivery -var hosted_zone_id=Z0123456789 -var alarm_email=ops@example.com
```
The first apply creates the infrastructure with no images yet (services wait); the deploy workflow then builds,
migrates and rolls out. Full procedure: docs/runbooks/first-deploy.md.
