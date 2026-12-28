#!/bin/sh
# Loads the data, then serves it.
set -eu
rm -f /dev/shm/sr* /fixture/.ready
fixture-seed &
while [ ! -f /fixture/.ready ]; do
  kill -0 $! || exit 1
  sleep 0.2
done
exec gnmi_server "$@"
