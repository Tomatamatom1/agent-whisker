"""Bundle the local Rust build, sample material and dependency notices."""
import hashlib
import json
import platform
import re
import shutil
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "dist/native"


def output(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True)


def notices(metadata):
    rows = []
    packages = [p for p in metadata["packages"] if p["source"]]
    library = next(p for p in packages if p["name"] == "libduckdb-sys")
    for package in packages:
        root = Path(package["manifest_path"]).parent
        paths = sorted(p for p in root.iterdir() if p.is_file() and p.name.lower().startswith(
            ("license", "notice", "copyright", "copying", "unlicense")))
        if not paths and package["name"] == "duckdb":
            paths = [Path(library["manifest_path"]).parent / "LICENSE"]
        rows.append(f"\n{package['name']} {package['version']}  {package['license']}\n")
        rows.append(f"https://crates.io/crates/{package['name']}/{package['version']}\n")
        for path in paths:
            rows.append("\n" + path.read_text(encoding="utf-8", errors="replace") + "\n")
    return "".join(rows)


def main():
    subprocess.run(["cargo", "build", "--release", "--locked"], cwd=ROOT, check=True)
    target = next(line.split(": ")[1] for line in output("rustc", "-vV").splitlines() if line.startswith("host: "))
    metadata = json.loads(output("cargo", "metadata", "--locked", "--format-version", "1", "--filter-platform", target))
    name = "agent-whisker.exe" if platform.system() == "Windows" else "agent-whisker"
    binary = Path(metadata["target_directory"]) / "release" / name
    version = json.loads(output(str(binary), "version", "--json"))["version"]
    label = f"agent-whisker-{version}-{target}"
    OUT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="whisker-pack-", dir=OUT) as folder:
        stage = Path(folder) / label
        stage.mkdir()
        shutil.copy2(binary, stage / name)
        shutil.copy2(ROOT / "LICENSE", stage)
        if platform.system() == "Darwin":
            shutil.copy2(ROOT / "scripts/upgrade-macos.py", stage)
        for doc in ["native.md", "native.zh-CN.md"]:
            source = (ROOT / "docs" / doc).read_text(encoding="utf-8")
            text = re.sub(r"\[([^\]]+)\]\((?!native(?:\.zh-CN)?\.md\))[^)]+\)", r"\1", source)
            (stage / doc).write_text(text, encoding="utf-8")
        demo = stage / "examples/claude/work"
        demo.mkdir(parents=True)
        with (demo / "demo.jsonl").open("w", encoding="utf-8") as stream:
            for role, text in [("user", "Why does my bicycle chain squeak after rain?"),
                               ("assistant", "Clean and dry the chain, then apply a drop of wet lube to each roller.")]:
                stream.write(json.dumps({"type": role, "sessionId": "demo", "cwd": "/sample/bikes",
                                         "timestamp": "2026-04-12T12:00:00Z",
                                         "message": {"role": role, "content": text}}) + "\n")
        shutil.copy2(ROOT / "evals/library/corpus/architecture.md", stage / "examples/handbook.md")
        (stage / "examples/guide.md").write_text(
            "# 海棠项目\n\n海棠AW714部署超時為 17 秒。\n", encoding="utf-8")
        (stage / "NOTICES.txt").write_text(notices(metadata), encoding="utf-8")
        (stage / "START.md").write_text("""# agent-whisker

Open a terminal in this directory. These examples use a temporary database and synthetic logs.
在本目录打开终端，以下命令只使用临时库和示例日志。

```sh
export AGENT_WHISKER_HOME="$(mktemp -d)"
./agent-whisker init
./agent-whisker ingest examples/handbook.md examples/guide.md
./agent-whisker retrieve "海棠AW714部署超时" --json
./agent-whisker search "shell probes"
./agent-whisker sessions sync --harness claude --root examples/claude
./agent-whisker retrieve "bicycle chain" --json
./agent-whisker sessions search "bicycle chain"
./agent-whisker sessions stats
```

For a permanent collection, unset `AGENT_WHISKER_HOME` and run `./agent-whisker init` once.
Use the absolute path to the binary with argument `mcp` for a read-only stdio server.
要建立持久库，取消设置 `AGENT_WHISKER_HOME`，再运行一次 `./agent-whisker init`。
在 MCP 客户端中指定二进制的绝对路径和参数 `mcp` 即可启动只读服务。

For older native databases, run `./agent-whisker index upgrade` once to enable Chinese search.
已有 Rust 版库运行一次 `./agent-whisker index upgrade` 即可从留存文本补齐中文索引。

## pi Codemode

With your permanent collection selected, run `./agent-whisker mcp --pi-config`.
Merge the printed entry into pi's `mcp.json`. The command leaves your settings untouched.
选定长期使用的库后，运行 `./agent-whisker mcp --pi-config`。
把打印的服务条目合并到 pi 的 `mcp.json`，命令本身不会改动设置。

```js
const r = await tools.mcp__agent_whisker__retrieve({query: "bicycle chain", max_bytes: 2048})
if (r.isError) throw Error(r.content[0].text)
return r.structuredContent
```

[Source and migration instructions](https://github.com/Tomatamatom1/agent-whisker)

## Existing macOS service

Run `python3 -I -B upgrade-macos.py` in the extracted macOS bundle to update a native
launchd installation. It preserves the previous binary and checks the database after restart.
已有原生 launchd 服务的 Mac 可以在解压后的目录里运行 `python3 -I -B upgrade-macos.py`。
更新时会保留上一版程序，并在重启后检查数据库。
""", encoding="utf-8")
        archive = Path(shutil.make_archive(str(Path(folder) / label), "gztar", folder, label))
        final = OUT / archive.name
        archive.replace(final)
    checksum = hashlib.sha256(final.read_bytes()).hexdigest()
    final.with_suffix(".gz.sha256").write_text(f"{checksum}  {final.name}\n", encoding="ascii")
    print(final)


if __name__ == "__main__":
    main()
