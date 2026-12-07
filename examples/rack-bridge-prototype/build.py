"""Build the three local prototype artifacts with the installed PNDS CLI and Rack SDK."""
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parent
RELEASE = ROOT / "release"
PLUGIN = ROOT / "plugin"
SLUG = "PNDSBridgeLab"


def run(*cmd, **kwargs):
    subprocess.run(cmd, check=True, **kwargs)


def archive(folder, names, output, stage):
    tar_path = stage / (output.stem + ".tar")
    with tarfile.open(tar_path, "w", format=tarfile.USTAR_FORMAT) as tar:
        for name in names:
            tar.add(folder / name, arcname=name)
    run("zstd", "-q", "-f", tar_path, "-o", output)


def build():
    if not os.environ.get("RACK_DIR"):
        raise SystemExit("Set RACK_DIR to the extracted Rack 2.6.6 mac-arm64 SDK")
    RELEASE.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as temp:
        stage = Path(temp)
        run("make", "EXTRA_FLAGS=-mmacosx-version-min=11.0", cwd=PLUGIN)
        plugin = stage / SLUG
        plugin.mkdir()
        shutil.copy(PLUGIN / "plugin.json", plugin)
        binary = plugin / "plugin.dylib"
        shutil.copy(PLUGIN / "plugin.dylib", binary)
        run("strip", "-S", binary)
        run("install_name_tool", "-change", "libRack.dylib", "/tmp/Rack2/libRack.dylib", binary)
        run("codesign", "-f", "-s", "-", binary)
        archive(stage, [SLUG], RELEASE / (SLUG + "-2.0.0-mac-arm64.vcvplugin"), stage)
        shutil.copy(ROOT / "loopback.json", stage / "patch.json")
        archive(stage, ["patch.json"], RELEASE / "PNDS-Loopback.vcv", stage)
        run("/Applications/PNDS.app/Contents/MacOS/pnds", "pack", ROOT / "score",
            "--output", RELEASE / "Rack-Bridge-Lab.pnds", "--overwrite")


if __name__ == "__main__":
    build()
