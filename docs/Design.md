# TaskForge Design

![TaskForge architecture](architecture.png)

## 1. Goals and non-goals

Goals:

1. Jobs that exhaust their retries are moved to a dead-letter queue and can be replayed
2. Multiple workers can run in parallel without processing the same job at the same time
3. A client can submit a job and get a response without waiting for the work to finish
4. Jobs survive a Redis restart or worker crash because the permanent record lives in Postgres
5. Jobs can have priorities, so urgent jobs run before normal ones.
6. Jobs can be delayed, to run at a later time.
7. Failed jobs retry automatically with exponential backoff before being declared dead.

Non-goals:

1. Exactly-once delivery. TaskForge guarantees at-least-once delivery; a crashed worker and a slow worker look the same, so a job can run twice. Handlers must be idempotent.
2. A web UI or admin dashboard. Grafana metrics cover observability, and a UI adds work without adding queue concepts.
3. Recurring (cron-style) jobs and job dependencies. Jobs are independent, one-off units of work; a job cannot wait for another job to finish.
4. Multi-region deployment, Redis Cluster, and fair scheduling between customers. One Redis instance and one Postgres database are enough for this scope; scaling out is future work.

## 2. Components

| Component  | Owns                                                                                                                                                                                                                                                    | Talks to                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| API        | Validates input, rate-limits clients, writes the job record to Postgres, then puts the job into Redis (ready or delayed), replies to the client, serves the DLQ replay and metrics endpoints                                                            | Postgres, Redis             |
| Worker     | Claims the next job from the ready queue, runs the handler, extends the lease while it runs, records each attempt and its result, marks the job completed, schedules a retry with backoff after a failure, moves the job to dead after the last attempt | Redis, Postgres             |
| Promoter   | Moves delayed jobs whose time has come into the ready queue                                                                                                                                                                                             | Redis, Postgres             |
| Reaper     | Finds jobs in the active set whose lease has expired and puts them back in the queue (or marks them dead if attempts are used up)                                                                                                                       | Redis, Postgres             |
| Reconciler | Repairs Redis from Postgres: re-adds queued or delayed jobs that are missing from Redis, and treats active jobs whose lease no longer exists in Redis as lease-expired                                                                                  | Postgres, Redis             |
| Redis      | Holds the ready set, the delayed set, the active (lease) set and the rate-limit counters                                                                                                                                                                | None, it is a passive store |
| Postgres   | Holds the permanent record: every job, every attempt, idempotency keys and the authoritative job state                                                                                                                                                  | None, it is a passive store |

Decisions:

1. The promoter, reaper and reconciler run inside every worker process. This avoids a separate service to deploy. It is safe because each of them does an atomic, repeatable operation, so two instances running at the same time cannot move a job twice.
2. The worker writes job status and attempts to Postgres itself. Postgres is the source of truth, so every state change is recorded there.

## 3. Source of truth

Postgres is the source of truth for job state. Redis is a fast work queue that can always be rebuilt from Postgres.

- Write order on enqueue: the API inserts the job into Postgres first, then pushes it into Redis. If the process dies between the two writes, the job exists in Postgres but not in Redis. That is safe, because the reconciler finds it and re-adds it. The reverse (in Redis but not in Postgres) cannot happen, because Redis is written second.
- If Redis loses all its data (restart without persistence, failure), the reconciler rebuilds it from Postgres:
  - Jobs in `queued` or `delayed` state that are not a member of any Redis set are re-added to the right set.
  - Jobs in `active` state whose lease no longer exists in Redis are treated exactly like an expired lease: they go back to `queued` (or to `dead` if attempts are used up) and run again, which is at-least-once.
  - The reconciler only looks at rows that have not been updated for a short grace period (for example 30 seconds), so it does not race with writes that are still in flight.
- If the stores disagree about a job's state, Postgres wins. For example, if Redis still holds a job that Postgres says is completed, the Redis entry is dropped instead of run again.
- Every state change is recorded in Postgres by whichever component causes it (API, worker, promoter or reaper). Every UPDATE is guarded with `WHERE status = <expected current state>`, so a second component that tries the same change updates zero rows and stops.

Cost of this choice: each state change needs a Postgres write, which limits throughput and is the likely bottleneck in the load test.

## 4. Job states

States:

- queued: ready to run, waiting for a worker
- delayed: waiting for a future time (a scheduled job, or a retry waiting out its backoff)
- active: claimed by a worker, which holds a lease
- completed: finished successfully (end state)
- dead: gave up after the last attempt or a permanent error (parked in the DLQ)

```mermaid
stateDiagram-v2
    [*] --> queued: API enqueues, no delay
    [*] --> delayed: API enqueues with a delay
    delayed --> queued: promoter, run time reached
    queued --> active: worker claims job and sets lease
    active --> completed: handler succeeds
    active --> delayed: handler fails, retries left, backoff
    active --> queued: reaper, lease expired
    active --> dead: out of retries or permanent error
    dead --> queued: manual replay
    completed --> [*]
```

## 5. Transition table

