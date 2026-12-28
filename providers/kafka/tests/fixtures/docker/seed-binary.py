#!/usr/bin/env python3
"""Writes the records of the Kafka fixture that the console producer cannot.

  seed-binary.py BOOTSTRAP    such as kafka:19092 from the compose network

- `bytes` offset 1, the value 0xff 0xfe 0x00 0x01, which is not valid UTF-8: kafka-console-producer.sh re-encodes
  invalid UTF-8 to U+FFFD (measured 2026-09-23);
- `txn`, one committed and one aborted transaction of two records each, so a read shows what READ_COMMITTED keeps and
  that no transaction marker becomes a row.

Run it once after seed.sh beside this file has created both topics, through the kafka-seed-binary service of the
compose file beside it, which installs confluent-kafka from seed-binary.requirements.txt with pinned hashes. It
creates no topic: a missing one stops it before anything is written. The seed appends, so a second run on a seeded
broker stops at the `bytes` offset check, after writing one more record there. Any delivery or transaction error
exits non-zero.
"""

import json
import sys

from confluent_kafka import KafkaException, Producer

TIMEOUT_S = 30
TOPICS = ("bytes", "txn")
BYTES_VALUE = bytes([0xFF, 0xFE, 0x00, 0x01])


def fail(message):
    print(f"seed-binary: {message}", file=sys.stderr)
    sys.exit(1)


def record(txn, n):
    # The same bytes JSON.stringify({ txn, n }) gives: no spaces.
    return json.dumps({"txn": txn, "n": n}, separators=(",", ":")).encode()


class Deliveries:
    """Collects every delivery report, so a flush is followed by a check that each record reached the broker."""

    def __init__(self):
        self.reports = []

    def __call__(self, error, message):
        self.reports.append((error, message))

    def take(self, producer, what, expected):
        remaining = producer.flush(TIMEOUT_S)
        if remaining != 0:
            fail(f"{what}: {remaining} records still undelivered after {TIMEOUT_S} s")
        reports, self.reports = self.reports, []
        errors = [str(error) for error, _ in reports if error is not None]
        if errors:
            fail(f"{what}: delivery failed: {'; '.join(errors)}")
        if len(reports) != expected:
            fail(f"{what}: {len(reports)} delivery reports, expected {expected}")
        return [message for _, message in reports]


def main(argv):
    if len(argv) != 2 or argv[1] == "":
        fail("the bootstrap address is required: seed-binary.py BOOTSTRAP, such as kafka:19092")
    bootstrap = argv[1]
    common = {"bootstrap.servers": bootstrap, "allow.auto.create.topics": False}

    deliveries = Deliveries()
    producer = Producer({**common, "client.id": "libredb-seed", "on_delivery": deliveries})
    present = producer.list_topics(timeout=TIMEOUT_S).topics
    missing = [topic for topic in TOPICS if topic not in present]
    if missing:
        fail(f"topics {', '.join(missing)} do not exist on {bootstrap}: run seed.sh first")

    producer.produce("bytes", value=BYTES_VALUE)
    (written,) = deliveries.take(producer, "bytes", 1)
    if written.offset() != 1:
        fail(f"bytes record written at offset {written.offset()}, not 1: run the seed once per fresh broker")
    print("seeded bytes offset 1")

    transactional = Producer(
        {
            **common,
            "client.id": "libredb-seed-txn",
            "enable.idempotence": True,
            "transactional.id": "libredb-seed-txn",
            "on_delivery": deliveries,
        }
    )
    transactional.init_transactions(TIMEOUT_S)

    transactional.begin_transaction()
    transactional.produce("txn", value=record("committed", 1))
    transactional.produce("txn", value=record("committed", 2))
    deliveries.take(transactional, "committed transaction", 2)
    transactional.commit_transaction(TIMEOUT_S)

    # Flushed before the abort, so both records are in the log under the aborted transaction, as a read must see them.
    transactional.begin_transaction()
    transactional.produce("txn", value=record("aborted", 3))
    transactional.produce("txn", value=record("aborted", 4))
    deliveries.take(transactional, "aborted transaction", 2)
    transactional.abort_transaction(TIMEOUT_S)
    print("seeded txn")


if __name__ == "__main__":
    try:
        main(sys.argv)
    except KafkaException as error:
        fail(str(error))
