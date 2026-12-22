#!/usr/bin/env bash
#
# Bumps the pinned container image tags in the compose files, the Dockerfile and
# .nvmrc to the newest release / release-candidate in each registry.
#
# Lives here rather than inline in update-docker-images.yml so that shellcheck and
# pre-commit actually cover it.
#
# Usage: DRY_RUN=1 .github/scripts/update-docker-images.sh

set -euo pipefail

DRY_RUN="${DRY_RUN:-0}"

# Tags we are willing to move to. GHCR carries thousands of per-branch
# and per-commit builds (`4.3.2-5d2507e3`,
# `4.4.0-pre-alpha.15-l91r3-...`); matching only clean release and
# release-candidate tags keeps those out of the pin.
RELEASE_TAG_PATTERN='^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$'

# The Dockerfile and .nvmrc track the same Node line, so the bump stays
# inside the current major rather than jumping LTS lines unattended.
NODE_MAJOR="$(sed -E 's/^([0-9]+)\..*/\1/' .nvmrc)"

# tests/docker-compose-proof-server-dynamic.yml is left out on purpose: its proof
# server has to match the ledger the live networks run, not the newest release.
COMPOSE_FILES=(
  docker-compose.yml
  tests/docker-compose-dynamic.yml
)

log() { printf '%s\n' "$*"; }

# Sort key giving semver precedence: a release outranks its
# pre-releases, and numeric pre-release identifiers compare numerically
# (rc.2 < rc.10) rather than as strings. `sort -V` gets both of these
# backwards for `-rc.N` tags.
semver_key() {
  awk '{
    n = split($0, a, "-")
    core = a[1]
    pre = ""
    for (i = 2; i <= n; i++) pre = (pre == "" ? a[i] : pre "-" a[i])
    split(core, b, ".")
    key = sprintf("%010d.%010d.%010d", b[1], b[2], b[3])
    if (pre == "") { print key " 1 " $0; next }
    m = split(pre, parts, ".")
    s = ""
    for (i = 1; i <= m; i++)
      s = s (parts[i] ~ /^[0-9]+$/ ? sprintf("%010d", parts[i]) : parts[i]) "."
    print key " 0 " s " " $0
  }'
}

# Highest version on stdin, by semver precedence. Empty in, empty out.
latest_version() { semver_key | sort | tail -1 | awk '{print $NF}'; }

# True when $1 is strictly newer than $2.
is_newer() {
  [ -n "$1" ] || return 1
  [ "$1" != "$2" ] || return 1
  [ "$(printf '%s\n%s\n' "$1" "$2" | latest_version)" = "$1" ]
}

# GHCR rejects a raw GITHUB_TOKEN as a registry bearer token — that is
# why every lookup here used to come back null. It has to be exchanged
# for a per-repository pull token first.
ghcr_tags() {
  repo="$1"
  token="$(curl -fsSL -u "x-access-token:${GITHUB_TOKEN}" \
    "https://ghcr.io/token?service=ghcr.io&scope=repository:${repo}:pull" | jq -r '.token')"
  if [ -z "$token" ] || [ "$token" = "null" ]; then
    log "ERROR: could not obtain a GHCR pull token for ${repo}" >&2
    return 1
  fi

  # A page caps out at 1000 tags, well short of these repositories
  # (midnight-node has >31k), so the newest release is only reachable
  # by following the Link header to the end.
  url="https://ghcr.io/v2/${repo}/tags/list?n=1000"
  while [ -n "$url" ]; do
    hdr="$(mktemp)"
    body="$(curl -fsSL -D "$hdr" -H "Authorization: Bearer ${token}" "$url")"
    printf '%s\n' "$body" | jq -r '.tags[]?'
    next="$(tr -d '\r' < "$hdr" | sed -n 's/^[Ll]ink: *<\([^>]*\)>.*rel="next".*/\1/p' | head -1)"
    rm -f "$hdr"
    case "$next" in
      '')    url='' ;;
      http*) url="$next" ;;
      *)     url="https://ghcr.io${next}" ;;
    esac
  done
}

dockerhub_tags() {
  url="https://registry.hub.docker.com/v2/repositories/library/$1/tags/?page_size=100"
  while [ -n "$url" ] && [ "$url" != "null" ]; do
    page="$(curl -fsSL "$url")"
    printf '%s\n' "$page" | jq -r '.results[]?.name'
    url="$(printf '%s\n' "$page" | jq -r '.next')"
  done
}

