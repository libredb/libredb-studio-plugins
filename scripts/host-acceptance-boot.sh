#!/usr/bin/env bash
# Boots the latest released libredb-studio with this repository's providers/<name> as its bundled package, on
# 127.0.0.1:<port>, and returns once the host answers /api/health and its log admits the package at this repository's
# version (scripts/host-acceptance.ts holds the rules). The server keeps running in its own process group, whose
# leader's pid is written to <log>.pid for the caller's trap: kill -- "-$(cat <log>.pid)".
#
# The caller exports the server's JWT_SECRET, ADMIN_EMAIL, ADMIN_PASSWORD, USER_EMAIL and USER_PASSWORD, made for the
# run; this script prints none of them. The release is read from the public npm registry and GitHub release, with no
# token. STUDIO_VERSION names a release instead of the latest one.
#
# Usage: bash scripts/host-acceptance-boot.sh providers/<name> <port> <log>
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: bash scripts/host-acceptance-boot.sh providers/<name> <port> <log>" >&2
  exit 2
fi
directory="$1"
port="$2"
log="$3"
for variable in JWT_SECRET ADMIN_EMAIL ADMIN_PASSWORD USER_EMAIL USER_PASSWORD; do
  if [ -z "${!variable:-}" ]; then
    echo "$variable is not set: the caller makes the server's credentials for the run" >&2
    exit 1
  fi
done

version="${STUDIO_VERSION:-$(npm view @libredb/studio version)}"
archive_name="libredb-studio-standalone-$version-linux-x64.tar.gz"
work="$(mktemp -d)"
release="https://github.com/libredb/libredb-studio/releases/download/$version"
curl -fsSL --retry 3 -o "$work/$archive_name" "$release/$archive_name"
curl -fsSL --retry 3 -o "$work/SHA256SUMS" "$release/SHA256SUMS"

payload="$(bun scripts/host-acceptance.ts stage "$work/$archive_name" "$work/SHA256SUMS" "$directory" "$work/payload")"
npx --yes "@libredb/studio@$version" providers lock --dir "$payload/providers"
repacked="$work/$archive_name"
rm -f "$repacked"
tar -czf "$repacked" -C "$(dirname "$payload")" "$(basename "$payload")"

setsid npx --yes "@libredb/studio@$version" --archive "$repacked" --port "$port" --host 127.0.0.1 > "$log" 2>&1 &
echo "$!" > "$log.pid"
up=""
end=$((SECONDS + 180))
while [ "$SECONDS" -lt "$end" ]; do
  if curl -fs -o /dev/null "http://127.0.0.1:$port/api/health"; then
    up=yes
    break
  fi
  sleep 1
done
if [ -z "$up" ]; then
  echo "NOT MEASURED: libredb-studio $version did not answer /api/health on 127.0.0.1:$port within 180 s." >&2
  tail -n 50 "$log" >&2
  exit 1
fi
bun scripts/host-acceptance.ts admitted "$log" "$directory"
