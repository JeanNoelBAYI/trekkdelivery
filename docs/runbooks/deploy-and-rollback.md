# Deploy and roll back

## How a release goes out
- **Staging:** every commit on `main` that passes CI deploys automatically.
- **Production:** tag the commit (`git tag v1.4.0 && git push origin v1.4.0`); the Deploy workflow waits for an approver in the `production` GitHub environment.

The workflow (`scripts/deploy/ecs-deploy.sh`) always runs in this order:
1. **Migrations** (one-off task with the new image). If they fail, nothing else changes.
2. New task definitions for api, worker and web.
3. Rolling update: new tasks must pass `/v1/health/ready` before old ones stop. Old tasks drain for 15 s (readiness turns 503 first, the load balancer stops sending traffic, in-flight requests finish).
4. Smoke test of the public URLs.

If the new tasks never become healthy, **ECS rolls back by itself** (deployment circuit breaker) and the workflow fails.

## Rolling back by hand
Use when the new version is healthy but wrong (a bug).
1. Find the previous good image tag (the git SHA of the last good release): GitHub Actions history, or ECR.
2. Re-run the Deploy workflow for that commit (Actions → Deploy → the old run → Re-run), **or**:
   ```
   AWS_REGION=eu-west-2 ECR_API=... ECR_WEB=... API_URL=... APP_URL=... \
     scripts/deploy/ecs-deploy.sh production <previous-sha>
   ```
3. Migrations only move forward. The rule that makes rollback safe: **every migration must keep working with the previous release** (add columns and tables; never rename or drop in the same release that stops using them, do that one release later). Reviewers check this on every migration.

## If a migration itself is wrong
Do not edit an applied migration. Write a new migration that corrects it and release it. For a data-destroying mistake, restore ([backup-restore.md](backup-restore.md)).

## Mobile apps
App code ships through the stores (EAS builds), separately from the server. The API stays backward compatible with app versions still installed: never remove or rename a field an app reads in the same release.
