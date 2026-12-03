# terraform init -backend-config=envs/staging.backend.hcl  (bucket and table come from ./bootstrap)
bucket         = "REPLACE-trekk-tfstate"
key            = "staging/terraform.tfstate"
region         = "eu-west-2"
dynamodb_table = "trekk-tfstate-lock"
encrypt        = true
