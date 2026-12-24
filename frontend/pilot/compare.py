"""Compare fully built sidebars using the same local Chrome and Wails fixtures."""

import argparse
import io
import itertools
import statistics
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

from playwright.sync_api import sync_playwright

FRONTEND = Path(__file__).resolve().parents[1]
ROOT = FRONTEND.parent
sys.path.insert(0, str(FRONTEND / "test/browser"))
import workspace
from performance import history, lifecycle, report


def build(temp, variant, revision):
    source = FRONTEND
    if variant == "baseline":
        # A local archive avoids touching the current branch or the user's files.
        archive = subprocess.check_output(["git", "archive", "--format=tar", revision,
                                           "frontend/src", "frontend/wailsjs"], cwd=ROOT)
        with tarfile.open(fileobj=io.BytesIO(archive)) as tree:
            tree.extractall(temp / "archive", filter="data")
        source = temp / "archive/frontend"
    dist = temp / variant
    subprocess.run(["node", "pilot/build.mjs", variant, dist, source], cwd=FRONTEND, check=True)
    report("bundle", variant=variant, jsBytes=(dist / "main.js").stat().st_size,
           cssBytes=(dist / "main.css").stat().st_size)
    return dist


def compare(temp, revision):
    variants = ["baseline", "native", "vue"] if revision else ["native", "vue"]
    builds = {name: build(temp, name, revision) for name in variants}
    for name in ("native", "vue"):
        workspace.DIST = builds[name]
        print("Browser regression:", name, flush=True)
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(workspace.Workspace)
        if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
            raise RuntimeError(name + " interaction regression")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel="chrome", headless=True)
        print("Chrome", browser.version, flush=True)
        for count, projects in ((100, 10), (1000, 50), (10000, 200)):
            samples = {name: [] for name in variants}
            # Rotate all permutations so each build gets each position twice
            # in the three-way comparison. Use six runs per build either way.
            orders = itertools.cycle(itertools.permutations(variants))
            for index, order in enumerate(itertools.islice(orders, 6)):
                for name in order:
                    workspace.DIST = builds[name]
                    metrics = history(browser, count, projects, layout="eager" if name == "baseline" else "windowed")
                    samples[name].append(metrics)
                    report("sample", sessions=count, variant=name, run=index + 1, **metrics)
            for name, runs in samples.items():
                medians = {key: round(statistics.median(row[key] for row in runs), 2) for key in runs[0]}
                report("median", sessions=count, projects=projects, variant=name, **medians)
        for name in variants:
            workspace.DIST = builds[name]
            report("lifecycle", variant=name)
            lifecycle(browser)
        browser.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--baseline", help="optional pre-lazy Git commit, e.g. 5d7524c")
    args = parser.parse_args()
    tmp = ROOT / ".tmp"
    tmp.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="sidebar-", dir=tmp) as folder:
        compare(Path(folder), args.baseline)
