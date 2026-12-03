# ── Container registry ──
resource "aws_ecr_repository" "repo" {
  for_each             = toset(["api", "web"])
  name                 = "trekk/${each.key}"
  image_tag_mutability = "IMMUTABLE"
  image_scanning_configuration { scan_on_push = true }
  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.main.arn
  }
}

resource "aws_ecr_lifecycle_policy" "repo" {
  for_each   = aws_ecr_repository.repo
  repository = each.value.name
  policy = jsonencode({ rules = [{
    rulePriority = 1, description = "Keep the last 30 images",
    selection    = { tagStatus = "any", countType = "imageCountMoreThan", countNumber = 30 },
    action       = { type = "expire" }
  }] })
}

# ── Cluster, logs, service discovery (web → api inside the VPC) ──
resource "aws_ecs_cluster" "main" {
  name = local.name
  setting {
    name  = "containerInsights"
    value = "enabled"
  }
  service_connect_defaults { namespace = aws_service_discovery_http_namespace.main.arn }
}

resource "aws_service_discovery_http_namespace" "main" {
  name = "${local.name}.local"
}

resource "aws_cloudwatch_log_group" "svc" {
  for_each          = toset(["api", "worker", "web", "migrate"])
  name              = "/trekk/${var.env}/${each.key}"
  retention_in_days = var.env == "production" ? 90 : 30
  kms_key_id        = aws_kms_key.main.arn
}

# ── IAM: execution role (pull image, read secrets) and task role (what the app itself may do) ──
data "aws_iam_policy_document" "ecs_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "execution" {
  name               = "${local.name}-ecs-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy_attachment" "execution" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  role = aws_iam_role.execution.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue"], Resource = [aws_secretsmanager_secret.app.arn, aws_db_instance.main.master_user_secret[0].secret_arn] },
      { Effect = "Allow", Action = ["kms:Decrypt"], Resource = [aws_kms_key.main.arn] },
    ]
  })
}

resource "aws_iam_role" "task" {
  name               = "${local.name}-ecs-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_assume.json
}

resource "aws_iam_role_policy" "task" {
  role = aws_iam_role.task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = ["${aws_s3_bucket.uploads.arn}/*"] },
      { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = [aws_kms_key.main.arn] },
    ]
  })
}

# ── Task definitions ──
locals {
  image_api     = "${aws_ecr_repository.repo["api"].repository_url}:api-${var.image_tag}"
  image_migrate = "${aws_ecr_repository.repo["api"].repository_url}:migrate-${var.image_tag}"
  image_web     = "${aws_ecr_repository.repo["web"].repository_url}:web-${var.image_tag}"
  node_env      = var.env == "production" ? "production" : "staging"
  app_secret    = aws_secretsmanager_secret.app.arn
  db_secret     = aws_db_instance.main.master_user_secret[0].secret_arn

  # Connection settings in parts: the API builds DATABASE_URL / REDIS_URL from them (config/env.ts), so no
  # password ever sits in a plain environment variable or the task definition.
  shared_env = [
    { name = "NODE_ENV", value = local.node_env },
    { name = "DB_HOST", value = aws_db_instance.main.address },
    { name = "DB_NAME", value = "trekk" },
    { name = "DB_SSLMODE", value = "verify-full" },
    { name = "REDIS_HOST", value = aws_elasticache_replication_group.main.primary_endpoint_address },
    { name = "DB_POOL_MAX", value = tostring(var.db_pool_max) },
    { name = "WEB_BASE_URL", value = "https://${local.app_fq}" },
    { name = "EMAIL_FROM", value = "no-reply@${var.domain}" },
    { name = "SHARED_API_HOSTS", value = local.api_fq },
    { name = "MAPS_PROVIDER", value = "google" },
    { name = "SMS_PROVIDER", value = "termii" },
    { name = "KYC_PROVIDER", value = "dojah" },
    { name = "PUSH_PROVIDER", value = "expo" },
    { name = "PAYSTACK_LIVE_ALLOWED", value = tostring(var.paystack_live_allowed) },
    { name = "DRAIN_SECONDS", value = "15" },
  ]
  shared_secrets = concat(
    [for k in ["JWT_ACCESS_SECRET", "JWT_REFRESH_SECRET", "HASH_PEPPER", "DATA_ENCRYPTION_KEY", "SMTP_URL", "TERMII_API_KEY", "TERMII_SENDER_ID", "DOJAH_APP_ID", "DOJAH_SECRET_KEY", "GOOGLE_MAPS_SERVER_KEY", "EXPO_ACCESS_TOKEN"] :
    { name = k, valueFrom = "${local.app_secret}:${k}::" }],
    [
      { name = "REDIS_AUTH_TOKEN", valueFrom = "${local.app_secret}:REDIS_AUTH_TOKEN::" },
      { name = "DB_USER", valueFrom = "${local.db_secret}:username::" },
      { name = "DB_PASSWORD", valueFrom = "${local.db_secret}:password::" },
    ],
  )
  log = { for k, g in aws_cloudwatch_log_group.svc : k => {
    logDriver = "awslogs"
    options   = { "awslogs-group" = g.name, "awslogs-region" = var.region, "awslogs-stream-prefix" = k }
  } }
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${local.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.api_cpu
  memory                   = var.api_memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "X86_64"
  }
  container_definitions = jsonencode([{
    name                   = "api"
    image                  = local.image_api
    essential              = true
    readonlyRootFilesystem = true
    portMappings           = [{ name = "api", containerPort = 3000, protocol = "tcp", appProtocol = "http" }]
    environment            = concat(local.shared_env, [{ name = "ROLE", value = "api" }, { name = "PORT", value = "3000" }, { name = "DISPATCH_TICK_MS", value = "0" }, { name = "OUTBOX_TICK_MS", value = "0" }])
    secrets                = local.shared_secrets
    logConfiguration       = local.log["api"]
    stopTimeout            = 30
  }])
}

