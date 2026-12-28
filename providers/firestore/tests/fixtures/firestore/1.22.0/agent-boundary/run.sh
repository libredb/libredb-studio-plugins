#!/bin/sh
# Starts the digest-pinned Firestore emulator 1.22.0 that boundary.json in this directory was recorded on, waits until
# it answers, and removes it:
#
#   sh tests/fixtures/firestore/1.22.0/agent-boundary/run.sh
#
# A fresh digest-pinned emulator, the image of the firestore service of the package's tests/fixtures/docker/compose.yml,
# on its own port and removed at the end. The emulator takes no credential, so none exists in this run. Run it under the
# team's docker lock; it touches only the container it names.
#
# The recorder that wrote boundary.json, Studio's legacy tests/live/firestore-agent-boundary.ts, seeded the emulator
# itself, left with Firestore's legacy provider and was not ported, so boundary.json is frozen evidence and this script
# records nothing; it keeps the emulator the capture was taken on.
set -eu
IMAGE="gcr.io/google.com/cloudsdktool/google-cloud-cli:587.0.0-emulators@sha256:8d8573471c489a409f03891d2c24d177fa531276184f7002b9a2d853d1b3ed54"
NAME="pr314-agent-firestore"
PORT=19384

cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup

docker run -d --name "$NAME" -p "127.0.0.1:$PORT:8080" "$IMAGE" \
  gcloud emulators firestore start --host-port=0.0.0.0:8080 --project=demo-libredb >/dev/null
i=0
until curl -fsS -o /dev/null 2>/dev/null "http://127.0.0.1:$PORT/"; do
  i=$((i + 1))
  [ "$i" -lt 120 ] || { echo "run.sh: $NAME never became ready" >&2; exit 1; }
  sleep 1
done
