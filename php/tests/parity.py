#!/usr/bin/env python3
"""Parity test: the PHP Generator must produce byte-identical policy files and identical
validation errors to the Python generator. Run from the repo root:  python3 php/tests/parity.py"""
import copy, json, os, subprocess, sys, difflib
sys.path.insert(0, os.getcwd())
from kumoportal import generator as g

FIX = os.path.join(os.path.dirname(__file__), "fixtures")
PHP = r'''<?php
require $argv[1];
$in = json_decode(file_get_contents('php://stdin'), true);
try { $c = KumoPortal\Generator::normalize($in); echo json_encode(["ok" => true, "files" => KumoPortal\Generator::renderAll($c)], JSON_UNESCAPED_SLASHES|JSON_UNESCAPED_UNICODE); }
catch (KumoPortal\ConfigError $e) { echo json_encode(["ok" => false, "error" => $e->getMessage()]); }
'''

def py(cfg):
    try:
        return {"ok": True, "files": g.render_all(g.normalize(copy.deepcopy(cfg)))}
    except g.ConfigError as e:
        return {"ok": False, "error": str(e)}

def php(cfg):
    r = subprocess.run(["php", "-r", PHP.replace("<?php", ""), "php/src/Generator.php"], input=json.dumps(cfg),
                       capture_output=True, text=True)
    if r.returncode:
        raise SystemExit(r.stderr or r.stdout)
    return json.loads(r.stdout)

fails = 0
names = sorted(f for f in os.listdir(FIX) if f.endswith(".json"))
for n in names:
    cfg = json.load(open(os.path.join(FIX, n)))
    a, b = py(cfg), php(cfg)
    if a == b:
        print(f"OK    {n}  ({'files' if a['ok'] else 'error'})")
        continue
    fails += 1
    print(f"DIFF  {n}")
    if a["ok"] != b["ok"]:
        print("  python:", a.get("error", "ok"), "\n  php:   ", b.get("error", "ok"))
    elif not a["ok"]:
        print("  python:", a["error"], "\n  php:   ", b["error"])
    else:
        for path in a["files"]:
            if a["files"][path] != b["files"].get(path):
                print("".join(difflib.unified_diff(a["files"][path].splitlines(True), b["files"].get(path, "").splitlines(True), "python " + path, "php " + path)))
print(f"\n{len(names) - fails}/{len(names)} fixtures identical")
sys.exit(1 if fails else 0)
