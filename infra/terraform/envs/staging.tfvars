env                      = "staging"
az_count                 = 2
single_nat_gateway       = true
db_instance_class        = "db.t4g.medium"
db_multi_az              = false
db_allocated_storage_gb  = 50
db_backup_retention_days = 7
redis_node_type          = "cache.t4g.small"
redis_replicas           = 0
api_min_tasks            = 1
api_max_tasks            = 8 # room for the Phase 9 full-peak load rerun
web_min_tasks            = 1
paystack_live_allowed    = false
# Set per account: domain, hosted_zone_id, alarm_email (see envs/README.md)
