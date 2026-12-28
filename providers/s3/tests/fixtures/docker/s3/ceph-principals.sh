#!/bin/sh
# The policies of the Ceph fixture's three users (tests/fixtures/docker/s3/README.md), which ceph-start.sh makes, through the
# gateway's own IAM API as the account's root. PutUserPolicy replaces the policy, so a second run changes nothing.
#
#   ceph-principals.sh <endpoint>
#
# The endpoint is an IP address: Ceph would read the service's name as a bucket name (row A67).
set -eu

ENDPOINT="$1"
: "${S3_ROOT_ACCESS_KEY:?set S3_ROOT_ACCESS_KEY}"
: "${S3_ROOT_SECRET_KEY:?set S3_ROOT_SECRET_KEY}"

policies=0
for name in studio-browse studio-scoped studio-getonly; do
  answer="$(curl -sS -w ' %{http_code}' --aws-sigv4 aws:amz:us-east-1:iam --user "$S3_ROOT_ACCESS_KEY:$S3_ROOT_SECRET_KEY" \
    --data-urlencode Action=PutUserPolicy --data-urlencode "UserName=$name" --data-urlencode "PolicyName=$name" \
    --data-urlencode "PolicyDocument@/s3/policies/$name.json" "$ENDPOINT/")"
  case "$answer" in
    *" 200") policies=$((policies + 1)) ;;
    *)
      echo "ceph-principals.sh: PutUserPolicy $name answered $answer" >&2
      exit 1
      ;;
  esac
done
echo "ceph-principals.sh: $policies policies"
