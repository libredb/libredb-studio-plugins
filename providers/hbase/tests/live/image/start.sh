#!/bin/bash
# The server in the background, then its REST server in the foreground.
set -e
export HBASE_LOG_DIR=/data/logs HBASE_PID_DIR=/data HBASE_OPTS="-XX:+UseSerialGC"
mkdir -p "$HBASE_LOG_DIR"
HBASE_HEAPSIZE=768m /opt/hbase/bin/hbase master start > /data/logs/master.out 2>&1 &
HBASE_HEAPSIZE=512m exec /opt/hbase/bin/hbase rest start -p 8080 > /data/logs/rest.out 2>&1
