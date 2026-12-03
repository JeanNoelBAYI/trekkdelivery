# terraform init -backend-config=envs/production.backend.hcl  (bucket and table come from ./bootstrap)
bucket         = "REPLACE-trekk-tfstate"
key            = "production/terraform.tfstate"
region         = "eu-west-2"
dynamodb_table = "trekk-tfstate-lock"
encrypt        = true
