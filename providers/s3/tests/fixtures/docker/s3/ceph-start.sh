#!/bin/bash
# The Ceph fixture's one container (tests/fixtures/docker/s3/README.md): on the first start it makes the cluster's monitor
# and OSD, an account and its four users, and on every start it runs the daemons, the RADOS Gateway in the foreground.
# quay.io/ceph/ceph carries the daemons and no script that starts a cluster, so this is that script. Each part is marked
# when it is complete, so a restarted container keeps its cluster and an interrupted first start is made again.
#
# The users are made here and not by ceph-principals.sh, because only radosgw-admin, which speaks to the cluster and not
# to the gateway, gives a user a key pair of ours: the IAM call CreateAccessKey answers a random one.
set -eu

: "${S3_ROOT_ACCESS_KEY:?set S3_ROOT_ACCESS_KEY}"
: "${S3_ROOT_SECRET_KEY:?set S3_ROOT_SECRET_KEY}"
MON=/var/lib/ceph/mon/ceph-a
OSD=/var/lib/ceph/osd/ceph-0
USERS=/var/lib/ceph/radosgw/users-made
ACCOUNT=RGW15100000000000001
AS=(--setuser ceph --setgroup ceph)

if [ ! -e "$MON/made" ]; then
  rm -rf "$MON" "$OSD" "$USERS" /tmp/monmap
  install -d -o ceph -g ceph "$MON"
  monmaptool --create --fsid "$(ceph-conf --lookup fsid)" --addv a '[v2:127.0.0.1:3300/0]' /tmp/monmap
  ceph-mon "${AS[@]}" --mkfs -i a --monmap /tmp/monmap
  touch "$MON/made"
fi
ceph-mon "${AS[@]}" -i a

if [ ! -e "$OSD/made" ]; then
  rm -rf "$OSD"
  install -d -o ceph -g ceph "$OSD"
  uuid="$(cat /proc/sys/kernel/random/uuid)"
  id="$(ceph osd new "$uuid")"
  if [ "$id" != 0 ]; then
    echo "ceph-start.sh: an interrupted first start left OSD 0 behind; reset the server with rm -s -f -v" >&2
    exit 1
  fi
  ceph-osd "${AS[@]}" -i 0 --mkfs --osd-uuid "$uuid"
  touch "$OSD/made"
fi
ceph-osd "${AS[@]}" -i 0

# user <name> <secret> [radosgw-admin arguments...]: a user of the account, unless it is there.
user() {
  name="$1"
  secret="$2"
  shift 2
  if radosgw-admin user info --uid "$name" >/dev/null 2>&1; then return 0; fi
  radosgw-admin user create --uid "$name" --display-name "$name" --account-id "$ACCOUNT" \
    --access-key "$name" --secret-key "$secret" "$@" >/dev/null
}

if [ ! -e "$USERS" ]; then
  # An account, not four users of their own: a user without one lists only the buckets it owns, whatever its policy says.
  radosgw-admin account get --account-id "$ACCOUNT" >/dev/null 2>&1 ||
    radosgw-admin account create --account-id "$ACCOUNT" --account-name libredb >/dev/null
  user "$S3_ROOT_ACCESS_KEY" "$S3_ROOT_SECRET_KEY" --account-root
  user studio-browse 'Browse123pass!'
  user studio-scoped 'Scoped123pass!'
  user studio-getonly 'Getonly123pass!'
  touch "$USERS"
fi

exec radosgw "${AS[@]}" -f -n client.rgw.a
