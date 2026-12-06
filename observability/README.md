# Relay observability

The worker exposes Prometheus metrics at `/metrics` when `WORKER_METRICS_ENABLED=true`.

The worker alert rules are in `prometheus/relay-worker.rules.yml`. Configure the Prometheus scrape job with the `relay-worker` service label and load this rule file through `rule_files`.

Worker lifecycle behavior:

- PostgreSQL startup retries known transient connectivity and pool errors up to eight attempts, with exponential backoff and jitter (250 ms base, 10 s cap). Authentication and configuration failures fail immediately.
- `WORKER_SHUTDOWN_TIMEOUT_MS` defaults to 30 seconds. On SIGINT/SIGTERM the worker stops polling, aborts in-flight HTTP requests, waits for delivery retry persistence and cleanup, then exits. If the deadline expires, it terminates so PostgreSQL lease expiry can recover unfinished deliveries.

Alert semantics:

- `RelayWorkerIterationStalled` fires only while an iteration is in progress; an idle worker between polls does not trigger it.
- `RelayWorkerNoSuccessfulIteration` requires a non-zero successful-iteration timestamp and a scrapeable target. A newly started worker is not considered stalled before its first successful iteration; the process start timestamp provides the five-minute startup grace period.
- `RelayWorkerConsecutiveFailures` detects repeated iteration failures without depending on queue traffic.

The 120-second stalled-iteration threshold is intentionally above the current maximum expected dispatch batch duration (50 deliveries, concurrency 8, 10-second request timeout), allowing normal sequential batches to complete without noisy alerts.
