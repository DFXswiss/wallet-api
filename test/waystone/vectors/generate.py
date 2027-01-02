"""Writes shrincs.json and wayscript.json (README.md of this directory).

The signatures come from the reference implementations of the two signature drafts, unchanged and at the pinned commits;
the leaf, tree and signature message are written here from the text of bip-waystone.md and bip-wayscript.md, on their own
and not from the code of this service. The keys are test keys derived from fixed labels: worthless and public.

    python3 -I generate.py <bip-schnorr-secp521r1/reference.py> <bip-0363/impl/shrincs.py> <output directory>
"""

import hashlib
import importlib.util
import json
import os
import sys


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


p521 = load("p521_reference", sys.argv[1])
shrincs = load("shrincs_reference", sys.argv[2])
output_directory = sys.argv[3]


def sha256(data):
    return hashlib.sha256(data).digest()


def tagged(tag, data):
    t = sha256(tag.encode())
    return sha256(t + t + data)


# BIP 340

P = 2**256 - 2**32 - 977
N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
G = (
    0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8,
)


def add(a, b):
    if a is None or b is None:
        return a or b
    if a[0] == b[0]:
        if a[1] != b[1]:
            return None
        slope = 3 * a[0] * a[0] * pow(2 * a[1], -1, P)
    else:
        slope = (b[1] - a[1]) * pow(b[0] - a[0], -1, P)
    x = (slope * slope - a[0] - b[0]) % P
    return (x, (slope * (a[0] - x) - a[1]) % P)


def mul(point, k):
    result = None
    while k:
        if k & 1:
            result = add(result, point)
        point = add(point, point)
        k >>= 1
    return result


def bip340_public(d):
    return mul(G, d)[0].to_bytes(32, "big")


def bip340_sign(message, d):
    point = mul(G, d)
    if point[1] & 1:
        d = N - d
    public = point[0].to_bytes(32, "big")
    t = (d ^ int.from_bytes(tagged("BIP0340/aux", bytes(32)), "big")).to_bytes(32, "big")
    k = int.from_bytes(tagged("BIP0340/nonce", t + public + message), "big") % N
    r = mul(G, k)
    if r[1] & 1:
        k = N - k
    rx = r[0].to_bytes(32, "big")
    e = int.from_bytes(tagged("BIP0340/challenge", rx + public + message), "big") % N
    return rx + ((k + e * d) % N).to_bytes(32, "big")


# Keys

BALANCED = 1
UNBALANCED = 0


class Key:
    def __init__(self, label, key_type, structure=(UNBALANCED, 3), state=None):
        self.type = key_type
        self.state = state
        self.public = bytes([key_type])
        if key_type & 0x01:
            self.d1 = int.from_bytes(sha256(f"{label}/secp256k1".encode()), "big") % N
            self.public += bip340_public(self.d1)
        if key_type & 0x02:
            wide = sha256(f"{label}/secp521r1/0".encode()) + sha256(f"{label}/secp521r1/1".encode())
            self.d5 = p521.scalar_to_bytes(int.from_bytes(wide, "big") % p521.n)
            self.public += p521.schnorr_pubkey_gen(self.d5)
        if key_type & 0x40:
            seed = hashlib.sha512(f"{label}/shrincs".encode()).digest()[:48]
            self.shrincs_secret, public = shrincs.shrincs_keygen(seed, bytes(structure))
            self.public += public

    def sign(self, message):
        body = b""
        if self.type & 0x01:
            signature = bip340_sign(message, self.d1)
            message = tagged("TapCombine", message + signature)
            body += signature
        if self.type & 0x02:
            signature = p521.schnorr_sign(message, self.d5, bytes(32))
            message = tagged("TapCombine", message + signature)
            body += signature
        if self.type & 0x40:
            body += shrincs.shrincs_sign(message, b"bitcoin0", self.shrincs_secret, self.state, None)
        return body


# Transactions, bip-waystone.md and bip-wayscript.md


def u32(value):
    return value.to_bytes(4, "little")


