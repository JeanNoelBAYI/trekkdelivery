# Alarms go to one SNS topic, emailed to the on-call address (confirm the subscription email once).
resource "aws_sns_topic" "alarms" {
  name              = "${local.name}-alarms"
  kms_master_key_id = aws_kms_key.main.id
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

locals {
  alb_dim = { LoadBalancer = aws_lb.main.arn_suffix }
  alarms = {
    # name                       = [namespace, metric, statistic, threshold, comparison, dimensions, periods, description]
    "api-5xx"         = ["AWS/ApplicationELB", "HTTPCode_Target_5XX_Count", "Sum", 25, "GreaterThanThreshold", merge(local.alb_dim, { TargetGroup = aws_lb_target_group.api.arn_suffix }), 2, "API errors (5xx) above 25 a minute"]
    "api-latency-p95" = ["AWS/ApplicationELB", "TargetResponseTime", "p95", 1.5, "GreaterThanThreshold", merge(local.alb_dim, { TargetGroup = aws_lb_target_group.api.arn_suffix }), 5, "API p95 response time above 1.5 s for 5 minutes"]
    "api-unhealthy"   = ["AWS/ApplicationELB", "UnHealthyHostCount", "Maximum", 0, "GreaterThanThreshold", merge(local.alb_dim, { TargetGroup = aws_lb_target_group.api.arn_suffix }), 3, "An API task failed its readiness check"]
    "web-unhealthy"   = ["AWS/ApplicationELB", "UnHealthyHostCount", "Maximum", 0, "GreaterThanThreshold", merge(local.alb_dim, { TargetGroup = aws_lb_target_group.web.arn_suffix }), 3, "A web task failed its health check"]
    "api-cpu"         = ["AWS/ECS", "CPUUtilization", "Average", 85, "GreaterThanThreshold", { ClusterName = aws_ecs_cluster.main.name, ServiceName = "api" }, 5, "API CPU above 85% even after autoscaling"]
    "worker-running"  = ["ECS/ContainerInsights", "RunningTaskCount", "Minimum", 1, "LessThanThreshold", { ClusterName = aws_ecs_cluster.main.name, ServiceName = "worker" }, 3, "No dispatch/notification worker running"]
    "db-cpu"          = ["AWS/RDS", "CPUUtilization", "Average", 80, "GreaterThanThreshold", { DBInstanceIdentifier = aws_db_instance.main.identifier }, 5, "Database CPU above 80%"]
    "db-free-storage" = ["AWS/RDS", "FreeStorageSpace", "Minimum", 10737418240, "LessThanThreshold", { DBInstanceIdentifier = aws_db_instance.main.identifier }, 1, "Database free storage below 10 GB"]
    "db-connections"  = ["AWS/RDS", "DatabaseConnections", "Maximum", 300, "GreaterThanThreshold", { DBInstanceIdentifier = aws_db_instance.main.identifier }, 3, "Database connections near the limit"]
    "redis-memory"    = ["AWS/ElastiCache", "DatabaseMemoryUsagePercentage", "Maximum", 80, "GreaterThanThreshold", { ReplicationGroupId = aws_elasticache_replication_group.main.id }, 3, "Redis memory above 80%"]
    "waf-blocked"     = ["AWS/WAFV2", "BlockedRequests", "Sum", 2000, "GreaterThanThreshold", { WebACL = aws_wafv2_web_acl.main.name, Region = var.region, Rule = "ALL" }, 1, "WAF blocking many requests (attack, or a rule hurting real users)"]
    "api-busy"        = ["Trekk/${var.env}", "Busy503", "Sum", 50, "GreaterThanThreshold", {}, 2, "API answering 503 BUSY: database pool saturated"]
  }
}

resource "aws_cloudwatch_metric_alarm" "a" {
  for_each            = local.alarms
  alarm_name          = "${local.name}-${each.key}"
  namespace           = each.value[0]
  metric_name         = each.value[1]
  statistic           = startswith(each.value[2], "p") ? null : each.value[2]
  extended_statistic  = startswith(each.value[2], "p") ? each.value[2] : null
  threshold           = each.value[3]
  comparison_operator = each.value[4]
  dimensions          = each.value[5]
  evaluation_periods  = each.value[6]
  alarm_description   = each.value[7]
  period              = 60
  treat_missing_data  = each.key == "worker-running" ? "breaching" : "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

# The API logs one warning line per saturated request ("busy: ..."): count them as a metric.
resource "aws_cloudwatch_log_metric_filter" "busy" {
  name           = "${local.name}-busy"
  log_group_name = aws_cloudwatch_log_group.svc["api"].name
  pattern        = "\"busy:\""
  metric_transformation {
    name      = "Busy503"
    namespace = "Trekk/${var.env}"
    value     = "1"
  }
}

# Unhandled errors (stack traces) in API or worker logs.
resource "aws_cloudwatch_log_metric_filter" "errors" {
  for_each       = toset(["api", "worker"])
  name           = "${local.name}-${each.key}-errors"
  log_group_name = aws_cloudwatch_log_group.svc[each.key].name
  pattern        = "{ $.level = \"error\" }"
  metric_transformation {
    name      = "Errors-${each.key}"
    namespace = "Trekk/${var.env}"
    value     = "1"
  }
}

resource "aws_cloudwatch_metric_alarm" "errors" {
  for_each            = aws_cloudwatch_log_metric_filter.errors
  alarm_name          = "${local.name}-${each.key}-logged-errors"
  namespace           = "Trekk/${var.env}"
  metric_name         = each.value.metric_transformation[0].name
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_description   = "More than 10 unhandled errors in 5 minutes"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}