| From    | To        | When                                                                                                                                                                                         | Owner                               | Postgres write                                                                                            | Redis effect                                                                |
| ------- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| (new)   | queued    | `POST /jobs` with no delay, after validation and the rate-limit check pass                                                                                                                   | API                                 | INSERT job: status=queued, attempts=0, run_at=now                                                         | ZADD ready, score = (maxPriority - priority) * 1e13 + now                   |
| (new)   | delayed   | `POST /jobs` with a delay or a future run_at                                                                                                                                                 | API                                 | INSERT job: status=delayed, run_at=future                                                                 | ZADD delayed, score = run_at                                                |
| delayed | queued    | Promoter finds a member whose score is <= Redis TIME: a scheduled job is due, or a retry has waited out its backoff                                                                          | Promoter                            | UPDATE status=queued WHERE status=delayed                                                                 | Atomic move from delayed to ready (Lua)                                     |
| queued  | active    | Worker claims the head of ready in one atomic Lua script and sets a lease deadline                                                                                                           | Worker                              | UPDATE status=active, attempts+1, lease_token, lease_expires_at; INSERT job_attempts row                  | ZPOPMIN ready, ZADD active with lease deadline, SET lease token             |
| active  | completed | Handler returns success and the ack carries the current lease token                                                                                                                          | Worker                              | UPDATE status=completed, completed_at WHERE status=active AND lease_token matches; attempt result=success | ZREM active, DEL lease token                                                |
| active  | delayed   | Handler throws a retryable error and attempts < max; delay = exponential backoff + jitter                                                                                                    | Worker                              | UPDATE status=delayed, run_at=now+backoff, last_error; attempt result=failed                              | ZREM active, ZADD delayed with the new run_at                               |
| active  | queued    | Lease deadline passed with no heartbeat (worker crashed or stalled) and attempts < max; reaper first checks Postgres, and if the job is no longer active it only drops the stale Redis entry | Reaper                              | UPDATE status=queued WHERE status=active AND lease expired; attempt result=lease_expired                  | ZREM active, ZADD ready                                                     |
| active  | dead      | Permanent (non-retryable) error, or attempts >= max after a failure or a lease expiry                                                                                                        | Worker (failure) or Reaper (expiry) | UPDATE status=dead, last_error                                                                            | ZREM active. There is no Redis dead set: the DLQ is a query for status=dead |
| dead    | queued    | An operator calls `POST /dlq/:id/replay`; attempts reset to 0, history stays in job_attempts                                                                                                 | API                                 | UPDATE status=queued, attempts=0 WHERE status=dead                                                        | ZADD ready                                                                  |

`completed` has no transitions out. It is final.

## 6. Redis data structures

| Key                       | Type       | Member                                   | Score                                               | Purpose                                                                                                                                  |
| ------------------------- | ---------- | ---------------------------------------- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `tf:{queue}:ready`        | Sorted set | job id                                   | (maxPriority - priority) * 1e13 + enqueue time (ms) | Jobs waiting for a worker. The lowest score pops first, so a higher priority runs first and, within a priority, the older job runs first |
| `tf:{queue}:delayed`      | Sorted set | job id                                   | run_at (epoch ms)                                   | Scheduled jobs and retries waiting out their backoff. The promoter moves every member with score <= now into ready                       |
| `tf:{queue}:active`       | Sorted set | job id                                   | lease deadline (epoch ms)                           | Jobs claimed by a worker. The reaper handles members whose score < now                                                                   |
| `tf:lease:{jobId}`        | String     | lease token (attempt number + worker id) | none, expires with a TTL                            | Fencing token. An ack carrying a stale token is rejected                                                                                 |
| `tf:ratelimit:{clientId}` | Sorted set | unique request id                        | request time (epoch ms)                             | Sliding-window rate limiter. Remove entries older than the window, count the rest, reject if over the limit                              |

Decisions:

1. Payload location: the job payload lives only in Postgres. Redis holds job ids only, which keeps Redis memory small and makes it easy to check against Postgres. The cost is one extra database read when a worker claims a job.
2. Completion order: the worker writes `completed` to Postgres first, then removes the job from the active set in Redis. If it crashes between the two, the reaper later sees the stale active entry, checks Postgres, finds `completed`, and only drops the entry. The job is not run twice.
3. Priority: integers 0 to 9, default 5, and a higher number means more urgent. The multiplier 1e13 is larger than any millisecond timestamp (about 1.8e12 today), so priorities never overlap, and the largest score (about 9.2e13) is far below 2^53, so Redis stores it exactly.
4. Redis persistence: AOF with `appendfsync everysec`, so a restart loses at most about one second of Redis writes. The reconciler repairs even that from Postgres.

## 7. Delivery guarantee

We guarantee:

- At-least-once delivery. Once the API returns success, the job is committed in Postgres and will be run at least once, even if a worker crashes or Redis restarts.
- At most one valid lease per job at a time. Two workers cannot claim the same job at once, because the claim is one atomic Lua script. A stale worker whose lease was taken away cannot complete the job, because its ack carries an old lease token and is rejected.
- Failed jobs are retried with exponential backoff, and a job that cannot succeed ends in the dead-letter queue instead of looping forever.