def u64(value):
    return value.to_bytes(8, "little")


def compact(value):
    if value < 0xFD:
        return bytes([value])
    return b"\xfd" + value.to_bytes(2, "little")


def var(data):
    return compact(len(data)) + data


def push(data):
    return (bytes([len(data)]) if len(data) <= 75 else b"\x4c" + bytes([len(data)])) + data


def leaf_hash(script):
    return tagged("TapLeaf", b"\xc2" + var(script))


def branch(a, b):
    return tagged("TapBranch", min(a, b) + max(a, b))


def script_pubkey(root):
    return b"\x52\x20" + root


def serialize(tx, witnesses=None):
    out = u32(tx["version"]) + (b"\x00\x01" if witnesses else b"")
    out += compact(len(tx["inputs"]))
    for txid, vout, sequence in tx["inputs"]:
        out += txid + u32(vout) + b"\x00" + u32(sequence)
    out += compact(len(tx["outputs"]))
    for amount, script in tx["outputs"]:
        out += u64(amount) + var(script)
    for witness in witnesses or []:
        out += compact(len(witness)) + b"".join(var(element) for element in witness)
    return out + u32(tx["lock_time"])


def signature_message(tx, prevouts, annexes, index, hash_type, script, path, public):
    base = hash_type & 3
    acp = hash_type & 0x80
    msg = bytes([hash_type]) + u32(tx["version"]) + u32(tx["lock_time"])
    if not acp:
        msg += sha256(b"".join(txid + u32(vout) for txid, vout, _ in tx["inputs"]))
        msg += sha256(b"".join(u64(amount) for amount, _ in prevouts))
        msg += sha256(b"".join(var(spk) for _, spk in prevouts))
        msg += sha256(b"".join(u32(sequence) for _, _, sequence in tx["inputs"]))
        msg += sha256(b"".join(var(annex or b"") for annex in annexes))
    if base == 1:
        msg += sha256(b"".join(u64(amount) + var(spk) for amount, spk in tx["outputs"]))
    annex = annexes[index]
    msg += bytes([2 + (1 if annex else 0)])
    if acp:
        txid, vout, sequence = tx["inputs"][index]
        amount, spk = prevouts[index]
        msg += txid + u32(vout) + u64(amount) + var(spk) + u32(sequence)
        if annex:
            msg += sha256(var(annex))
    else:
        msg += u32(index)
    if base == 3:
        amount, spk = tx["outputs"][index]
        msg += sha256(u64(amount) + var(spk))
    msg += tagged("TapLeafPath", leaf_hash(script) + path)
    return msg + public + b"\xff\xff\xff\xff"


def spend(name, key, hash_type=1, tree=False, annex=None, other_annex=None):
    """Input 1 of a transaction with three inputs and two outputs; input 2 spends another P2MR output, input 0 none."""
    script = push(key.public) + b"\xac"
    path = leaf_hash(b"\x51") if tree else b""
    root = branch(leaf_hash(script), path) if tree else leaf_hash(script)
    tx = {
        "version": 2,
        "inputs": [
            (sha256(b"a"), 0, 0xFFFFFFFD),
            (sha256(b"b"), 1, 0xFFFFFFFD),
            (sha256(b"c"), 70000, 144),
        ],
        "outputs": [(11000, script_pubkey(leaf_hash(b"\x51"))), (12000, b"\x00\x14" + bytes(20))],
        "lock_time": 101,
    }
    prevouts = [
        (5000, b"\x00\x14" + bytes(range(20))),
        (2100000000000000, script_pubkey(root)),
        (9000, script_pubkey(leaf_hash(b"\x51"))),
    ]
    annexes = [None, annex, other_annex]
    message = signature_message(tx, prevouts, annexes, 1, hash_type, script, path, key.public)
    sig_hash = tagged("TapSighash", b"\x01" + message)
    witness = [key.sign(sig_hash) + bytes([hash_type]), script, b"\xc2" + path]
    return {
        "name": name,
        "unsignedTx": serialize(tx).hex(),
        "prevouts": [{"amountSats": amount, "scriptPubKey": spk.hex()} for amount, spk in prevouts],
        "inputIndex": 1,
        "annexes": [None, None, other_annex.hex() if other_annex else None],
        "witness": [element.hex() for element in witness + ([annex] if annex else [])],
        "message": message.hex(),
        "sigHash": sig_hash.hex(),
    }


