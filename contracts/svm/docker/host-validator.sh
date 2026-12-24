#!/usr/bin/env bash
# Runs the localnet validator on an Apple Silicon Mac, outside Docker.
#
# solana-test-validator 4.x needs io_uring, which amd64 emulation lacks. The container still does
# everything else: started with HOST_VALIDATOR_RPC_PORT, it forwards to this validator and deploys to it.
#
# Usage: host-validator.sh start <solana-localnet image> | stop | status
#   start resets the chain. HOST_VALIDATOR_RPC_PORT (default 18899) is the RPC port, +1 the WebSocket.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${HOST_VALIDATOR_DIR:-${HOME}/.cache/solana-localnet}"
RPC_PORT="${HOST_VALIDATOR_RPC_PORT:-18899}"
LEDGER_DIR="${STATE_DIR}/ledger"
PID_FILE="${STATE_DIR}/validator.pid"
SOLANA_VERSION="$(sed -n 's/^ARG SOLANA_V5_VERSION=//p' "${HERE}/Dockerfile")"
SOLANA_DIR="${STATE_DIR}/solana-${SOLANA_VERSION}"

# Prints the pid only when it is still this script's validator, never a reused pid.
running_pid() {
  local pid command
  pid="$(cat "${PID_FILE}" 2>/dev/null)" || return 1
  command="$(ps -ww -o command= -p "${pid}" 2>/dev/null)" || return 1
  [[ "${command}" == *"--ledger ${LEDGER_DIR} "* ]] || return 1
  echo "${pid}"
}

stop() {
  local pid
  if pid="$(running_pid)"; then
    kill "${pid}"
    for _ in $(seq 1 20); do running_pid >/dev/null || break; sleep 0.5; done
    if running_pid >/dev/null; then kill -9 "${pid}"; fi
    echo "host validator stopped"
  fi
  rm -f "${PID_FILE}"
}

install_solana() {
  [[ -x "${SOLANA_DIR}/bin/solana-test-validator" ]] && return
  local tmp
  tmp="$(mktemp -d "${STATE_DIR}/install.XXXXXX")"
  echo "Downloading Solana ${SOLANA_VERSION} for macOS ..."
  curl -fsSL --retry 5 --retry-all-errors -o "${tmp}/solana.tar.bz2" \
    "https://github.com/anza-xyz/agave/releases/download/v${SOLANA_VERSION}/solana-release-aarch64-apple-darwin.tar.bz2"
  tar -xjf "${tmp}/solana.tar.bz2" -C "${tmp}"
  rm -rf "${SOLANA_DIR}"
  mv "${tmp}/solana-release" "${SOLANA_DIR}"
  rm -rf "${tmp}"
}

# The programs and ids come from the image, so host and container cannot disagree.
copy_programs() {
  local cid
  rm -rf "${STATE_DIR}/programs"
  mkdir -p "${STATE_DIR}/programs"
  cid="$(docker create --platform linux/amd64 "$1")"
  # shellcheck disable=SC2064
  trap "docker rm -f ${cid} >/dev/null" EXIT
  docker cp "${cid}:/contracts/svm/docker/accounts.sh" "${STATE_DIR}/accounts.sh" >/dev/null
  docker cp "${cid}:${HOST_VALIDATOR_IMAGE_SOURCE:-/contracts/svm/source}/target/deploy/." "${STATE_DIR}/programs" >/dev/null
}

start() {
  mkdir -p "${STATE_DIR}"
  install_solana
  copy_programs "$1"
  stop
  if lsof -nP -iTCP:"${RPC_PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "Port ${RPC_PORT} is taken by another program; set HOST_VALIDATOR_RPC_PORT." >&2
    exit 1
  fi
  # shellcheck source=/dev/null
  source "${STATE_DIR}/accounts.sh"
  local programs="${STATE_DIR}/programs" health
  # Same genesis as entrypoint.sh, which says why v4 is loaded this way.
  nohup "${SOLANA_DIR}/bin/solana-test-validator" \
    --deactivate-feature B8JJXCy5amZyWG9r7EnUYLwzXSXTxG7GZ1qZ1qggo83g \
    --upgradeable-program "${LOCAL_ESCROW_PROGRAM_ID}" "${programs}/escrow.so" "${PAYER_PUBKEY}" \
    --upgradeable-program "${LOCAL_FULFILLMENT_PROXY_PROGRAM_ID}" "${programs}/fulfillment_proxy.so" "${PAYER_PUBKEY}" \
    --upgradeable-program "${LOCAL_MOCK_TRANSFER_HOOK_PROGRAM_ID}" "${programs}/mock_transfer_hook.so" "${PAYER_PUBKEY}" \
    --reset \
    --quiet \
    --limit-ledger-size 5000000 \
    --ledger "${LEDGER_DIR}" \
    --rpc-port "${RPC_PORT}" \
    --faucet-port "$((RPC_PORT + 2))" \
    --gossip-port "$((RPC_PORT + 3))" \
    --dynamic-port-range "$((RPC_PORT + 4))-$((RPC_PORT + 104))" \
    >"${STATE_DIR}/validator.out" 2>&1 </dev/null &
  echo $! >"${PID_FILE}"
  for _ in $(seq 1 60); do
    health="$(curl -s "http://127.0.0.1:${RPC_PORT}" -H 'Content-Type: application/json' \
      -d '{"jsonrpc":"2.0","id":1,"method":"getHealth"}' 2>/dev/null || true)"
    if [[ "${health}" == *'"result":"ok"'* ]]; then
      echo "host validator ready on port ${RPC_PORT} (logs: ${LEDGER_DIR}/validator.log)"
      return
    fi
    running_pid >/dev/null || break
    sleep 1
  done
  echo "host validator did not start; see ${STATE_DIR}/validator.out and ${LEDGER_DIR}/validator.log" >&2
  stop
  exit 1
}

case "${1:-}" in
  start)
    if [[ "$(uname -s)" != Darwin || "$(sysctl -n hw.optional.arm64 2>/dev/null)" != 1 ]]; then
      echo "host-validator.sh is only for Apple Silicon Macs; elsewhere the container runs the validator." >&2
      exit 1
    fi
    start "${2:?usage: host-validator.sh start <image>}"
    ;;
  stop) stop ;;
  status) if pid="$(running_pid)"; then echo "running (pid ${pid}, port ${RPC_PORT})"; else echo "stopped"; exit 1; fi ;;
  *) echo "usage: host-validator.sh start <image> | stop | status" >&2; exit 2 ;;
esac
