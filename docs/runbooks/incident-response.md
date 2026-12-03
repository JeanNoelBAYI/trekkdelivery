# Incident response

## Severity
| Level | Examples | Response |
|---|---|---|
| **SEV1** | Customers cannot order or pay; riders get no jobs; data exposed or money moving wrongly | Act immediately, any hour. Tell the company (tenant) contacts within 1 hour |
| **SEV2** | A feature broken for many (SMS codes not arriving, payouts failing, one zone with no riders) | Within 1 hour in the day, next morning at night |
| **SEV3** | Minor bug, slow page, a single store or rider affected | Next working day |

A suspected **personal data breach** is always SEV1: the NDPA requires notifying the regulator (NDPC) within **72 hours**.

## First 15 minutes
1. Acknowledge the alarm email; say in the team channel that you are on it.
2. Check `https://api.<host>/v1/health/ready` and the Platform console → Providers card.
3. Look at what changed: the last deploy (GitHub Actions), a provider status page (Paystack, Termii, AWS Health).
4. If the last deploy is the likely cause: **roll back first, investigate after** ([deploy-and-rollback.md](deploy-and-rollback.md)).

## By alarm
| Alarm | Likely cause | What to do |
|---|---|---|
| `api-5xx`, `api-logged-errors` | A bug in the release, or a dependency failing | Logs: CloudWatch `/trekk/<env>/api`, filter `"level":"error"`. Recent deploy → roll back |
| `api-busy` (503 BUSY) | Database pool saturated: traffic spike or slow queries | Check RDS CPU and Performance Insights (slowest queries); raise `api_max_tasks` only if the database has headroom, otherwise raise the instance class |
| `api-latency-p95` | Same as above, or a slow provider (address search, Paystack) | Providers card: a provider with many failures or an open circuit; slow queries in Performance Insights |
| `api-unhealthy` | Tasks failing readiness: database or Redis unreachable | `/v1/health/ready` says which is down; RDS / ElastiCache events in the console |
| `worker-running` | No dispatch or notifications: riders get no offers | ECS → worker service → stopped tasks reason; force a new deployment |
| `db-cpu`, `db-connections`, `db-free-storage` | Load, a runaway query, storage growth | Performance Insights; storage grows automatically up to 4× but investigate |
| `redis-memory` | Unexpected keys | Rate-limit keys expire by themselves; check for a client looping |
| `waf-blocked` | An attack, or a WAF rule blocking real users | WAF console → sampled requests. Real users blocked: set that rule to Count and report |
| Paystack webhooks failing | Wrong webhook URL or keys changed | Company's Paystack dashboard → webhook delivery log; Setup → re-save keys |
| SMS codes not arriving | Termii balance, sender ID, DND route | Providers card; Termii dashboard (balance, delivery report); "Send a test text" |

## Communication
- The company contacts (tenant admins) hear from us first, before their customers notice: what is affected, what to tell customers, next update time.
- Updates every 30 minutes for SEV1 until resolved.

## After every SEV1/SEV2
Within 5 working days, a short write-up in `docs/incidents/<date>-<title>.md`: timeline, impact (orders, money, people), cause, what fixed it, what prevents it next time (each with an owner). No blame.