def wallet_payment(key, coins, amount):
    """A payment of the live path: inputs of the wallet's triple key, one payment, the change, SIGHASH_ALL."""
    script = push(key.public) + b"\xac"
    own = script_pubkey(leaf_hash(script))
    destination = script_pubkey(leaf_hash(b"\x51"))
    total = sum(sats for _, _, sats in coins)

    def build(fee):
        return {
            "version": 2,
            "inputs": [(bytes.fromhex(txid)[::-1], vout, 0xFFFFFFFD) for txid, vout, _ in coins],
            "outputs": [(amount, destination), (total - amount - fee, own)],
            "lock_time": 0,
        }

    # The fee is the virtual size, 1 sat/vB: from the real serialization with a witness of the known sizes.
    sized = [[bytes(5973), script, b"\xc2"]] * len(coins)
    weight = 3 * len(serialize(build(0))) + len(serialize(build(0), sized))
    fee = (weight + 3) // 4
    tx = build(fee)
    prevouts = [(sats, own) for _, _, sats in coins]
    witnesses = []
    for index in range(len(coins)):
        message = signature_message(tx, prevouts, [None] * len(coins), index, 1, script, b"", key.public)
        witnesses.append([key.sign(tagged("TapSighash", b"\x01" + message)) + b"\x01", script, b"\xc2"])
    assert [len(element) for element in witnesses[0]] == [5973, 150, 1]
    return {
        "publicKey": key.public.hex(),
        "scriptPubKey": own.hex(),
        "destinationScriptPubKey": destination.hex(),
        "utxos": [{"txid": txid, "vout": vout, "amountSats": sats} for txid, vout, sats in coins],
        "amountSats": amount,
        "feeSats": fee,
        "changeSats": total - amount - fee,
        "unsignedTx": serialize(tx).hex(),
        "signedTx": serialize(tx, witnesses).hex(),
        "txid": sha256(sha256(serialize(tx)))[::-1].hex(),
        "wtxid": sha256(sha256(serialize(tx, witnesses)))[::-1].hex(),
    }


def synthetic_spend(key):
    """The answer of POST /v1/wallet/waystone/regtest/prepare for a key (README.md, "Waystone regtest experiment")."""
    scripts = [push(key.public) + b"\xac", b"\x02\x90\x00\xb2\x75" + push(key.public) + b"\xac"]
    hashes = [leaf_hash(script) for script in scripts]
    root = branch(*hashes)
    own = script_pubkey(root)
    tx = {
        "version": 2,
        "inputs": [(sha256(b"dfx.swiss/waystone-regtest/synthetic-prevout/v1" + root), 0, 0xFFFFFFFD)],
        "outputs": [(99000, own), (0, b"\x6a\x1fdfx-waystone-regtest-experiment")],
        "lock_time": 0,
    }
    message = signature_message(tx, [(100000, own)], [None], 0, 1, scripts[0], hashes[1], key.public)
    sig_hash = tagged("TapSighash", b"\x01" + message)
    return {
        "publicKey": key.public.hex(),
        "leaves": [
            {
                "leafVersion": 0xC2,
                "script": script.hex(),
                "leafHash": hashes[index].hex(),
                "controlBlock": "c2" + hashes[1 - index].hex(),
            }
            for index, script in enumerate(scripts)
        ],
        "merkleRoot": root.hex(),
        "scriptPubKey": own.hex(),
        "unsignedTx": serialize(tx).hex(),
        "sigHash": sig_hash.hex(),
        "signature": (key.sign(sig_hash) + b"\x01").hex(),
    }


