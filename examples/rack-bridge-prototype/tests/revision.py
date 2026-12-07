"""Reopen saved Rack patches with independently packaged revisions of one score."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
from urllib.error import HTTPError
from urllib.request import urlopen
from zipfile import ZipFile

import roundtrip as lab


def unpack_bundle(bundle, dest):
    with ZipFile(bundle) as archive:
        archive.extractall(dest)
    return next(dest.glob("*/manifest.json")).parent


def revision(score, version, ports):
    source = lab.work / "sources" / version
    shutil.copytree(score, source)
    for name in ("manifest.json", "package.json"):
        path = source / name
        doc = json.loads(path.read_text())
        path.write_text(json.dumps(dict(doc, version=version)))
    (source / "signals.json").write_text(json.dumps(ports))
    package = lab.work / (version + ".pnds")
    subprocess.run([lab.PNDS / "MacOS/pnds", "pack", source, "--output", package], check=True)
    return unpack_bundle(package, lab.work / "versions" / version)


def start_score(score, unavailable=(), old=False):
    shared = lab.PNDS / "Resources/shared-libraries/node/node_modules/osc-min/dist/index.js"
    env = dict(os.environ, PNDS_OSC_TARGET="127.0.0.1:3333",
               PNDS_SHARED_LIBRARIES=json.dumps({"osc-min": {"path": str(shared)}}))
    child = lab.launch([lab.PNDS / "MacOS/node", score / "server.mjs", "--audio-mode", "external"],
                       score.parent.name + "-score.log", env=env, cwd=score)
    ports = json.loads((score / "signals.json").read_text())

    def connected():
        s = lab.state()
        return (s["online"] and s["ports"] == ports and not s["fault"]
                and set(s["unavailable"]) == set(unavailable))

    lab.wait(connected, 18)
    if old and lab.state()["rateHz"] == 40:
        lab.control(rateHz=100)
    lab.wait(lambda: lab.state()["rateHz"] == 100 and 80 <= (lab.state()["returnHz"] or 0) <= 120)
    return child


def read_patch(path):
    try:
        return json.loads(path.read_bytes())
    except (ValueError, UnicodeError):
        return json.loads(subprocess.check_output(["tar", "-xOf", path, "patch.json"]))


def slots(patch):
    return next(m for m in patch["modules"] if m["model"] == "Bridge4")["data"]["slots"]


def cables(patch):
    return sorted((c["id"], c["outputModuleId"], c["outputId"], c["inputModuleId"], c["inputId"])
                  for c in patch["cables"])


def snapshot(profile, original, matches):
    def saved():
        p = json.loads((profile / "autosave/patch.json").read_text())
        assert cables(p) == cables(original)
        return p if all(slots(p)[i] == port for i, port in matches.items()) else None
    return lab.wait(saved, 25)


def voltage(**expected):
    def matches():
        readings = lab.state()["inputs"]
        return all(k in readings and abs(readings[k] - v) < 0.00001 for k, v in expected.items())
    lab.wait(matches)


def perform(gain):
    lab.control(id="level", value=8)
    voltage(meter=8 * gain)
    for count in (1, 2, 3):
        lab.control(id="hit", value=1)
        voltage(hits=count)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    release = lab.ROOT / "release"
    parser.add_argument("--old-bundle", type=Path, default=release / "Rack-Bridge-Lab.pnds")
    parser.add_argument("--patch", type=Path, default=release / "PNDS-Loopback.vcv")
    args = parser.parse_args()
    for port, kind in [(3333, socket.SOCK_DGRAM), (6878, socket.SOCK_STREAM), (6879, socket.SOCK_STREAM)]:
        with socket.socket(socket.AF_INET, kind) as s:
            if kind == socket.SOCK_STREAM:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(("127.0.0.1", port))

    old = unpack_bundle(args.old_bundle, lab.work / "old")
    current = unpack_bundle(release / "Rack-Bridge-Lab.pnds", lab.work / "current")
    base = json.loads((current / "signals.json").read_text())
    out = dict(id="texture", name="Texture", kind="cv", dir="out")
    ret = dict(id="textureReturn", name="Texture Return", kind="cv", dir="in")
    renamed = {"level": "Brightness", "meter": "Light Return"}
    updated = [out, ret] + [dict(p, name=renamed.get(p["id"], p["name"]))
                            for p in reversed(base) if p["id"] != "hold"]
    version = json.loads((current / "manifest.json").read_text())["version"]
    major, minor, patch = map(int, version.split("."))
    prefix = f"{major}.{minor}.{patch + 1}-test."
    edited = revision(current, prefix + "1", updated)
    changes_to_hold = [
        ("kind", "cv", "hold"),
        ("id", "holdV2", "holdV2"),
        ("dir", "in", "hold"),
    ]
    incompatible = []
    for number, (key, value, unavailable) in enumerate(changes_to_hold, start=2):
        ports = [dict(p, **{key: value}) if p["id"] == "hold" else p for p in base]
        incompatible.append((key, unavailable, revision(current, prefix + str(number), ports)))
    original_hash = hashlib.sha256(args.patch.read_bytes()).hexdigest()
    initial = read_patch(args.patch)
    vca = next(m for m in initial["modules"] if m["model"] == "VCA-1")
    gain = next(p["value"] for p in vca["params"] if p["id"] == 0)
    evidence = []

    def record(case, **details):
        row = dict(case=case, **details)
        evidence.append(row)
        (lab.work / "results.json").write_text(json.dumps(evidence, ensure_ascii=False, indent=2))
        print(row, flush=True)

    def open_rack(label, path):
        profile = lab.work / label
        return lab.start_rack(profile, path), profile

    # Keep the original patch available for comparison after all cold and warm launches.
    full_file = lab.work / "existing.vcv"
    shutil.copy2(args.patch, full_file)
    rack, profile = open_rack("full", full_file)
    score = start_score(old, old=True)
    perform(gain)
    lab.control(id="hold", value=1)
    voltage(held=10)
    record("old score", oldVersion=json.loads((old / "manifest.json").read_text())["version"],
           cables=len(cables(initial)), originalSHA256=original_hash, returnV=8 * gain)
    lab.stop(score)

    score = start_score(edited, unavailable=["texture", "textureReturn"])
    lab.control(id="texture", value=9)
    voltage(held=0)
    perform(gain)
    assert "textureReturn" not in lab.state()["inputs"]
    labelled = {i: dict(p, name=renamed.get(p["id"], p["name"])) for i, p in enumerate(slots(initial))}
    updated_full = snapshot(profile, initial, labelled)
    record("rename, reorder, remove and add to full patch", cableEndpoints=cables(updated_full),
           slotIDs=[p["id"] for p in slots(updated_full)], out1=slots(updated_full)[4]["name"],
           in1=slots(updated_full)[0]["name"], heldV=0, returnV=8 * gain, hits=3, unavailable=lab.state()["unavailable"])
    lab.stop(score)
    for key, unavailable, project in incompatible:
        score = start_score(project, unavailable=[unavailable])
        if key != "dir":
            lab.control(id=unavailable, value=7)
        voltage(held=0)
        perform(gain)
        snapshot(profile, initial, {5: slots(initial)[5]})
        record("changed " + key, unavailable=lab.state()["unavailable"], oldGateV=0, oldReturnV=8 * gain)
        lab.stop(score)
    lab.stop(rack)

    # Reopen the serialized state after the edit. Reintroducing the same Gate reclaims its cable.
    post_edit = lab.work / "after-edit.vcv"
    post_edit.write_text(json.dumps(updated_full))
    rack, profile = open_rack("restored", post_edit)
    score = start_score(current)
    assert not lab.state()["outputs"]
    voltage(meter=0, held=0)
    lab.control(id="hold", value=1)
    voltage(held=10)
    lab.control(id="hold", value=0)
    voltage(held=0)
    snapshot(profile, initial, dict(enumerate(slots(initial))))
    try:
        lab.control(rateHz=40)
    except HTTPError as error:
        assert error.code == 400
    else:
        raise AssertionError("Removed rate control still accepts changes")
    with urlopen(lab.BASE) as response:
        assert b'id="rate"' not in response.read()
    record("reintroduce Gate and reopen", heldV=[10, 0], rateHz=lab.state()["rateHz"])
    lab.stop(score)
    lab.stop(rack)

    # A second old patch has only ever assigned its first three jacks in each direction.
    spare = read_patch(args.patch)
    for i in (3, 7):
        slots(spare)[i] = dict(id="", name="", kind="")
    spare["cables"] = [c for c in spare["cables"] if not
                       (c["outputModuleId"] == 1 and c["outputId"] == 3 or c["inputModuleId"] == 1 and c["inputId"] == 3)]
    spare_file = lab.work / "old-with-room.vcv"
    spare_file.write_text(json.dumps(spare))
    rack, profile = open_rack("room-in-old", spare_file)
    score = start_score(old, old=True)
    old_saved = snapshot(profile, spare, dict(enumerate(slots(spare))))
    lab.stop(score)
    lab.stop(rack)

    spare_file.write_text(json.dumps(old_saved))
    rack, profile = open_rack("room-in-new", spare_file)
    score = start_score(edited)
    lab.control(id="texture", value=7.125)
    voltage(textureReturn=0, held=0)
    perform(gain)
    allocated = dict(labelled)
    allocated[3] = {k: ret[k] for k in ("id", "name", "kind")}
    allocated[7] = {k: out[k] for k in ("id", "name", "kind")}
    available = snapshot(profile, spare, allocated)
    record("new ports on previously unused jacks", added=["IN 4", "OUT 4"],
           originalCables=len(cables(available)), unpatchedReturnV=0, oldGateV=0, returnV=8 * gain)
    lab.stop(score)
    lab.stop(rack)

    available["cables"].append(dict(id=max(c["id"] for c in available["cables"]) + 1,
                                    outputModuleId=1, outputId=3, inputModuleId=1, inputId=3, color="#76b6e1"))
    patched = lab.work / "new-pair-connected.vcv"
    patched.write_text(json.dumps(available))
    rack, profile = open_rack("new-pair", patched)
    score = start_score(edited)
    lab.control(id="texture", value=7.125)
    voltage(textureReturn=7.125, held=0)
    perform(gain)
    assert hashlib.sha256(args.patch.read_bytes()).hexdigest() == original_hash
    record("connect new pair independently", newCV=7.125, newReturnV=7.125, oldReturnV=8 * gain, oldHits=3, oldGateV=0)
    print("PASS. Evidence:", lab.work, flush=True)


if __name__ == "__main__":
    try:
        main()
    finally:
        for child in reversed(lab.children):
            lab.stop(child)
