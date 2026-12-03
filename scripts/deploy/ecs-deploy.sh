#!/usr/bin/env bash
# Rolls one image tag out to an environment, in the only safe order:
#   1. run the migration task with the new image and require exit code 0
#   2. register new task definitions (api, worker, web) pointing at the new images
#   3. update the services and wait until they are stable (ECS rolls back by itself if tasks never get healthy)
#   4. smoke-test the public endpoints
# Usage: scripts/deploy/ecs-deploy.sh <env: staging|production> <image tag (git SHA)>
# Needs: AWS credentials (GitHub OIDC role), aws CLI v2, jq. Environment: AWS_REGION, ECR_API, ECR_WEB, API_URL, APP_URL.
set -euo pipefail
ENV="$1"; TAG="$2"
CLUSTER="trekk-${ENV}"
: "${AWS_REGION:?}" "${ECR_API:?}" "${ECR_WEB:?}" "${API_URL:?}" "${APP_URL:?}"

log() { printf '\n== %s\n' "$*"; }

# New revision of a task definition with only the image changed.
register() {
  local family="$1" image="$2"
  aws ecs describe-task-definition --task-definition "$family" --query taskDefinition --output json \
    | jq --arg img "$image" '.containerDefinitions[0].image = $img
        | del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy)' \
    > /tmp/td.json
  aws ecs register-task-definition --cli-input-json file:///tmp/td.json --query taskDefinition.taskDefinitionArn --output text
}

log "1/4 migrations (${TAG})"
MIGRATE_TD=$(register "${CLUSTER}-migrate" "${ECR_API}:migrate-${TAG}")
SUBNETS=$(aws ecs describe-services --cluster "$CLUSTER" --services worker --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' --output text | tr '\t' ',')
SG=$(aws ecs describe-services --cluster "$CLUSTER" --services worker --query 'services[0].networkConfiguration.awsvpcConfiguration.securityGroups[0]' --output text)
TASK=$(aws ecs run-task --cluster "$CLUSTER" --launch-type FARGATE --task-definition "$MIGRATE_TD" \
  --network-configuration "awsvpcConfiguration={subnets=[${SUBNETS}],securityGroups=[${SG}],assignPublicIp=DISABLED}" \
  --query 'tasks[0].taskArn' --output text)
aws ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK"
CODE=$(aws ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" --query 'tasks[0].containers[0].exitCode' --output text)
if [ "$CODE" != "0" ]; then
  echo "Migration failed (exit ${CODE}). Nothing was deployed. Logs: /trekk/${ENV}/migrate" >&2
  exit 1
fi

log "2/4 task definitions"
API_TD=$(register "${CLUSTER}-api" "${ECR_API}:api-${TAG}")
WORKER_TD=$(register "${CLUSTER}-worker" "${ECR_API}:api-${TAG}")
WEB_TD=$(register "${CLUSTER}-web" "${ECR_WEB}:web-${TAG}")

log "3/4 services"
aws ecs update-service --cluster "$CLUSTER" --service api --task-definition "$API_TD" >/dev/null
aws ecs update-service --cluster "$CLUSTER" --service worker --task-definition "$WORKER_TD" >/dev/null
aws ecs update-service --cluster "$CLUSTER" --service web --task-definition "$WEB_TD" >/dev/null
aws ecs wait services-stable --cluster "$CLUSTER" --services api worker web

log "4/4 smoke test"
curl -fsS --retry 5 --retry-delay 5 "${API_URL}/v1/health/ready"; echo
curl -fsS --retry 5 --retry-delay 5 -o /dev/null -w 'web %{http_code}\n' "${APP_URL}/staff/sign-in"
log "deployed ${TAG} to ${ENV}"
