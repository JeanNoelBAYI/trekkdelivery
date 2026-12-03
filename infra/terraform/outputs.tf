output "app_url" { value = "https://${local.app_fq}" }
output "api_url" { value = "https://${local.api_fq}" }
output "ecr_api" { value = aws_ecr_repository.repo["api"].repository_url }
output "ecr_web" { value = aws_ecr_repository.repo["web"].repository_url }
output "cluster" { value = aws_ecs_cluster.main.name }
output "deploy_role_arn" {
  description = "Set as the AWS_DEPLOY_ROLE_ARN variable of the GitHub environment"
  value       = aws_iam_role.deploy.arn
}
output "migrate_network" {
  description = "Network settings for the migration task (used by the deploy workflow)"
  value       = { subnets = aws_subnet.private[*].id, security_group = aws_security_group.tasks.id }
}
output "app_secret_arn" {
  description = "Add provider keys here after the first apply (docs/runbooks)"
  value       = aws_secretsmanager_secret.app.arn
}
output "db_endpoint" { value = aws_db_instance.main.address }