# Background work: dispatch engine, maintenance, outbox publisher (notifications). One task; the work is safe if two ever overlap.
resource "aws_ecs_task_definition" "worker" {
  family                   = "${local.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions = jsonencode([{
    name                   = "worker"
    image                  = local.image_api
    essential              = true
    readonlyRootFilesystem = true
    environment            = concat(local.shared_env, [{ name = "ROLE", value = "worker" }, { name = "PORT", value = "3000" }, { name = "DISPATCH_TICK_MS", value = "1000" }, { name = "OUTBOX_TICK_MS", value = "1000" }])
    secrets                = local.shared_secrets
    logConfiguration       = local.log["worker"]
    healthCheck            = { command = ["CMD-SHELL", "node -e \"fetch('http://127.0.0.1:3000/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\""], interval = 30, timeout = 5, retries = 3 }
  }])
}

# One-off, before every deploy: apply database migrations (the deploy workflow runs it and waits for exit 0).
resource "aws_ecs_task_definition" "migrate" {
  family                   = "${local.name}-migrate"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions = jsonencode([{
    name             = "migrate"
    image            = local.image_migrate
    essential        = true
    environment      = local.shared_env
    secrets          = local.shared_secrets
    logConfiguration = local.log["migrate"]
  }])
}

resource "aws_ecs_task_definition" "web" {
  family                   = "${local.name}-web"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 512
  memory                   = 1024
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn
  container_definitions = jsonencode([{
    name             = "web"
    image            = local.image_web
    essential        = true
    portMappings     = [{ name = "web", containerPort = 3100, protocol = "tcp", appProtocol = "http" }]
    environment      = [{ name = "TENANT_SLUG", value = var.web_tenant_slug }, { name = "NODE_ENV", value = "production" }]
    logConfiguration = local.log["web"]
  }])
}

# ── Services ──
resource "aws_ecs_service" "api" {
  name                              = "api"
  cluster                           = aws_ecs_cluster.main.id
  task_definition                   = aws_ecs_task_definition.api.arn
  desired_count                     = var.api_min_tasks
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 30
  enable_execute_command            = false
  deployment_circuit_breaker {
    enable   = true
    rollback = true # a deploy whose tasks never get healthy rolls back by itself
  }
  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.tasks.id]
    assign_public_ip = false
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = 3000
  }
  service_connect_configuration {
    enabled = true
    service {
      port_name      = "api"
      discovery_name = "api"
      client_alias {
        port     = 3000
        dns_name = "api"
      }
    }
  }
  lifecycle { ignore_changes = [desired_count] } # owned by autoscaling
}

resource "aws_ecs_service" "worker" {
  name            = "worker"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.worker.arn
  desired_count   = 1
  launch_type     = "FARGATE"
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  # Stop the old worker before starting the new one: one dispatcher at a time.
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.tasks.id]
  }
}

resource "aws_ecs_service" "web" {
  name                              = "web"
  cluster                           = aws_ecs_cluster.main.id
  task_definition                   = aws_ecs_task_definition.web.arn
  desired_count                     = var.web_min_tasks
  launch_type                       = "FARGATE"
  health_check_grace_period_seconds = 30
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }
  network_configuration {
    subnets         = aws_subnet.private[*].id
    security_groups = [aws_security_group.tasks.id]
  }
  load_balancer {
    target_group_arn = aws_lb_target_group.web.arn
    container_name   = "web"
    container_port   = 3100
  }
  service_connect_configuration { enabled = true } # client only: reaches http://api:3000
}

# ── Autoscaling: API on CPU (Phase 9: one 1-vCPU task ≈ 170–200 requests/s) ──
resource "aws_appautoscaling_target" "api" {
  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.api.name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = var.api_min_tasks
  max_capacity       = var.api_max_tasks
}

resource "aws_appautoscaling_policy" "api_cpu" {
  name               = "${local.name}-api-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.api.service_namespace
  resource_id        = aws_appautoscaling_target.api.resource_id
  scalable_dimension = aws_appautoscaling_target.api.scalable_dimension
  target_tracking_scaling_policy_configuration {
    target_value       = 55
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification { predefined_metric_type = "ECSServiceAverageCPUUtilization" }
  }
}
