terraform {
  required_version = ">= 1.6"
  required_providers {
    aws    = { source = "hashicorp/aws", version = "~> 5.70" }
    random = { source = "hashicorp/random", version = "~> 3.6" }
  }
  # State in S3 with locking (created once by ./bootstrap). Per environment:
  #   terraform init -backend-config=envs/staging.backend.hcl
  backend "s3" {}
}

provider "aws" {
  region = var.region
  default_tags {
    tags = { Project = "trekk-delivery", Environment = var.env, ManagedBy = "terraform" }
  }
}

# CloudFront and WAF for CloudFront certificates must live in us-east-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags {
    tags = { Project = "trekk-delivery", Environment = var.env, ManagedBy = "terraform" }
  }
}

# Disaster-recovery copies of database backups (production).
provider "aws" {
  alias  = "dr"
  region = "eu-west-1"
  default_tags {
    tags = { Project = "trekk-delivery", Environment = var.env, ManagedBy = "terraform" }
  }
}
