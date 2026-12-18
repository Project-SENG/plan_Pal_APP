# Incident runbook (DC-047)

## Contacts — the owner must fill these in before launch

| Role | Name | How to reach | Backup |
| --- | --- | --- | --- |
| On call (receives the alerts) | _to fill_ | _to fill_ | _to fill_ |
| AWS account owner | _to fill_ | _to fill_ | _to fill_ |
| Product owner (user communication) | _to fill_ | _to fill_ | _to fill_ |

Set the GitHub environment variable `ALERT_EMAILS` to a list such as
`["oncall@your-domain"]` and deploy. Each address must confirm AWS's email, or
nothing is delivered. A paging service can be added with `alert_webhook_url`.

## Dashboard access

AWS console, CloudWatch, Dashboards, `planpal-<environment>`. The account owner
grants the on-call person the AWS managed policy `CloudWatchReadOnlyAccess`.

## First five minutes

1. Read the alarm name and open its section below.
2. Open the dashboard. Note when it started and what else is red.
3. Was there a deploy just before? Roll back by moving the service to the previous
   task definition (see `production.md`).
4. Tell the product owner if users are affected. Write down times as you go.

Never paste task titles, notes, tokens or connection strings into chat or issues.
Logs do not contain them; database rows do, so do not open rows to debug.

## Following one request

Every response has an `X-Request-Id`; errors also carry it as `requestId`. In
CloudWatch Logs Insights, on the application log group:

```
fields @timestamp, service, event, route, status, outcome, error_name, error_code, frames
| filter trace_id = "PASTE-ID"
| sort @timestamp asc
```

It shows the API request, the worker's job and any provider call it made.

## Alarms

### api-server-errors
Query `event = "request_error_stack"` for where it fails. Check the database
alarms. Roll back if it started with a deploy.

### api-latency
Check database connections and provider latency. Check whether autoscaling is at
`api_max_tasks`.

### api-no-healthy-target
The API is down. Check ECS service events and stopped-task reasons. `/health/ready`
fails when the database is unreachable: check RDS and the database proxy.

### app-crash
Query `event = "crash_stack"`. ECS restarts the task. Repeated crashes after a
deploy: roll back.

### synthetic-failure
The `synthetic_step` lines say which step failed: `live` (process or load
balancer), `ready` (database) or `signed_out_is_refused`. The last one means
private routes answer without sign-in: treat it as a security incident and take
the public address down (`public_access = false`).

### synthetic-missing
The check itself is not running. Look at the EventBridge schedule
`planpal-<environment>-synthetic` and the task's stopped reason.

### queue-lag
Workers are too slow or stuck. Check `worker-silent`, `provider-429`, and the
worker task count. Queued jobs are safe in the database.

### dead-letter
A job used all its attempts. The user sees "could not be completed" and can retry
or set the priority. Find the cause with `event = "job"` and `outcome = "failed"`.

### worker-silent
No worker has reported for three minutes. Check the `worker` ECS service. Jobs
wait; a job a dead worker held is picked up again when its lease expires.

### provider-429
Do not add workers: it makes this worse. Jobs back off by themselves. Check the
provider account's limits and spend.

### provider-errors
Check the provider's status page. If it lasts, set `classification_enabled`,
`commands_enabled` or `transcription_enabled` to false; manual use keeps working.

### db-connections
Compare with the number of running tasks (each holds at most 5 connections).

### db-pool-waiting
Requests queue for a connection: look for a slow database first, then add tasks.

## After an incident

Record the timeline, cause, user impact and one change that would have caught it
sooner. Do not include user content.

## A bad mobile build is out (DC-051)

Contain on the server first: switch the risky feature off with `FEATURE_FLAGS`, or block that one build with
`CLIENT_BLOCKED_BUILDS`, then restart the API. A native build cannot be rolled back; ship a corrective build.
Steps, limits and owner actions: `client-compatibility.md`.
