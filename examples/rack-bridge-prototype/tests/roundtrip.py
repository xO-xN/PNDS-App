"""macOS integration test with a private Rack profile and the actual packaged PNDS project."""
import json
import os
from pathlib import Path
import socket
import struct
import subprocess
import sys
import tempfile
import time
from urllib.request import Request, urlopen
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
RACK = Path("/Applications/VCV Rack 2 Free.app/Contents")
PNDS = Path("/Applications/PNDS.app/Contents")
BASE = "http://127.0.0.1:6879/"
work = Path(tempfile.mkdtemp(prefix="pnds-rack-roundtrip-"))
children = []


def launch(command, log, **kwargs):
    with (work / log).open("wb") as output:
        child = subprocess.Popen(command, stdout=output, stderr=subprocess.STDOUT, **kwargs)
    children.append(child)
    return child


def stop(child):
    if child.poll() is None:
        child.terminate()
        try:
            child.wait(4)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def wait(check, seconds=8):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        try:
            result = check()
            if result:
                return result
        except (OSError, ValueError, KeyError):
            pass
        time.sleep(.07)
    raise AssertionError(f"Timed out at {check.__code__.co_filename}:{check.__code__.co_firstlineno}. Logs: {work}")


def state():
    with urlopen(BASE + "state", timeout=1) as response:
        return json.load(response)


def control(**action):
    request = Request(BASE + "control", json.dumps(action).encode(), {"Content-Type": "application/json"})
    with urlopen(request, timeout=1) as response:
        assert json.load(response)["ok"]


def check_inputs(**expected):
    wait(lambda: all(state()["inputs"].get(key, 0) == value for key, value in expected.items()))


def osc_string(value):
    data = value.encode() + b"\0"
    return data + bytes(-len(data) % 4)


def start_rack(profile, patch):
    plugins = profile / "plugins-mac-arm64"
    plugins.mkdir(parents=True)
    for package in (next((ROOT / "release").glob("*.vcvplugin")), RACK / "Resources/Fundamental-2.6.4-mac-arm64.vcvplugin"):
        subprocess.run(["tar", "-xf", package, "-C", plugins], check=True)
    (profile / "settings.json").write_text(json.dumps({"autosaveInterval": 3,"checkUpdates":False,"showTipsOnLaunch":False}))
    return launch([RACK / "MacOS/Rack", "-u", profile, patch], profile.name+".log")


