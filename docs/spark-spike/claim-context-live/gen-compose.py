# agent-resources: cpus=8 memory=16GiB disk=100GiB
"""Makes a compose file for the Spark part of the app harness alone: compose.spark.yml of
joshuakrueger-dfx/services (test/passkey-wallet-spark-full-stack-3) with the harness's bitcoind, without wallet-api,
its sync service and the tests, on a network of its own, with the ports a script on the host needs."""
import sys

import yaml

stack = sys.argv[1]
spark = yaml.safe_load(open(f"{stack}/compose.spark.yml"))
base = yaml.safe_load(open(f"{stack}/compose.yml"))
services = spark["services"]
for name in ("wallet-api", "wallet-sync", "tests"):
    services.pop(name)
bitcoind = dict(base["services"]["bitcoind"])
bitcoind["command"] = services["bitcoind"]["command"]
bitcoind["ports"] = ["127.0.0.1:18443:18443"]
services["bitcoind"] = bitcoind
services["spark-proxy"]["ports"] = [f"127.0.0.1:{p}:{p}" for p in (8535, 8536, 8537, 59049)]
services["spark-alice"]["ports"] = ["127.0.0.1:8080:8080"]
services["wallet-spark-db"]["ports"] = ["127.0.0.1:55433:5432"]
services["spark-postgres"]["ports"] = ["127.0.0.1:55434:5432"]
for service in services.values():
    for key in ("build",):
        if key in service and isinstance(service[key], dict) and service[key].get("context", "/").startswith("."):
            # A new mapping: services that share one in the source (a YAML anchor) each get their own.
            service[key] = {**service[key], "context": f"{stack}/" + service[key]["context"].lstrip("./")}
out = {
    "name": "spark-live",
    "networks": {"sandbox": {}},
    "volumes": {**spark["volumes"], "e2e-bitcoind": None},
    "services": services,
}
for key, value in spark.items():
    if key.startswith("x-"):
        out[key] = value
yaml.safe_dump(out, open(sys.argv[2], "w"), sort_keys=False)