We do not guarantee:

- Exactly-once execution. A job can run more than once.
- A global order of execution across priorities beyond the score ordering, and no strict FIFO across several workers running at once.
- Safety of handler side effects. Handlers must be idempotent.
- Durability if Postgres itself loses data.

Why exactly-once is not possible: when a worker stops responding, the system cannot tell whether it crashed before doing the work, crashed after doing it, or is only slow. To avoid losing the job, we run it again. So duplicates are possible, and the practical goal is exactly-once effects: at-least-once delivery plus idempotent handlers (an idempotency key on enqueue, and a processed marker or provider idempotency key inside handlers).

## 8. Failure scenarios

| Scenario                                                            | What happens                                                              | Who notices                                    | What saves us                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker crashes mid-job                                              | The lease is never extended and expires                                   | Reaper (active score < now)                    | Reaper requeues the job (the attempt counts, so a job that keeps crashing workers reaches dead); it runs again, so handlers must be idempotent                                                                                                                                                     |
| Worker is slow but alive                                            | It keeps running past the original lease time                             | The worker's own heartbeat timer               | Heartbeat extends the lease while the job runs; if the heartbeat stops (a stalled process), it is treated like a crash, and the stale worker's ack is rejected by the lease token                                                                                                                  |
| Redis restarts and loses data                                       | Ready, delayed and active sets are empty                                  | Reconciler (Postgres rows with no Redis entry) | Reconciler re-adds queued and delayed jobs and treats lost-lease active jobs as expired; AOF everysec keeps the loss window to about one second                                                                                                                                                    |
| API writes Postgres, then fails before Redis                        | Job exists in Postgres only; the client may see an error                  | Reconciler; the client on its own timeout      | Reconciler re-adds it; a client retry with the same idempotency key returns the existing job instead of creating a duplicate                                                                                                                                                                       |
| Two workers try to claim one job                                    | Both run the claim at the same moment                                     | Redis (the script runs atomically)             | The Lua script pops the job for one worker only; the other gets the next job or nothing                                                                                                                                                                                                            |
| Handler throws an error                                             | The attempt fails                                                         | The worker                                     | Retryable error with attempts left: back to delayed with backoff and jitter. Permanent error or no attempts left: dead                                                                                                                                                                             |
| Same job runs twice                                                 | Duplicate execution after a lease expiry or a crash after the side effect | Cannot be detected in general                  | Idempotent handlers, the stale-token ack check, and each attempt recorded in job_attempts                                                                                                                                                                                                          |
| Two reapers or promoters run at once                                | Both try to move the same job                                             | Postgres (a guarded UPDATE touches zero rows)  | Atomic Lua move plus `WHERE status = <expected>`; the second one finds nothing to do and stops                                                                                                                                                                                                     |
| Worker crashes after claiming in Redis but before updating Postgres | Redis says active, Postgres still says queued                             | Reaper, then Reconciler                        | Reaper's guarded UPDATE changes zero rows and drops the Redis entry; the reconciler then sees a queued row missing from Redis and re-adds it                                                                                                                                                       |
| Worker writes completed but crashes before removing the Redis entry | Postgres says completed, Redis still says active                          | Reaper                                         | Reaper checks Postgres first, sees completed, and only drops the stale entry                                                                                                                                                                                                                       |
| A job exhausts its retries                                          | The job moves to dead                                                     | The worker (attempts >= max) or the reaper     | The job is parked in the DLQ and is queryable with `GET /jobs/:id` (status=dead) and `GET /dlq`. There is no callback in this version: the application polls or lists the DLQ and decides what to do (for example cancel an order and queue a refund), then can replay with `POST /dlq/:id/replay` |

## 9. Trade-offs and open questions

Trade-offs:

1. Postgres as the authority over Redis. I chose durability and the ability to rebuild Redis over raw speed, because every state change costs a Postgres write. I would revisit it if the load test shows Postgres as the bottleneck, for example by batching writes.
2. Polling instead of blocking commands. A blocking pop such as BZPOPMIN cannot create the lease atomically with the pop, so workers poll with a short adaptive backoff. The cost is some latency and extra Redis calls when the queue is idle.
3. A lease expiry counts as an attempt and skips the backoff. Counting it stops a job that crashes every worker from looping forever. Skipping the backoff retries quickly, because a crash is usually not the job's fault. I would revisit it if a poison job keeps burning attempts quickly.
4. Lua scripts for claim, promote and requeue. They make the moves atomic, but they are harder to test and debug than application code, so they are covered by integration tests against a real Redis.
5. One Redis instance. It is simple, but it is a single point of failure. AOF plus the reconciler limits the damage; Redis replication or Sentinel is future work.
6. Payload only in Postgres. This keeps Redis small, at the cost of one extra read per job.

Open questions:

- What are good values for the lease duration, heartbeat interval, poll interval and reconciler grace period? They will be set from the load test and crash test.
- Should dead jobs notify the application through a webhook? Out of scope for now; the application polls.
- What is the maximum payload size, and where is it enforced?
- Does the heartbeat need to write to Postgres, or is the Redis lease enough? Currently Redis only.
