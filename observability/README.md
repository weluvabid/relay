# Relay observability

The worker exposes Prometheus metrics at `/metrics` when `WORKER_METRICS_ENABLED=true`. In the Compose stack, the endpoint is available at `worker:9464/metrics` on the internal network.

The alert rules are maintained in [`prometheus/relay-worker.rules.yml`](prometheus/relay-worker.rules.yml). Load the file through Prometheus `rule_files` and configure the scrape target with the `relay-worker` service label.

## Worker lifecycle signals

- `RelayWorkerIterationStalled` detects an iteration that remains in progress beyond 120 seconds. The rule evaluates only while an iteration is active, so normal idle time between polls is excluded.
- `RelayWorkerNoSuccessfulIteration` fires when a scrapeable worker's last successful iteration is more than five minutes old. Process start time provides the initial startup grace period.
- `RelayWorkerConsecutiveFailures` detects five or more consecutive failed dispatch iterations.

The 120-second stalled-iteration threshold is aligned with the current dispatch workload: a batch of 50 deliveries, concurrency eight, and a 10-second request timeout.

## Runtime behavior

PostgreSQL startup retries known transient connectivity and pool errors for up to eight attempts, using exponential backoff with jitter (250 ms base, 10-second cap). Authentication and configuration errors fail immediately.

On SIGINT or SIGTERM, the worker stops polling, aborts in-flight HTTP requests, waits for delivery retry persistence and cleanup, and exits within `WORKER_SHUTDOWN_TIMEOUT_MS` (30 seconds by default). Lease expiry makes unfinished delivery work recoverable after process termination.
