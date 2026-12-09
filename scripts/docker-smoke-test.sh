
#!/usr/bin/env bash

set -Eeuo pipefail

COMPOSE=()

dump_logs() {
  echo
  echo "===== COMPOSE STATUS ====="
  "${DC[@]}" ps -a || true

  echo
  echo "===== SERVICE LOGS ====="
  "${DC[@]}" logs --no-color --tail=150 \
    postgres migrate api worker || true
}

finish() {
  local status=$?

  echo
  if [[ $status -eq 0 ]]; then
    echo "========================================"
    echo " DOCKER DEPLOYMENT SMOKE TEST: PASS"
    echo "========================================"
  else
    echo "========================================"
    echo " DOCKER DEPLOYMENT SMOKE TEST: FAILED"
    echo "========================================"
  fi

  echo
  read -r -p "Press Enter to close this terminal..." _ || true
  exit "$status"
}

trap finish EXIT
trap 'status=$?; dump_logs; exit "$status"' ERR

# Resolve Docker Compose implementation once.
if docker compose version >/dev/null 2>&1; then
  COMPOSE=(docker compose)
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE=(docker-compose)
else
  echo "ERROR: Docker Compose is not installed."
  exit 1
fi

DC=("${COMPOSE[@]}" -f compose.yaml)

wait_for_api() {
  local binding port

  binding="$("${DC[@]}" port api 3000)"
  port="${binding##*:}"

  if [[ -z "$port" ]]; then
    echo "ERROR: Could not resolve API host port."
    return 1
  fi

  echo "Waiting for API readiness on port $port..."

  for _ in $(seq 1 60); do
    if curl -fsS \
      "http://127.0.0.1:${port}/health/ready" \
      >/dev/null; then
      echo "API readiness: PASS"
      return 0
    fi

    sleep 2
  done

  echo "API readiness: FAIL (120-second timeout)"
  return 1
}

check_worker() {
  echo "Checking worker metrics..."

  "${DC[@]}" exec -T worker node --input-type=module -e '
    const response = await fetch("http://127.0.0.1:9464/metrics");
    const body = await response.text();

    if (!response.ok || !body.includes("relay_worker_iterations_total")) {
      console.error("Worker metrics check failed:", response.status);
      console.error(body);
      process.exit(1);
    }

    console.log("Worker metrics: PASS");
  '
}

echo
echo "========================================"
echo " RELAY DOCKER DEPLOYMENT VERIFICATION"
echo "========================================"

echo
echo "===== ENVIRONMENT ====="
docker --version
"${COMPOSE[@]}" version
echo "Compose implementation: ${COMPOSE[*]}"

if [[ ! -f .env ]]; then
  echo "No .env found. Initializing..."
  pnpm relay init --yes
fi

echo
echo "===== BUILD AND START ====="
pnpm stack:up

echo
echo "===== INITIAL READINESS ====="
wait_for_api
check_worker

echo
echo "===== INITIAL SERVICE STATUS ====="
"${DC[@]}" ps -a

echo
echo "===== RESTART API AND WORKER ====="
"${DC[@]}" restart api worker

echo
echo "===== POST-RESTART READINESS ====="
wait_for_api
check_worker

echo
echo "===== FINAL SERVICE STATUS ====="
"${DC[@]}" ps -a

trap - ERR

echo
echo "All deployment checks completed successfully."
