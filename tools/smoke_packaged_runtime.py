"""Smoke-test the Patchright runtime shipped in the portable package.

This only launches system Edge in headless mode and opens about:blank. It
performs no 12306 login, ticket query, order, or network request.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import psutil


ROOT = Path(__file__).resolve().parents[1]
DRIVER = ROOT / "release" / "12306-ticket-monitor" / "backend" / "_internal" / "patchright" / "driver"
NODE = DRIVER / "node.exe"
MODULE = DRIVER / "package"

SCRIPT = r"""
const { chromium } = require(process.argv[2]);
(async () => {
  let browser;
  try {
    browser = await chromium.launch({
      channel: "msedge",
      headless: true,
      args: ["--no-first-run", "--disable-background-networking"],
    });
    const page = await browser.newPage();
    await page.goto("about:blank");
    console.log("SMOKE_JSON=" + JSON.stringify({
      ok: true,
      version: browser.version(),
      url: page.url(),
    }));
  } finally {
    if (browser) await browser.close();
  }
})().catch((error) => {
  console.error(String(error && error.stack || error));
  process.exit(1);
});
"""


def kill_tree(proc: subprocess.Popen[str]) -> None:
    try:
        parent = psutil.Process(proc.pid)
        children = parent.children(recursive=True)
    except psutil.Error:
        children = []
    for child in children:
        try:
            child.kill()
        except psutil.Error:
            pass
    try:
        proc.kill()
    except OSError:
        pass
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def main() -> int:
    if not NODE.is_file() or not (MODULE / "index.js").is_file():
        print(f"Packaged Patchright driver is missing: {DRIVER}", file=sys.stderr)
        return 2

    base = Path(tempfile.mkdtemp(prefix="t12306-patchright-smoke-"))
    script = base / "smoke.js"
    script.write_text(SCRIPT, encoding="utf-8")
    appdata = base / "appdata"
    localappdata = base / "localappdata"
    appdata.mkdir()
    localappdata.mkdir()

    env = os.environ.copy()
    env["APPDATA"] = str(appdata)
    env["LOCALAPPDATA"] = str(localappdata)
    env["TEMP"] = env["TMP"] = str(base)
    env["PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD"] = "1"

    started = time.monotonic()
    proc = subprocess.Popen(
        [str(NODE), str(script), str(MODULE)],
        cwd=str(DRIVER),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        try:
            stdout, stderr = proc.communicate(timeout=60)
        except subprocess.TimeoutExpired:
            kill_tree(proc)
            print("Packaged Patchright smoke test timed out after 60 seconds", file=sys.stderr)
            return 124
        elapsed = time.monotonic() - started
        print(f"elapsed={elapsed:.2f}s exit={proc.returncode}")
        if stdout.strip():
            print(stdout.strip())
        if stderr.strip():
            print(stderr.strip(), file=sys.stderr)
        if proc.returncode != 0 or "SMOKE_JSON=" not in stdout:
            return proc.returncode or 1
        return 0
    finally:
        if proc.poll() is None:
            kill_tree(proc)
        shutil.rmtree(base, ignore_errors=True)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    raise SystemExit(main())
