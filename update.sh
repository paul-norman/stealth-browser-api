#!/usr/bin/env bash
#
# Rebuild the image with the latest Chrome stable, base image and Debian security fixes, test the
# result in a separate container, and only then switch the service over to it. The running service
# stays up throughout; if the switched service then fails its check, the previous image is restored.
#
#   ./update.sh                Chrome, base image and system packages; npm packages stay as locked
#   ./update.sh --autoconsent  ...and update @duckduckgo/autoconsent (cookie-banner rules) within its range
#   ./update.sh --deps         ...and update every npm package within its range (best run by hand)
#   ./update.sh --force        switch even if nothing has changed
#
# systemd/patchright-update.timer runs it weekly with --autoconsent. A summary goes to update.log;
# the full output to the journal (journalctl --user -u patchright-update).
#
set -euo pipefail

cd "$(dirname "$(readlink -f "$0")")"

IMAGE=stealth-browser-api
BASE=node:26-bookworm-slim
CANDIDATE=patchright-candidate
LOG=update.log

deps=''
force=0

for arg in "$@"; do
    case $arg in
        --autoconsent) deps='@duckduckgo/autoconsent' ;;
        --deps)        deps='all' ;;
        --force)       force=1 ;;
        *)             echo "Unknown option: $arg (see the top of $0)" >&2; exit 2 ;;
    esac
done

log() {
    printf '%s %s\n' "$(date '+%F %T')" "$*" | tee -a "$LOG"
}

# One run at a time
exec 9>"${XDG_RUNTIME_DIR:-/tmp}/patchright-update.lock"
flock -n 9 || { echo 'Another update is already running' >&2; exit 1; }

work=$(mktemp -d)
keep_lock=0

cleanup() {
    docker rm -f "$CANDIDATE" >/dev/null 2>&1 || true
    docker image rm "$IMAGE:candidate" >/dev/null 2>&1 || true

    # The package files only change if the new image went live
    if [[ $keep_lock == 0 ]]; then
        cp "$work/package.json" "$work/package-lock.json" .
    fi

    rm -rf "$work" 2>/dev/null || true
}

cp package.json package-lock.json "$work/"
trap cleanup EXIT

# -------------------------------------------------------------------------------------------------
# Helpers
# -------------------------------------------------------------------------------------------------

# Print the Chrome, Patchright and autoconsent versions in an image ("none" if it does not exist)
versions() {
    docker image inspect "$1" >/dev/null 2>&1 || { echo none; return; }

    docker run --rm -i --entrypoint sh "$1" -s <<'EOF'
v() { node -p "require('/app/node_modules/$1/package.json').version"; }
echo "Chrome $(google-chrome --version | cut -d' ' -f3), Patchright $(v patchright), autoconsent $(v @duckduckgo/autoconsent)"
EOF
}

# Wait for /health on a base URL; fail after 90 s
wait_healthy() {
    for _ in $(seq 90); do
        curl -sf --max-time 2 "$1/health" >/dev/null && return 0
        sleep 1
    done

    return 1
}

# check <base URL> <name> <path> <pattern> [<must not match>]: fetch, grep, one retry
check() {
    local body

    for _ in 1 2; do
        body=$(curl -s --max-time 120 "$1$3" || true)

        if grep -qE -- "$4" <<<"$body" && { [[ -z ${5:-} ]] || ! grep -qiE -- "$5" <<<"$body"; }; then
            return 0
        fi
    done

    log "  FAILED: $2"
    return 1
}

# The smoke test: rendering, raw responses, POST, PDF, and stealth
smoke() {
    local ok=0

    check "$1" 'Markdown'                  '/?fresh=1&markdown=https://example.com/'                       'Example Domain'      || ok=1
    check "$1" 'JSON'                      '/?fresh=1&source=https://httpbin.org/json'                     'slideshow'           || ok=1
    check "$1" 'POST'                      '/?fresh=1&method=POST&data=a%3D1&source=https://httpbin.org/anything' '"method": "POST"' || ok=1
    check "$1" 'PDF text'                  '/?fresh=1&text=https://arxiv.org/pdf/1706.03762'               'Attention Is All You Need' || ok=1
    check "$1" 'CreepJS 0% headless'       '/?fresh=1&wait=3000&text=https://abrahamjuliot.github.io/creepjs/' '(^|[^0-9])0% headless' || ok=1
    check "$1" 'CreepJS 0% stealth'        '/?wait=3000&text=https://abrahamjuliot.github.io/creepjs/'     '(^|[^0-9])0% stealth' || ok=1
    check "$1" 'bot.sannysoft.com passes'  '/?fresh=1&wait=1000&text=https://bot.sannysoft.com/'           'WebDriver'           'failed' || ok=1
    session_check "$1" || ok=1

    return $ok
}

