#!/usr/bin/env bash
# Runs on the Lightning service node next to barkd. Long-polls barkd's
# notifications and, when a movement that received on a Lightning invoice turns
# "successful" (claimed and delivered to the recipient's mailbox, the same test
# the Worker's sweep uses), pokes the Worker with the invoice's payment hash:
# POST /api/lnurlp/hook, signed like the push relay's hook (worker/lnPaid.ts).
#
# It only pokes. It holds no key to the public bucket and nothing it sends is
# believed: the Worker checks each hash against the node itself before it
# settles the invoice and writes data.spendrr.app/paid/<hash>. While this is
# down, the Worker's minute sweep still settles everything, a minute later.
#
# Needs bash, curl, jq, openssl. Configuration (environment, see ln-watch.service):
#   BARKD_LOCAL_URL     barkd on this machine, e.g. http://127.0.0.1:3000
#   BARKD_TOKEN_FILE    file with barkd's bearer token
#   HOOK_URL            https://spendrr.app/api/lnurlp/hook
#   HOOK_SECRET_FILE    file with LN_WATCH_HOOK_SECRET (same value as the Worker secret)
#
# Secrets never go on a command line (/proc/<pid>/cmdline is readable by every
# user on the machine): curl reads the bearer header from a file descriptor and
# the HMAC is built from plain SHA-256 with the key only on stdin. printf and
# function arguments are bash builtins, never a process's argv.
set -euo pipefail

# The Worker takes at most 10 hashes per poke (LN_HOOK_MAX_HASHES).
MAX_PER_POKE=10
# barkd answers a wait after at most 30 s; a little slack on top.
WAIT_TIMEOUT_S=40

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }

barkd() {
  curl -sS --fail --max-time "$2" -H @<(printf 'Authorization: Bearer %s\n' "$BARKD_TOKEN") "$BARKD_LOCAL_URL$1"
}

# Lowercase hex of the bytes on stdin.
hex_of_stdin() { od -An -tx1 -v | tr -d ' \n'; }

# printf escapes (\xHH...) for the 64-byte block key XOR pad, pad given as a number.
pad_escapes() {
  local khex=$1 pad=$2 out="" i
  for ((i = 0; i < 128; i += 2)); do
    out+=$(printf '\\x%02x' $((16#${khex:i:2} ^ pad)))
  done
  printf '%s' "$out"
}

# HMAC-SHA256 (RFC 2104) of $2 under key $1, lowercase hex: the same value as
# hookSignature in worker/pushRelay.ts. openssl only ever hashes stdin.
hmac_sha256_hex() {
  local key=$1 msg=$2 khex inner
  khex=$(printf '%s' "$key" | hex_of_stdin)
  if ((${#khex} > 128)); then khex=$(printf '%s' "$key" | openssl dgst -sha256 -binary | hex_of_stdin); fi
  while ((${#khex} < 128)); do khex+="0"; done
  # shellcheck disable=SC2059 # the format is the escape string on purpose
  inner=$({ printf "$(pad_escapes "$khex" 54)"; printf '%s' "$msg"; } | openssl dgst -sha256 -binary | hex_of_stdin)
  local inner_esc="" i
  for ((i = 0; i < ${#inner}; i += 2)); do inner_esc+="\\x${inner:i:2}"; done
  # shellcheck disable=SC2059
  { printf "$(pad_escapes "$khex" 92)"; printf "$inner_esc"; } | openssl dgst -sha256 -binary | hex_of_stdin
}

# One signed POST, retried a few times; after that the sweep catches it.
poke() {
  local body ts sig status attempt
  body=$(jq -cn '{hashes: $ARGS.positional}' --args "$@")
  for attempt in 1 2 3; do
    ts=$(date +%s)
    sig=$(hmac_sha256_hex "$HOOK_SECRET" "$ts.$body")
    status=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 15 -X POST \
      -H 'content-type: application/json' \
      -H "x-ln-watch-timestamp: $ts" \
      -H "x-ln-watch-signature: $sig" \
      --data "$body" "$HOOK_URL" || echo 000)
    if [ "$status" = 204 ]; then return 0; fi
    log "poke failed ($status), attempt $attempt"
    sleep $((attempt * 2))
  done
  return 1
}

# Sourced (tests/lnWatchHmac.test.ts): the functions only.
[[ "${BASH_SOURCE[0]}" == "$0" ]] || return 0

: "${BARKD_LOCAL_URL:?}" "${BARKD_TOKEN_FILE:?}" "${HOOK_URL:?}" "${HOOK_SECRET_FILE:?}"
BARKD_TOKEN=$(tr -d '\n' <"$BARKD_TOKEN_FILE")
HOOK_SECRET=$(tr -d '\n' <"$HOOK_SECRET_FILE")

# Start from now: what finished before the watcher started is the sweep's.
since=$(date -u +%FT%TZ)
log "watching $BARKD_LOCAL_URL since $since"

while true; do
  if ! resp=$(barkd "/api/v1/notifications/wait?since=$(jq -rn --arg s "$since" '$s|@uri')" "$WAIT_TIMEOUT_S"); then
    log "wait failed, retrying"
    sleep 5
    continue
  fi
  next=$(jq -r '.last_pushed_at // empty' <<<"$resp")
  [ -n "$next" ] && since=$next

  # Invoices of movements that just finished receiving.
  mapfile -t invoices < <(jq -r '
    .notifications[]?
    | select(.type == "movement-updated" or .type == "movement-created")
    | .movement
    | select(.status == "successful")
    | .received_on[]?
    | select(.destination.type == "invoice")
    | .destination.value' <<<"$resp" | sort -u)
  [ "${#invoices[@]}" -eq 0 ] && continue

  hashes=()
  for invoice in "${invoices[@]}"; do
    # The receive by its invoice: barkd keeps settled receives, so this answers
    # after the fact too. The Worker re-checks the hash anyway.
    if hash=$(barkd "/api/v1/lightning/receives/$invoice" 10 | jq -r '.payment_hash // empty') \
      && [[ "$hash" =~ ^[0-9a-f]{64}$ ]]; then
      hashes+=("$hash")
    else
      log "no payment hash for a finished receive"
    fi
  done

  for ((i = 0; i < ${#hashes[@]}; i += MAX_PER_POKE)); do
    poke "${hashes[@]:i:MAX_PER_POKE}" || log "gave up on ${#hashes[@]} hash(es), the sweep will settle them"
  done
done
