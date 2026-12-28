"""Writes the fixture's data, running.json and operational.json, for a number of interfaces and a size of the large leaf."""
import json
import sys

COUNT, LARGE = int(sys.argv[1]), int(sys.argv[2])
# Key values that break code which joins and splits paths as text.
NAMES = ["a/b", "a]b[c", "a=b", 'a"b', "a'b", "a\\b", "a b", "a,b", "a%2Fb", "", "\u011f\U0001f600", "*", "..."]
ETHERNET = "iana-if-type:ethernetCsmacd"


def interfaces(part):
    rows = ({"name": f"Ethernet1/{i}", **part(i, f"Ethernet1/{i}")} for i in range(COUNT))
    return {"interface": list(rows)}


def config(i, name):
    description = f"port {i} \U0001f600 uplink"
    return {"config": {"name": name, "type": ETHERNET, "mtu": 1500, "description": description, "enabled": True}}


def state(i, name):
    counters = {"in-octets": "18446744073709551615", "out-octets": str(i), "in-pkts": "1", "out-pkts": "2"}
    status = {"ifindex": i, "admin-status": "UP", "oper-status": "DOWN" if i % 2 else "UP"}
    return {"state": {"name": name, "type": ETHERNET, "mtu": 1500, "enabled": True, **status, "counters": counters}}


TYPES = {
    "int64-min": "-9223372036854775808",
    "uint64-max": "18446744073709551615",
    "decimal": "9.223372036854775807",
    "boolean": True,
    "small": 7,
    "text": "<b>text</b>",
    "bytes": "AAEC/w==",
    "kind": "round",
    "flag": [None],
    "tags": ["zeta", "alpha", "mid"],
    "libredb-gnmi-augment:small": "another module's leaf",
}
RUNNING = {
    "openconfig-interfaces:interfaces": interfaces(config),
    "libredb-gnmi-fixture:top": {
        "types": TYPES,
        "odd": [{"name": name, "value": f"value of {name}"} for name in NAMES],
        "pair": [
            {"vrf": "blue", "id": 1, "value": "x", "deep": {"deeper": {"leaf": "bottom"}}},
            {"vrf": "blue", "id": 2},
            {"vrf": "red/1", "id": 1},
        ],
        "large": "L" * LARGE,
        "login": {"user": "admin", "password": "fixture-secret-password", "password-version": 3},
        "secret": {"token": "fixture-secret-token"},
        "libredb-gnmi-augment:added": {"note": "outer", "inner": {"note": "inner"}},
    },
}
OPERATIONAL = {
    "openconfig-interfaces:interfaces": interfaces(state),
    "libredb-gnmi-fixture:top": {
        "types": {"counters": ["1", "18446744073709551615"]},
        "events": [{"text": "same"}, {"text": "same"}, {"text": "other"}],
    },
}

for file, data in (("running.json", RUNNING), ("operational.json", OPERATIONAL)):
    with open(file, "w", encoding="utf-8") as out:
        json.dump(data, out, ensure_ascii=False)