# Digest for a Docker Hub tag, so the Dockerfile keeps its `@sha256:`
# pin instead of being rewritten to a bare, unpinned tag.
dockerhub_digest() {
  token="$(curl -fsSL \
    "https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/$1:pull" \
    | jq -r '.token')"
  curl -fsSL -o /dev/null -D - \
    -H "Authorization: Bearer ${token}" \
    -H 'Accept: application/vnd.oci.image.index.v1+json' \
    -H 'Accept: application/vnd.docker.distribution.manifest.list.v2+json' \
    -H 'Accept: application/vnd.docker.distribution.manifest.v2+json' \
    "https://registry-1.docker.io/v2/library/$1/manifests/$2" \
    | tr -d '\r' | sed -n 's/^[Dd]ocker-[Cc]ontent-[Dd]igest: *//p' | head -1
}

# Current tag for an image, from the first compose file that pins it.
current_tag() {
  for file in "${COMPOSE_FILES[@]}"; do
    [ -f "$file" ] || continue
    found="$(sed -nE "s|^[[:space:]]*image:[[:space:]]*\"?$1:([^\"[:space:]]+)\"?.*|\1|p" "$file" | head -1)"
    if [ -n "$found" ]; then printf '%s\n' "$found"; return 0; fi
  done
  return 0
}

# Replace the *whole* tag, not just its numeric prefix. The previous
# `[0-9.]*` pattern stopped at the first hyphen, so bumping
# `midnight-indexer:4.4.0-pre-alpha.15-...` rewrote only the `4.4.0`
# and left the stale pre-release suffix welded onto the new version.
replace_tag() {
  for file in "${COMPOSE_FILES[@]}"; do
    [ -f "$file" ] || continue
    tmp="$(mktemp)"
    sed -E "s|(^[[:space:]]*image:[[:space:]]*\"?$1):[^\"[:space:]]+|\1:$2|" "$file" > "$tmp"
    if [ "${DRY_RUN}" = "1" ]; then rm -f "$tmp"; else mv "$tmp" "$file"; fi
  done
}

update_image() {
  label="$1"; image="$2"; latest="$3"
  current="$(current_tag "$image")"
  if [ -z "$latest" ]; then
    log "  ${label}: SKIP — no tag matched ${RELEASE_TAG_PATTERN}"
  elif is_newer "$latest" "$current"; then
    replace_tag "$image" "$latest"
    log "  ${label}: ${current} -> ${latest}"
  else
    log "  ${label}: ${current} — already current (newest candidate: ${latest})"
  fi
  return 0
}

# Takes `<org>/<image>`: the proof server is published only to the legacy hyphenated org.
update_ghcr_image() {
  tags="$(ghcr_tags "$1" || true)"
  latest="$(printf '%s\n' "$tags" | grep -E "$RELEASE_TAG_PATTERN" | latest_version || true)"
  update_image "${1##*/}" "ghcr.io/$1" "$latest"
}

update_node() {
  latest="$(dockerhub_tags node | grep -E "^${NODE_MAJOR}\.[0-9]+\.[0-9]+$" | latest_version || true)"
  current="$(sed -nE 's|^FROM node:([^@[:space:]]+).*|\1|p' Dockerfile | head -1)"
  if ! is_newer "$latest" "$current"; then
    log "  node: ${current} — already current on the ${NODE_MAJOR}.x line (newest: ${latest:-none})"
    return 0
  fi
  digest="$(dockerhub_digest node "$latest" || true)"
  if [ -z "$digest" ]; then
    log "  node: SKIP — could not resolve a digest for ${latest}"
    return 0
  fi
  if [ "${DRY_RUN}" != "1" ]; then
    tmp="$(mktemp)"
    sed -E "s|^FROM node:.*|FROM node:${latest}@${digest}|" Dockerfile > "$tmp"
    mv "$tmp" Dockerfile
    printf '%s\n' "$latest" > .nvmrc
  fi
  log "  node: ${current} -> ${latest}@${digest} (.nvmrc kept in sync)"
}

if [ "${DRY_RUN}" = "1" ]; then log "DRY RUN — no files will be written"; fi
log "Checking pinned image versions..."

update_node
update_image postgres postgres \
  "$(dockerhub_tags postgres | grep -E '^[0-9]+$' | sort -n | tail -1 || true)"
update_ghcr_image midnight-ntwrk/proof-server
update_ghcr_image midnightntwrk/midnight-indexer
update_ghcr_image midnightntwrk/midnight-node

log ""
log "Resulting diff:"
git --no-pager diff --stat
