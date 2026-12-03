variable "env" {
  description = "staging or production"
  type        = string
  validation {
    condition     = contains(["staging", "production"], var.env)
    error_message = "env must be staging or production."
  }
}

variable "region" {
  description = "AWS region (decision Q7: London)"
  type        = string
  default     = "eu-west-2"
}

variable "domain" {
  description = "Platform domain in Route 53, e.g. trekk.delivery. Staging uses staging.<domain>."
  type        = string
}

variable "hosted_zone_id" {
  description = "Route 53 hosted zone id for var.domain"
  type        = string
}

variable "alarm_email" {
  description = "Where CloudWatch alarms are emailed (confirm the SNS subscription once)"
  type        = string
}

variable "github_repository" {
  description = "owner/name of the repository allowed to deploy through GitHub OIDC"
  type        = string
  default     = "JeanNoelBAYI/trekkdelivery"
}

variable "image_tag" {
  description = "Container image tag to run (the git SHA, set by the deploy workflow)"
  type        = string
  default     = "bootstrap"
}

variable "az_count" {
  description = "Availability zones used (3 in production, 2 in staging)"
  type        = number
  default     = 2
}

variable "single_nat_gateway" {
  description = "One NAT gateway for all zones (cheaper; staging only)"
  type        = bool
  default     = true
}

# ── Database ──
variable "db_instance_class" {
  type    = string
  default = "db.t4g.medium"
}
variable "db_multi_az" {
  type    = bool
  default = false
}
variable "db_allocated_storage_gb" {
  type    = number
  default = 50
}
variable "db_backup_retention_days" {
  description = "Point-in-time recovery window"
  type        = number
  default     = 7
}

# ── Redis ──
variable "redis_node_type" {
  type    = string
  default = "cache.t4g.small"
}
variable "redis_replicas" {
  description = "Read replicas (1+ enables automatic failover across zones)"
  type        = number
  default     = 0
}

# ── Services (Fargate) ──
variable "api_cpu" {
  type    = number
  default = 1024
}
variable "api_memory" {
  type    = number
  default = 2048
}
variable "api_min_tasks" {
  type    = number
  default = 1
}
variable "api_max_tasks" {
  description = "Phase 9 projection: 6-8 one-vCPU tasks at 50k orders/day peak"
  type        = number
  default     = 2
}
variable "web_min_tasks" {
  type    = number
  default = 1
}
variable "db_pool_max" {
  description = "Connections per API/worker task (tasks x pool must stay under the instance max_connections)"
  type        = number
  default     = 20
}
variable "paystack_live_allowed" {
  description = "Accept Paystack live keys (production only)"
  type        = bool
  default     = false
}

variable "web_tenant_slug" {
  description = "Tenant served by this web deployment (customer web and store portal); consoles choose the tenant at sign-in"
  type        = string
  default     = "jino-express"
}

variable "create_github_oidc_provider" {
  description = "Create the account-wide GitHub OIDC provider (true for the first environment applied in an account)"
  type        = bool
  default     = true
}
