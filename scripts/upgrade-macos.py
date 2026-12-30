"""Upgrade an existing native launchd installation without changing client settings."""
import filecmp
import json
import os
from pathlib import Path
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time


def check(*argv):
    return subprocess.check_output(argv, text=True, timeout=45)


def native(path):
    if path.is_symlink() or not path.is_file():
        raise SystemExit(f"Expected a native agent-whisker executable at {path}")
    check("/usr/bin/codesign", "--verify", path)
    if json.loads(check(path, "version", "--json")).get("engine") != "duckdb":
        raise SystemExit(f"Expected a native DuckDB binary at {path}")


def replace(src, dst):
    with tempfile.TemporaryDirectory(dir=dst.parent, prefix=".whisker-") as folder:
        staged = Path(folder) / "agent-whisker"
        shutil.copy2(src, staged)
        native(staged)
        os.replace(staged, dst)


def snapshot(db, destination):
    # With the collector unloaded, the DuckDB file and its optional WAL form
    # one recoverable unit. On APFS cp -c shares unchanged blocks.
    destination.mkdir(mode=0o700, parents=True, exist_ok=False)
    (destination / ".agent-whisker-exclude").touch(mode=0o600)
    for file in (db, db.with_suffix(".duckdb.wal")):
        if file.is_symlink():
            raise RuntimeError("Unexpected database symlink")
        if file.exists():
            subprocess.run(["/bin/cp", "-c", "-p", file, destination / file.name], check=True)


def main():
    if sys.platform != "darwin" or len(sys.argv) > 3:
        raise SystemExit("Usage on macOS: python3 upgrade-macos.py [new-binary [new-snapshot-directory]]")
    os.umask(0o077)
    here = Path(__file__).resolve().parent
    if sys.argv[1:]:
        candidate = Path(sys.argv[1]).resolve()
    elif (here / "agent-whisker").is_file():
        candidate = here / "agent-whisker"
    else:
        subprocess.run(["cargo", "build", "--release", "--locked"], cwd=here.parent, check=True)
        candidate = here.parent / "target/release/agent-whisker"
    home = Path.home()
    target = home / ".local/bin/agent-whisker"
    label = "dev.agent-whisker.service"
    plist = home / "Library/LaunchAgents" / (label + ".plist")
    config = plistlib.loads(plist.read_bytes())
    if config["Label"] != label or config["ProgramArguments"][:3] != [str(target), "service", "run"]:
        raise SystemExit("This job does not use the standard Whisker launcher")
    domain = f"gui/{os.getuid()}"
    job = f"{domain}/{label}"
    data = Path(config.get("EnvironmentVariables", {}).get("AGENT_WHISKER_HOME", home / ".agent-whisker-duckdb"))
    db = data / "whisker.duckdb"
    native(candidate)
    native(target)
    check("/bin/launchctl", "print", job)
    before = db.stat()
    backup = home / ".local/share/agent-whisker/previous/agent-whisker"
    backup.parent.mkdir(mode=0o700, parents=True, exist_ok=True)

    def cli(*args):
        return json.loads(check(target, "--home", data, *args, "--json"))

    def ready():
        for _ in range(120):
            if cli("service", "status")["running"] and (data / "run/db.sock").is_socket():
                status = cli("status")
                if status["engine"] == "duckdb" and os.path.samestat(before, db.stat()):
                    return status
            time.sleep(.1)
        raise RuntimeError("The service did not take ownership of the original database")

    def unload():
        check("/bin/launchctl", "bootout", job)
        for _ in range(120):
            if subprocess.run(["/bin/launchctl", "print", job], capture_output=True).returncode:
                return
            time.sleep(.1)
        raise RuntimeError("The previous service did not stop")

    def update_index(status):
        required = ("han", "activity")
        if any(status["index"].get(name) is False for name in required):
            print("Adding missing indexes from retained text in the existing database.", flush=True)
            # A large collection can take longer than a startup check.
            subprocess.run([target, "--home", data, "index", "upgrade", "--json"], check=True)
            status = ready()
            if any(status["index"].get(name) is False for name in required):
                raise RuntimeError("Index upgrade check failed")
        return status

    if filecmp.cmp(candidate, target, shallow=False):
        current = update_index(ready())
        if not cli("doctor")["ok"]:
            raise RuntimeError("Collection check failed")
        print("Already installed, generation", current["generation"])
        return
    # Keep the candidate safe even if it is the rollback binary itself.
    with tempfile.TemporaryDirectory(dir=target.parent, prefix=".upgrade-") as stage:
        new = Path(stage) / "agent-whisker"
        replace(candidate, new)
        replace(target, backup)
        unload()
        try:
            if len(sys.argv) == 3:
                snapshot(db, Path(sys.argv[2]).absolute())
            os.replace(new, target)
            check("/bin/launchctl", "bootstrap", domain, plist)
            current = update_index(ready())
            if not cli("doctor")["ok"]:
                raise RuntimeError("Collection check failed")
        except BaseException:
            if not subprocess.run(["/bin/launchctl", "print", job], capture_output=True).returncode:
                unload()
            replace(backup, target)
            check("/bin/launchctl", "bootstrap", domain, plist)
            ready()
            raise
    print("Upgraded in place. Generation", current["generation"], "Previous binary", backup)


if __name__ == "__main__":
    main()
