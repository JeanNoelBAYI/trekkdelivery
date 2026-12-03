data "aws_caller_identity" "current" {}

# One customer-managed key per environment: database, Redis, secrets, logs, S3, ECR.
resource "aws_kms_key" "main" {
  description             = "${local.name} data key"
  enable_key_rotation     = true
  deletion_window_in_days = 30
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Sid = "Account", Effect = "Allow", Principal = { AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" }, Action = "kms:*", Resource = "*" },
      {
        Sid       = "CloudWatchLogs", Effect = "Allow", Principal = { Service = "logs.${var.region}.amazonaws.com" },
        Action    = ["kms:Encrypt*", "kms:Decrypt*", "kms:ReEncrypt*", "kms:GenerateDataKey*", "kms:Describe*"], Resource = "*",
        Condition = { ArnLike = { "kms:EncryptionContext:aws:logs:arn" = "arn:aws:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:*" } }
      },
    ]
  })
}

resource "aws_kms_alias" "main" {
  name          = "alias/${local.name}"
  target_key_id = aws_kms_key.main.key_id
}

# ── Application secrets ──
# Generated here, stored in Secrets Manager (state is encrypted in the bootstrap bucket). Provider keys
# (Termii, Dojah, Google, Expo, SMTP) are added to the same secret by hand: see docs/runbooks/secrets.md.
resource "random_password" "jwt_access" {
  length  = 64
  special = false
}
resource "random_password" "jwt_refresh" {
  length  = 64
  special = false
}
resource "random_password" "pepper" {
  length  = 64
  special = false
}
resource "random_id" "data_key" {
  byte_length = 32
}

resource "aws_secretsmanager_secret" "app" {
  name                    = "trekk/${var.env}/app"
  kms_key_id              = aws_kms_key.main.arn
  recovery_window_in_days = 30
}

resource "aws_secretsmanager_secret_version" "app" {
  secret_id = aws_secretsmanager_secret.app.id
  secret_string = jsonencode({
    JWT_ACCESS_SECRET      = random_password.jwt_access.result
    JWT_REFRESH_SECRET     = random_password.jwt_refresh.result
    HASH_PEPPER            = random_password.pepper.result
    DATA_ENCRYPTION_KEY    = random_id.data_key.b64_std
    REDIS_AUTH_TOKEN       = random_password.redis.result
    SMTP_URL               = "smtp://REPLACE:REPLACE@smtp.example.com:587"
    TERMII_API_KEY         = ""
    TERMII_SENDER_ID       = ""
    DOJAH_APP_ID           = ""
    DOJAH_SECRET_KEY       = ""
    GOOGLE_MAPS_SERVER_KEY = ""
    EXPO_ACCESS_TOKEN      = ""
  })
  # Provider keys are edited in the console after the first apply; never overwrite them.
  lifecycle { ignore_changes = [secret_string] }
}

# ── Security groups: load balancer → tasks → database/Redis, nothing else ──
resource "aws_security_group" "alb" {
  name        = "${local.name}-alb"
  description = "Public HTTPS"
  vpc_id      = aws_vpc.main.id
  ingress {
    description = "HTTPS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  ingress {
    description = "HTTP (redirected to HTTPS)"
    from_port   = 80
    to_port     = 80
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    description = "To tasks"
    from_port   = 0
    to_port     = 65535
    protocol    = "tcp"
    cidr_blocks = [local.cidr]
  }
}

resource "aws_security_group" "tasks" {
  name        = "${local.name}-tasks"
  description = "Fargate tasks"
  vpc_id      = aws_vpc.main.id
  ingress {
    description     = "From the load balancer"
    from_port       = 3000
    to_port         = 3100
    protocol        = "tcp"
    security_groups = [aws_security_group.alb.id]
  }
  ingress {
    description = "Web server to API inside the VPC"
    from_port   = 3000
    to_port     = 3000
    protocol    = "tcp"
    self        = true
  }
  # Paystack, Termii, Dojah, Google, Expo and email providers publish no fixed IP ranges;
  # only HTTPS and SMTP submission leave the VPC (through NAT), everything else stays inside.
  # trivy:ignore:AVD-AWS-0104
  egress {
    description = "HTTPS to payment, SMS, identity, maps and push providers"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  # trivy:ignore:AVD-AWS-0104 Email provider (Resend, Postmark or SES) over SMTP submission with STARTTLS.
  egress {
    description = "SMTP submission to the email provider"
    from_port   = 587
    to_port     = 587
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
  egress {
    description = "Postgres, Redis and the API inside the VPC"
    from_port   = 3000
    to_port     = 6379
    protocol    = "tcp"
    cidr_blocks = [local.cidr]
  }
}

resource "aws_security_group" "data" {
  name        = "${local.name}-data"
  description = "Postgres and Redis, from tasks only"
  vpc_id      = aws_vpc.main.id
  ingress {
    description     = "Postgres"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.tasks.id]
  }
  ingress {
    description     = "Redis"
    from_port       = 6379
    to_port         = 6379
    protocol        = "tcp"
    security_groups = [aws_security_group.tasks.id]
  }
}