def shrincs_vectors():
    vectors = []
    cases = [
        ("stateful, unbalanced, first leaf (depth 1)", (UNBALANCED, 4), 0),
        ("stateful, unbalanced, last leaf (index 0)", (UNBALANCED, 4), 4),
        ("stateful, unbalanced, depth 11, index of 2 bytes", (UNBALANCED, 12), 10),
        ("stateful, unbalanced, depth 36, index of 4 bytes", (UNBALANCED, 40), 35),
        ("stateful, balanced, leaf 5 of 8", (BALANCED, 3), 5),
        ("stateless", (UNBALANCED, 1), None),
    ]
    for number, (name, structure, state) in enumerate(cases):
        seed = hashlib.sha512(f"dfx-waystone-test/shrincs/{number}".encode()).digest()[:48]
        secret, public = shrincs.shrincs_keygen(seed, bytes(structure))
        message = sha256(name.encode())[: 32 if number else 0]
        context = b"" if number == 1 else b"bitcoin0"
        signature = shrincs.shrincs_sign(message, context, secret, state, None)
        assert shrincs.shrincs_verify(message, signature, context, public)
        vectors.append(
            {
                "name": name,
                "publicKey": public.hex(),
                "message": message.hex(),
                "context": context.hex(),
                "signature": signature.hex(),
            }
        )
    return vectors


def write(name, value):
    with open(os.path.join(output_directory, name), "w", encoding="utf-8") as file:
        json.dump(value, file, indent=2)
        file.write("\n")


write("shrincs.json", shrincs_vectors())
print("shrincs.json", flush=True)

k1 = Key("dfx-waystone-test/k1", 0x01)
p5 = Key("dfx-waystone-test/p521", 0x02)
both = Key("dfx-waystone-test/both", 0x03)
hashes = Key("dfx-waystone-test/shrincs", 0x40, state=1)
k1_hashes = Key("dfx-waystone-test/k1-shrincs", 0x41, state=0)
p5_hashes = Key("dfx-waystone-test/p521-shrincs", 0x42, state=2)
triple = Key("dfx-waystone-test/triple", 0x43)
triple_stateful = Key("dfx-waystone-test/triple-stateful", 0x43, state=0)
annex = b"\x50annex"
spends = [
    spend("secp256k1, ALL", k1),
    spend("secp256k1, NONE, two leaves", k1, 0x02, tree=True),
    spend("secp256k1, SINGLE, annex", k1, 0x03, annex=annex),
    spend("secp256k1, ALL | ANYONECANPAY, annex", k1, 0x81, annex=annex),
    spend("secp256k1, NONE | ANYONECANPAY", k1, 0x82),
    spend("secp256k1, SINGLE | ANYONECANPAY, two leaves", k1, 0x83, tree=True),
    spend("secp256k1, ALL, both annexes, two leaves", k1, 0x01, tree=True, annex=annex, other_annex=b"\x50"),
    spend("secp521r1, ALL, two leaves", p5, 0x01, tree=True),
    spend("secp256k1 and secp521r1, SINGLE, the other annex", both, 0x03, other_annex=annex),
    spend("SHRINCS stateful, ALL", hashes),
    spend("secp256k1 and SHRINCS stateful, NONE", k1_hashes, 0x02),
    spend("secp521r1 and SHRINCS stateful, ALL", p5_hashes),
    spend("all three, SHRINCS stateful, ALL", triple_stateful),
    spend("all three, SHRINCS stateless, ALL, two leaves", triple, tree=True),
]
write(
    "wayscript.json",
    {
        "spends": spends,
        "walletPayment": wallet_payment(triple, [("11" * 32, 0, 20000), ("22" * 32, 1, 15000)], 25000),
        # Eight inputs, the most one payment has; 11000 sats and the fee need every one of them.
        "largestPayment": wallet_payment(triple, [(f"{index:02x}" * 32, 0, 3000) for index in range(1, 9)], 11000),
        "syntheticSpend": synthetic_spend(triple),
    },
)
print("wayscript.json", flush=True)
