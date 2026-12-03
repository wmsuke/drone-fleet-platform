#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

project="flight-observations-$$"
export FLIGHT_SIM_IMAGE="$project:sim"
export ROS_BRIDGE_IMAGE="$project:bridge"
export API_PORT="${FLIGHT_OBSERVATIONS_API_PORT:-31222}"
export TASK_ADMISSION_ENABLED=true
results=$(mktemp -d "${TMPDIR:-/tmp}/flight-observations.XXXXXXXX")
compose=(docker compose -p "$project" -f compose.yaml -f compose.flight-observations.yaml)
echo "Results: $results"

cleanup() {
  local status=$?
  trap - EXIT
  "${compose[@]}" cp flight-sim:/tmp/flight-results "$results/interrupted" >> "$results/copy.log" 2>&1 || true
  "${compose[@]}" logs --no-color > "$results/services.log" 2>&1 || true
  "${compose[@]}" down --volumes --remove-orphans --rmi local > "$results/cleanup.log" 2>&1 ||
    status=1
  for image in "$FLIGHT_SIM_IMAGE" "$ROS_BRIDGE_IMAGE"; do
    if docker image inspect "$image" >/dev/null 2>&1; then
      docker image rm "$image" >> "$results/cleanup.log" 2>&1 || status=1
    fi
  done
  {
    docker ps -aq --filter "label=com.docker.compose.project=$project" &&
    docker volume ls -q --filter "label=com.docker.compose.project=$project" &&
    docker network ls -q --filter "label=com.docker.compose.project=$project" &&
    docker image ls -q "$project:*" &&
    docker image ls --format '{{.Repository}}' | awk -v prefix="$project-" 'index($0, prefix)==1'
  } > "$results/remaining.txt" || status=1
  if [[ -s "$results/remaining.txt" ]]; then status=1; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker build -f flight-sim/Dockerfile -t "$FLIGHT_SIM_IMAGE" . > "$results/sim-build.log" 2>&1
docker build --network none -t "$ROS_BRIDGE_IMAGE" ros > "$results/bridge-build.log" 2>&1
"${compose[@]}" up -d --wait --wait-timeout 120 postgres mqtt migrate telemetry-ingestor api \
  flight-sim flight-bridge
"${compose[@]}" exec -T flight-sim bash -c \
  'source /opt/ros/jazzy/setup.bash && source /opt/flight-ros/install/setup.bash && exec python3 /opt/flight/test_observations.py' \
  > "$results/normalization.log" 2>&1
for attempt in 1 2 3; do
  battery_args=()
  if [[ "$attempt" == 3 ]]; then battery_args+=(--with-battery); fi
  "${compose[@]}" exec -T flight-sim bash -c \
    'source /opt/ros/jazzy/setup.bash && exec python3 /opt/flight/smoke.py --fleet-device gazebo-x3 "$@"' flight-smoke \
    "${battery_args[@]}" \
    > "$results/flight-$attempt.log" 2>&1 || {
      "${compose[@]}" cp flight-sim:/tmp/flight-results "$results/flight-$attempt" || true
      exit 1
    }
  "${compose[@]}" cp flight-sim:/tmp/flight-results "$results/flight-$attempt"
  "${compose[@]}" exec -T flight-sim mv /tmp/flight-results "/tmp/flight-results-$attempt"
done
node scripts/verify-flight-observations.mjs "$API_PORT" "$results" | tee "$results/observations.json"

"${compose[@]}" exec -T flight-sim bash -c   'source /opt/ros/jazzy/setup.bash && source /opt/flight-ros/install/setup.bash && exec python3 /opt/flight/smoke.py --fleet-device gazebo-x3 --with-battery --serve'   > "$results/action-world.log" 2>&1 &
action_process=$!
action_status=0
node scripts/verify-flight-actions.mjs "$API_PORT" > "$results/actions.json" 2> "$results/actions.log" || action_status=$?
"${compose[@]}" exec -T postgres psql -U drone_fleet -d drone_fleet -Atc \
  "SELECT json_build_object('message', message, 'receivedAt', received_at, 'payloadHash', payload_hash)
   FROM simulation_evidence_events ORDER BY from_sequence" \
  > "$results/simulation-evidence.jsonl" || action_status=1
if [[ "$action_status" == 0 ]]; then
  node scripts/verify-flight-evidence.mjs "$results/actions.json" "$results/simulation-evidence.jsonl" || action_status=1
fi
if [[ "$action_status" == 0 ]]; then
  world_id=$(node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1])); console.log(a.returned.configuration.serverInstanceId)' "$results/actions.json")
  "${compose[@]}" exec -T -e "GZ_PARTITION=$world_id" flight-sim bash -c \
    'source /opt/ros/jazzy/setup.bash && exec gz service -s /world/multicopter/control \
       --reqtype gz.msgs.WorldControl --reptype gz.msgs.Boolean \
       --timeout 3000 --req "reset: {all: true}"' > "$results/world-reset.log" || action_status=1
  if ! grep -q 'data: true' "$results/world-reset.log"; then action_status=1; fi
fi
if [[ "$action_status" == 0 ]]; then
  node scripts/verify-flight-actions.mjs "$API_PORT" --reset "$world_id" \
    > "$results/world-reset.json" 2>> "$results/world-reset.log" || action_status=1
fi
"${compose[@]}" exec -T flight-sim touch /tmp/flight-results/stop || action_status=1
wait "$action_process" || action_status=1
"${compose[@]}" cp flight-sim:/tmp/flight-results "$results/action-world" || action_status=1
if [[ "$action_status" != 0 ]]; then exit "$action_status"; fi

# Task’s evaluation boundary and the direct-command reset scenario use separate worlds.
"${compose[@]}" exec -T flight-sim mv /tmp/flight-results /tmp/flight-results-actions
"${compose[@]}" exec -T flight-sim bash -c \
  'source /opt/ros/jazzy/setup.bash && source /opt/flight-ros/install/setup.bash && exec python3 /opt/flight/smoke.py --fleet-device gazebo-x3 --with-battery --serve' \
  > "$results/task-world.log" 2>&1 &
task_process=$!
task_status=0
node scripts/verify-flight-actions.mjs "$API_PORT" --task > "$results/task.json" 2> "$results/task.log" || task_status=$?
"${compose[@]}" exec -T flight-sim touch /tmp/flight-results/stop || task_status=1
wait "$task_process" || task_status=1
"${compose[@]}" cp flight-sim:/tmp/flight-results "$results/task-world" || task_status=1
exit "$task_status"