def main():
    print(f"Isolated test directory: {work}", flush=True)
    for port, kind in [(3333,socket.SOCK_DGRAM),(6878,socket.SOCK_STREAM),(6879,socket.SOCK_STREAM)]:
        with socket.socket(socket.AF_INET,kind) as sock:
            if kind == socket.SOCK_STREAM:
                sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1",port))
    with ZipFile(ROOT/"release/Rack-Bridge-Lab.pnds") as package:
        package.extractall(work/"score")
    server = next((work/"score").glob("*/server.mjs"))
    shared = PNDS/"Resources/shared-libraries/node/node_modules/osc-min/dist/index.js"
    env = dict(os.environ, PNDS_OSC_TARGET="127.0.0.1:3333", PNDS_SHARED_LIBRARIES=json.dumps({"osc-min":{"path":str(shared),"version":"2.1.2","kind":"node"}}))
    def start_score():
        return launch([PNDS/"MacOS/node",server,"--audio-mode","external"],"score.log",env=env,cwd=server.parent)

    score = start_score()
    wait(state)
    assert not state()["online"]
    with urlopen(BASE+"__pnds/health") as response:
        assert json.load(response)["audio"]["target"]=="127.0.0.1:3333"
    if "--pair" in sys.argv or "--pair-control" in sys.argv:
        patch = json.loads((ROOT / "loopback.json").read_text())
        patch["modules"] = patch["modules"][:1]
        patch["modules"][0].pop("data")
        if "--pair-control" in sys.argv:
            patch["modules"][0]["params"] = [{"id": 0, "value": 1}]
        patch["cables"] = []
        patch_file = work / "First-pair.vcv"
        patch_file.write_text(json.dumps(patch))
        rack = start_rack(work / "rack-unpaired", patch_file)
        if "--pair" in sys.argv:
            print("Click 连接 PNDS 工程 in the isolated First-pair patch.", flush=True)
        wait(lambda: state()["online"], 180)
        assert len(state()["ports"]) == 6
        control(layout="expanded")
        def paired():
            data = json.loads((work / "rack-unpaired/autosave/patch.json").read_text())
            mapping = data["modules"][0]["data"]
            return mapping["project"] == "rack-bridge-lab" and all(s["id"] for s in mapping["slots"])
        wait(paired, 35)
        print("PASS: pairing control, dynamic 3×3 to 4×4.", flush=True)
        return
    rack = start_rack(work/"rack-first",ROOT/"release/PNDS-Loopback.vcv")
    wait(lambda: state()["online"],20)
    def measured():
        s = state()
        actual = s.get("returnHz")
        return actual if s["rateHz"] == 100 and actual and 75 <= actual <= 115 else None
    print(f"100 Hz target: {wait(measured)} Rack replies/s", flush=True)
    subprocess.run(["node", ROOT / "tests/monitor.mjs"], check=True)
    click_test = work / "gate-click"
    subprocess.run(["clang", "-fobjc-arc", "-framework", "Cocoa", "-framework", "WebKit",
                    ROOT / "tests/gate-click.m", "-o", click_test], check=True)
    subprocess.run([click_test, BASE], check=True)
    control(id="level",value=8)
    check_inputs(meter=4)
    control(id="hold",value=1)
    check_inputs(held=10)
    control(id="hold",value=0)
    check_inputs(held=0)
    for _ in range(5):
        control(id="hit",value=1)
    check_inputs(hits=5)
    control(layout="expanded")
    with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as sock:
        sock.sendto(osc_string("/pnds/v1/master/gain")+osc_string(",f")+struct.pack(">f",.25),("127.0.0.1",3333))
    check_inputs(aux=2.5)
    control(layout="revised")
    control(id="level",value=6)
    check_inputs(meter=3,hits=5)
    def snapshot():
        data=json.loads((work/"rack-first/autosave/patch.json").read_text())
        slots=next(m for m in data["modules"] if m["model"]=="Bridge4")["data"]["slots"]
        assert len(data["cables"])==5
        return data if slots[4]["name"]=="Brightness" and slots[5]["id"]=="hold" else False
    saved=wait(snapshot,35)
    original=json.loads((ROOT/"loopback.json").read_text())
    def endpoints(patch):
        return sorted(tuple(c[k] for k in ("outputModuleId","outputId","inputModuleId","inputId")) for c in patch["cables"])
    assert endpoints(saved)==endpoints(original)
    stop(score)
    time.sleep(1.2)
    stop(rack)
    # Load Rack's actual saved document in another fresh profile, with PNDS offline.
    reopen=work/"Rack-saved.vcv"
    reopen.write_text(json.dumps(saved))
    rack=start_rack(work/"rack-reopened",reopen)
    wait(lambda: (work/"rack-reopened/autosave/patch.json").exists(),35)
    offline=json.loads((work/"rack-reopened/autosave/patch.json").read_text())
    assert endpoints(offline)==endpoints(original)
    assert next(m for m in offline["modules"] if m["model"]=="Bridge4")["data"]["slots"][4]["name"]=="Brightness"
    score=start_score()
    wait(lambda:state()["online"])
    check_inputs(hits=0)
    control(id="level",value=8)
    check_inputs(meter=4)
    control(id="hit",value=1)
    check_inputs(hits=1)
    stop(score)
    subprocess.run([PNDS/"MacOS/node", ROOT/"tests/continuous.mjs", server.parent], env=env, check=True)
    print("PASS: 8 V -> 4 V, gate on/off, five triggers, master gain, stable IDs and five restored cables, offline reload, automatic reconnect",flush=True)


if __name__=="__main__":
    try:
        main()
    finally:
        for child in reversed(children):
            stop(child)