# A scripted session: open a page, snapshot it, click its link by ref and check where that led; then scroll and
# hover on CreepJS and check it still sees no headless or stealth signs.
#
# $1 base The service's base URL
#
# Returns 0 if both pass
session_check() {
    local base="$1"
    local id
    local ref
    local out
    local ok=0

    id=$(curl -s --max-time 120 -X POST "${base}/session" -d '{"url":"https://example.com/"}' \
        | grep -o '"session": "s_[0-9a-f]*"' | grep -o 's_[0-9a-f]*' || true)

    if [[ -z "${id}" ]]; then
        log '  FAILED: Session (open)'

        return 1
    fi

    ref=$(curl -s --max-time 60 -X POST "${base}/session/${id}" -d '{"action":"snapshot"}' \
        | grep -o 'link [^[]*\[ref=[a-z0-9]*\]' | head -n 1 | grep -o 'ref=[a-z0-9]*' | cut -d= -f2 || true)
    out=$(curl -s --max-time 60 -X POST "${base}/session/${id}" -d "{\"action\":\"click\",\"ref\":\"${ref}\"}" || true)

    if ! grep -q '"url": "https://www.iana.org' <<<"${out}"; then
        log '  FAILED: Session (snapshot, click by ref)'
        ok=1
    fi

    curl -s --max-time 120 -X POST "${base}/session/${id}" \
        -d '{"action":"goto","url":"https://abrahamjuliot.github.io/creepjs/","wait":3000}' >/dev/null || true
    curl -s --max-time 60 -X POST "${base}/session/${id}" -d '{"action":"scroll","by":600}' >/dev/null || true
    curl -s --max-time 60 -X POST "${base}/session/${id}" \
        -d '{"action":"hover","selector":"body","timeout":5000}' >/dev/null || true
    out=$(curl -s --max-time 60 -X POST "${base}/session/${id}" -d '{"action":"read","format":"text"}' || true)
    curl -s --max-time 30 -X DELETE "${base}/session/${id}" >/dev/null || true

    if ! grep -qE '(^|[^0-9])0% headless' <<<"${out}" || ! grep -qE '(^|[^0-9])0% stealth' <<<"${out}"; then
        log '  FAILED: Session (CreepJS after input)'
        ok=1
    fi

    return "${ok}"
}

# -------------------------------------------------------------------------------------------------
# Build
# -------------------------------------------------------------------------------------------------

log "Update started${deps:+ (npm: $deps)}"

base_before=$(docker image inspect "$BASE" -f '{{.Id}}' 2>/dev/null || echo none)
docker pull -q "$BASE" >/dev/null
base_after=$(docker image inspect "$BASE" -f '{{.Id}}')

if [[ -n $deps ]]; then
    # npm runs in the base image, so the host needs no Node
    packages=()
    [[ $deps != all ]] && packages=("$deps")

    docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp -e NPM_CONFIG_UPDATE_NOTIFIER=false -v "$PWD:/app" -w /app "$BASE" \
        npm update "${packages[@]}" --package-lock-only --no-audit --no-fund >/dev/null
fi

lock_changed=0
cmp -s package-lock.json "$work/package-lock.json" || lock_changed=1

if ! docker build --progress=plain --build-arg "REFRESH=$(date +%s)" -t "$IMAGE:candidate" . >"$work/build.log" 2>&1; then
    log 'Build FAILED; the service is unchanged. End of the build output:'
    tail -n 20 "$work/build.log" | tee -a "$LOG"
    exit 1
fi

live=$(versions "$IMAGE:latest")
new=$(versions "$IMAGE:candidate")

if [[ $force == 0 && $lock_changed == 0 && $base_before == "$base_after" && $live == "$new" ]]; then
    log "No updates ($live)"
    exit 0
fi

# -------------------------------------------------------------------------------------------------
# Test the new image in a container of its own, beside the running service
# -------------------------------------------------------------------------------------------------

log "Testing: $new"

mkdir -m 777 "$work/data"
docker run -d --name "$CANDIDATE" --shm-size 1g -p 127.0.0.1::3000 -v "$work/data:/data" "$IMAGE:candidate" >/dev/null
url="http://$(docker port "$CANDIDATE" 3000/tcp | head -n 1)"

if ! wait_healthy "$url" || ! smoke "$url"; then
    log "New image FAILED its checks; still running: $live"
    docker logs --tail 20 "$CANDIDATE" 2>&1 | tee -a "$LOG"
    exit 1
fi

docker rm -f "$CANDIDATE" >/dev/null

# -------------------------------------------------------------------------------------------------
# Switch, check the live service, and roll back if it is not well
# -------------------------------------------------------------------------------------------------

docker image inspect "$IMAGE:latest" >/dev/null 2>&1 && docker tag "$IMAGE:latest" "$IMAGE:previous"
docker tag "$IMAGE:candidate" "$IMAGE:latest"
docker compose up -d >/dev/null 2>&1

url="http://$(docker compose port patchright 3000)"

if ! wait_healthy "$url" || ! check "$url" 'Markdown (live)' '/?fresh=1&markdown=https://example.com/' 'Example Domain'; then
    log 'Live service FAILED after the switch: rolling back'
    docker tag "$IMAGE:previous" "$IMAGE:latest"
    docker compose up -d >/dev/null 2>&1
    wait_healthy "$url" && log "Rolled back to: $live" || log 'Rollback did not come up healthy: check docker compose logs'
    exit 1
fi

keep_lock=1
log "Updated: $live -> $new"

# Images this replaced (now untagged); the build cache is left to Docker
docker image prune -f --filter label=app=$IMAGE >/dev/null
