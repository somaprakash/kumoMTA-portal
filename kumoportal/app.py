"""KumoPortal HTTP server: JSON API + static single-page UI (Python stdlib only)."""
import argparse
import difflib
import http.cookies
import hashlib
import json
import mimetypes
import os
import re
import secrets
import socket
import ssl
import subprocess
import sys
import threading
import time
import traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlparse
import urllib.request

from . import generator, scripts
from .executor import Executor, JobManager
from .secretbox import SecretBox
from .store import Store, hash_password, verify_password

STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")
VERSION = "1.4.5"
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$")
HOST_RE = re.compile(r"^[A-Za-z0-9.:_-]{1,253}$")
USER_RE = re.compile(r"^[a-z_][a-z0-9_.-]{0,31}$")


DOH_SERVERS = ["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"]
PROVIDERS = {
    "yahoo": ["yahoo.", "ymail.", "rocketmail."],
    "gmail": ["gmail.com", "googlemail.com"],
    "outlook": ["hotmail.", "outlook.", "live.", "msn."],
    "aol": ["aol.com"],
    "comcast": ["comcast.net"],
}


def doh_txt(name):
    """TXT lookup via DNS-over-HTTPS (stdlib has no TXT resolver). Returns list of strings or None on error."""
    for base in DOH_SERVERS:
        try:
            req = urllib.request.Request(f"{base}?name={quote(name)}&type=TXT",
                                         headers={"Accept": "application/dns-json"})
            with urllib.request.urlopen(req, timeout=8) as r:
                data = json.loads(r.read())
            out = []
            for ans in data.get("Answer", []) or []:
                if ans.get("type") == 16:
                    # "\"part1\" \"part2\"" -> part1part2
                    out.append("".join(re.findall(r'"((?:[^"\\]|\\.)*)"', ans.get("data", ""))) or ans.get("data", ""))
            return out
        except Exception:  # noqa: BLE001
            continue
    return None


def mask_email(e):
    """pruthiwi319@gmail.com -> pr*******19@gmail.com (always applied to logs shown in the portal)."""
    e = str(e or "")
    if "@" not in e:
        return e
    u, d = e.rsplit("@", 1)
    if len(u) <= 3:
        return (u[:1] or "") + "**@" + d
    return u[:2] + "*" * max(2, len(u) - 4) + u[-2:] + "@" + d


def rdns_lookup(ip, ehlo=""):
    res = {"ptr": "", "fcrdns": False, "ehlo_resolves": False, "checked": time.time()}
    try:
        res["ptr"] = socket.gethostbyaddr(ip)[0].rstrip(".")
    except OSError:
        pass
    try:
        if res["ptr"]:
            res["fcrdns"] = ip in {a[4][0] for a in socket.getaddrinfo(res["ptr"], None)}
        if ehlo:
            res["ehlo_resolves"] = ip in {a[4][0] for a in socket.getaddrinfo(ehlo, None)}
    except OSError:
        pass
    return res


def spf_covers(record, ips):
    """Simple check: which IPs are listed by ip4:/ip6: mechanisms (includes are not expanded)."""
    import ipaddress
    nets = []
    for tok in record.split():
        tok = tok.lstrip("+")
        if tok.startswith(("ip4:", "ip6:")):
            try:
                nets.append(ipaddress.ip_network(tok[4:], strict=False))
            except ValueError:
                pass
    out = {}
    for ip in ips:
        try:
            addr = ipaddress.ip_address(ip)
            out[ip] = any(addr in n for n in nets if n.version == addr.version)
        except ValueError:
            out[ip] = False
    return out


class HttpError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


class Portal:
    def __init__(self, data_dir):
        self.data_dir = os.path.abspath(data_dir)
        os.makedirs(self.data_dir, mode=0o700, exist_ok=True)
        self.store = Store(os.path.join(self.data_dir, "portal.db"))
        self.jobs = JobManager(self.store, self.data_dir)
        self.box = SecretBox(self.data_dir)
        self.login_failures = {}
        self.routes = []
        self._public_cache = {}
        self._register()

    # -- SSH identity of the portal --------------------------------------
    def portal_key(self):
        d = os.path.join(self.data_dir, "ssh")
        key = os.path.join(d, "id_ed25519")
        if not os.path.exists(key):
            os.makedirs(d, mode=0o700, exist_ok=True)
            try:
                subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "kumoportal",
                                "-f", key], check=True, capture_output=True)
            except (OSError, subprocess.CalledProcessError) as e:
                return None, f"ssh-keygen unavailable: {e}"
        with open(key + ".pub") as f:
            return key, f.read().strip()

    def _maillog_data(self, s, date, find, prov, limit, tz):
        """Read one day of KumoMTA delivery logs on the server (recipients always masked)."""
        code, out = Executor(s, self.data_dir).run(scripts.maillog(date, find, prov, limit, tz), timeout=180)
        line = (out.strip().splitlines() or [""])[-1]
        try:
            data = json.loads(line)
        except ValueError:
            raise HttpError(502, "Could not read logs on the server:\n" + out[-1500:])
        if data.get("error"):
            raise HttpError(502, data["error"])
        ipmap = {x["name"]: x["source_address"] for x in s["config"].get("sources", [])}
        for row in data["rows"]:
            row["ip"] = ipmap.get(row["source"], row["source"])
            row["to"] = mask_email(row.get("to", ""))  # recipients are always masked
        data["ip_of"] = ipmap
        return data

    # -- routing ---------------------------------------------------------
    def route(self, method, pattern, role="viewer"):
        def deco(fn):
            self.routes.append((method, re.compile("^" + pattern + "$"), role, fn))
            return fn
        return deco

    def _register(self):
        r = self.route
        S = r"/api/servers/(\d+)"

        # auth ----------------------------------------------------------
        @r("GET", "/api/me", role=None)
        def me(req, user):
            return {"user": user, "version": VERSION}

        @r("POST", "/api/login", role=None)
        def login(req, user):
            ip = req.client_address[0]
            fails = [t for t in self.login_failures.get(ip, []) if t > time.time() - 900]
            if len(fails) >= 10:
                raise HttpError(429, "Too many failed logins. Try again in 15 minutes.")
            body = req.json()
            u = self.store.one("SELECT * FROM users WHERE username=?", (body.get("username", ""),))
            if not u or not verify_password(body.get("password", ""), u["pw_hash"]):
                fails.append(time.time())
                self.login_failures[ip] = fails
                raise HttpError(401, "Invalid username or password")
            self.login_failures.pop(ip, None)
            token = self.store.create_session(u["id"])
            req.set_cookie = token
            self.store.audit(u["username"], "login", ip)
            return {"user": {"id": u["id"], "username": u["username"], "role": u["role"]}}

        @r("POST", "/api/logout", role=None)
        def logout(req, user):
            self.store.x("DELETE FROM sessions WHERE token=?", (req.token,))
            req.set_cookie = ""
            return {"ok": True}

        @r("POST", "/api/password")
        def change_password(req, user):
            b = req.json()
            u = self.store.one("SELECT * FROM users WHERE id=?", (user["id"],))
            if not verify_password(b.get("current", ""), u["pw_hash"]):
                raise HttpError(400, "Current password is wrong")
            if len(b.get("new", "")) < 10:
                raise HttpError(400, "New password must be at least 10 characters")
            self.store.x("UPDATE users SET pw_hash=? WHERE id=?", (hash_password(b["new"]), user["id"]))
            self.store.x("DELETE FROM sessions WHERE user_id=? AND token<>?", (user["id"], req.token))
            self.store.audit(user["username"], "password.change")
            return {"ok": True}

        # users ---------------------------------------------------------
        @r("GET", "/api/users", role="admin")
        def users(req, user):
            return self.store.q("SELECT id, username, role, created FROM users ORDER BY username")

        @r("POST", "/api/users", role="admin")
        def add_user(req, user):
            b = req.json()
            if not USER_RE.match(b.get("username", "")):
                raise HttpError(400, "Username: lowercase letters, digits, . _ -")
            if b.get("role") not in ("admin", "viewer"):
                raise HttpError(400, "Role must be admin or viewer")
            if len(b.get("password", "")) < 10:
                raise HttpError(400, "Password must be at least 10 characters")
            if self.store.one("SELECT id FROM users WHERE username=?", (b["username"],)):
                raise HttpError(400, "User already exists")
            self.store.x("INSERT INTO users(username,pw_hash,role,created) VALUES(?,?,?,?)",
                         (b["username"], hash_password(b["password"]), b["role"], time.time()))
            self.store.audit(user["username"], "user.add", b["username"])
            return {"ok": True}

        @r("DELETE", r"/api/users/(\d+)", role="admin")
        def del_user(req, user, uid):
            if int(uid) == user["id"]:
                raise HttpError(400, "You cannot delete yourself")
            self.store.x("DELETE FROM users WHERE id=?", (int(uid),))
            self.store.x("DELETE FROM sessions WHERE user_id=?", (int(uid),))
            self.store.audit(user["username"], "user.delete", uid)
            return {"ok": True}

        # portal settings ----------------------------------------------
        @r("GET", "/api/portal/sshkey")
        def sshkey(req, user):
            path, pub = self.portal_key()
            return {"path": path, "public_key": pub}

        @r("GET", "/api/audit", role="admin")
        def audit(req, user):
            return self.store.q("SELECT * FROM audit ORDER BY id DESC LIMIT 300")

        # servers -------------------------------------------------------
        @r("GET", "/api/servers")
        def list_servers(req, user):
            return self.store.list_servers()

        @r("POST", "/api/servers", role="admin")
        def add_server(req, user):
            b = self._server_fields(req.json())
            if self.store.one("SELECT id FROM servers WHERE name=?", (b["name"],)):
                raise HttpError(400, "A server with this name already exists")
            cfg = dict(generator.DEFAULT_CONFIG)
            sid = self.store.x(
                "INSERT INTO servers(name,mode,host,port,username,key_path,use_sudo,config,created) "
                "VALUES(?,?,?,?,?,?,?,?,?)",
                (b["name"], b["mode"], b["host"], b["port"], b["username"], b["key_path"],
                 int(b["use_sudo"]), json.dumps(cfg), time.time()))
            self.store.audit(user["username"], "server.add", b)
            return self.store.get_server(sid)

        @r("GET", S)
        def get_server(req, user, sid):
            return self._server(sid)

        @r("PUT", S, role="admin")
        def update_server(req, user, sid):
            self._server(sid)
            b = self._server_fields(req.json())
            self.store.x("UPDATE servers SET name=?,mode=?,host=?,port=?,username=?,key_path=?,use_sudo=? WHERE id=?",
                         (b["name"], b["mode"], b["host"], b["port"], b["username"], b["key_path"],
                          int(b["use_sudo"]), int(sid)))
            self.store.audit(user["username"], "server.update", b)
            return self.store.get_server(int(sid))

        @r("DELETE", S, role="admin")
        def delete_server(req, user, sid):
            s = self._server(sid)
            self.store.x("DELETE FROM servers WHERE id=?", (int(sid),))
            self.store.x("DELETE FROM versions WHERE server_id=?", (int(sid),))
            self.store.audit(user["username"], "server.delete", s["name"])
            return {"ok": True}

        @r("POST", S + "/test")
        def test_server(req, user, sid):
            s = self._server(sid)
            code, out = Executor(s, self.data_dir).run(scripts.probe(), timeout=30)
            info = dict(line.split("=", 1) for line in out.splitlines() if "=" in line)
            ok = code == 0
            status = json.dumps({"ok": ok, "info": info, "error": "" if ok else out[-1500:]})
            self.store.x("UPDATE servers SET last_status=?, last_check=? WHERE id=?", (status, time.time(), int(sid)))
            return json.loads(status)

        @r("GET", S + "/ips")
        def discover(req, user, sid):
            s = self._server(sid)
            code, out = Executor(s, self.data_dir).run(scripts.discover_ips(), timeout=30)
            if code != 0:
                raise HttpError(502, "Could not list IPs:\n" + out[-1500:])
            ips = []
            for line in out.splitlines():
                p = line.split()
                if len(p) >= 4 and p[0] == "ip":
                    ips.append({"iface": p[1], "address": p[2], "prefix": p[3]})
            return {"ips": ips}

        @r("POST", S + "/ptr")
        def ptr(req, user, sid):
            """Reverse/forward DNS check for the server's sources (run from the portal)."""
            s = self._server(sid)
            results = {}

            def check(src):
                ip, ehlo = src.get("source_address"), src.get("ehlo_domain", "")
                res = {"ptr": "", "fcrdns": False, "ehlo_resolves": False}
                try:
                    res["ptr"] = socket.gethostbyaddr(ip)[0]
                except OSError:
                    pass
                try:
                    if ehlo:
                        addrs = {a[4][0] for a in socket.getaddrinfo(ehlo, None)}
                        res["ehlo_resolves"] = ip in addrs
                    if res["ptr"]:
                        addrs = {a[4][0] for a in socket.getaddrinfo(res["ptr"], None)}
                        res["fcrdns"] = ip in addrs
                except OSError:
                    pass
                results[src["name"]] = res

            threads = [threading.Thread(target=check, args=(src,)) for src in s["config"].get("sources", [])]
            for t in threads:
                t.start()
            for t in threads:
                t.join(10)
            return results

        @r("POST", S + "/rdns")
        def rdns(req, user, sid):
            """PTR + forward-confirmed rDNS for a list of IPs (looked up from the portal host)."""
            self._server(sid)
            items = req.json().get("items") or []
            items = [i for i in items if generator.is_ip(str(i.get("ip", "")))][:512]
            results = {}

            def work(i):
                results[i["ip"]] = rdns_lookup(i["ip"], i.get("ehlo") or "")

            threads = [threading.Thread(target=work, args=(i,)) for i in items]
            for t in threads:
                t.start()
            for t in threads:
                t.join(15)
            return results

        @r("POST", S + "/dns-check")
        def dns_check(req, user, sid):
            """SPF / DKIM / DMARC check for a sending domain."""
            s = self._server(sid)
            dom = (req.json().get("domain") or "").strip().lower()
            if not generator.DOMAIN_RE.match(dom):
                raise HttpError(400, "Invalid domain")
            cfg = s["config"]
            ips = [x["source_address"] for x in cfg.get("sources", []) if x.get("enabled", True)]
            out = {"domain": dom, "spf": {}, "dkim": {}, "dmarc": {}}
            txt = doh_txt(dom)
            if txt is None:
                raise HttpError(502, "DNS lookup failed (portal host could not reach dns.google / cloudflare-dns.com)")
            spf = [t for t in txt if t.lower().startswith("v=spf1")]
            out["spf"] = {"record": spf[0] if spf else "", "ok": len(spf) == 1,
                          "ips": spf_covers(spf[0], ips) if spf else {ip: False for ip in ips},
                          "note": "multiple SPF records" if len(spf) > 1 else ""}
            d = next((x for x in cfg.get("dkim", []) if x.get("domain") == dom), None)
            if d:
                name = f"{d['selector']}._domainkey.{dom}"
                rec = " ".join(doh_txt(name) or [])
                m = re.search(r"p=([A-Za-z0-9+/=]+)", rec.replace(" ", ""))
                out["dkim"] = {"name": name, "record": rec[:120] + ("…" if len(rec) > 120 else ""),
                               "published": bool(m),
                               "matches": bool(m and d.get("public_key") and m.group(1) == d["public_key"])}
            dm = [t for t in (doh_txt("_dmarc." + dom) or []) if t.upper().startswith("V=DMARC1")]
            out["dmarc"] = {"record": dm[0] if dm else "", "ok": bool(dm)}
            return out

        @r("GET", S + "/maillog")
        def maillog(req, user, sid):
            s = self._server(sid)
            date = req.query.get("date") or time.strftime("%Y-%m-%d")
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
                raise HttpError(400, "Invalid date")
            find = (req.query.get("find") or "")[:100]
            prov = PROVIDERS.get(req.query.get("provider") or "", [])
            limit = max(10, min(int(req.query.get("limit") or 500), 5000))
            try:
                tz = max(-840, min(840, int(req.query.get("tz", ""))))
            except ValueError:
                tz = None
            return self._maillog_data(s, date, find, prov, limit, tz)

        # ---- public, read-only live log link (no login; secret key in the URL) ----
        @r("GET", S + "/public-link", role="admin")
        def public_link_get(req, user, sid):
            self._server(sid)
            row = self.store.q("SELECT token, created, created_by FROM public_links WHERE server_id=?", (int(sid),))
            return dict(row[0]) if row else {"token": None}

        @r("POST", S + "/public-link", role="admin")
        def public_link_set(req, user, sid):
            s = self._server(sid)
            action = (req.json().get("action") or "").strip()
            if action not in ("enable", "regenerate", "disable"):
                raise HttpError(400, "action must be enable, regenerate or disable")
            row = self.store.q("SELECT token FROM public_links WHERE server_id=?", (int(sid),))
            if action == "disable":
                self.store.x("DELETE FROM public_links WHERE server_id=?", (int(sid),))
            elif action == "regenerate" or not row:
                self.store.x("INSERT OR REPLACE INTO public_links (server_id, token, created, created_by) VALUES (?,?,?,?)",
                             (int(sid), secrets.token_urlsafe(24), time.time(), user["username"]))
            self._public_cache.clear()
            self.store.audit(user["username"], f"public_link.{action}", {"server": s["name"]})
            return public_link_get(req, user, sid)

        @r("GET", "/api/public/live", role=None)
        def public_live(req, user):
            key = (req.query.get("key") or "")[:100]
            row = self.store.q("SELECT server_id FROM public_links WHERE token=?", (key,)) if len(key) >= 20 else []
            if not row:
                raise HttpError(404, "This link is not valid or has been switched off.")
            s = self._server(str(row[0]["server_id"]))
            date = req.query.get("date") or time.strftime("%Y-%m-%d")
            if not re.match(r"^\d{4}-\d{2}-\d{2}$", date):
                raise HttpError(400, "Invalid date")
            prov_key = req.query.get("provider") or ""
            try:
                tz = max(-840, min(840, int(req.query.get("tz", ""))))
            except ValueError:
                tz = None
            ck = (s["id"], date, prov_key, tz)
            hit = self._public_cache.get(ck)
            if hit and time.time() - hit[0] < 20:  # many viewers / fast refresh -> read the logs at most every 20 s
                return hit[1]
            data = self._maillog_data(s, date, "", PROVIDERS.get(prov_key, []), 300, tz)
            ipmap = data.get("ip_of", {})
            out = {
                "server": s["name"], "date": date, "totals": data.get("totals", {}),
                "by_ip": [{"ip": ipmap.get(k, k), **v} for k, v in (data.get("by_source") or {}).items()],
                # only what a log viewer needs: no source names, EHLO, hostnames or full recipients
                "rows": [{"ts": r.get("ts", ""), "ip": r.get("ip", ""), "from": r.get("from", ""), "to": r.get("to", ""),
                          "action": r.get("action", ""), "report": r.get("report", "")}
                         for r in data.get("rows", []) if r.get("action") != "received"][:200],
                "generated": time.time(),
            }
            if len(self._public_cache) > 50:
                self._public_cache.clear()
            self._public_cache[ck] = (time.time(), out)
            return out

        @r("GET", S + "/monitor")
        def monitor(req, user, sid):
            s = self._server(sid)
            code, out = Executor(s, self.data_dir).run(scripts.monitor(s["config"]), timeout=60)
            parts = dict(re.findall(r"=====(\w+)\n(.*?)(?=\n=====|\Z)", out, re.S))
            def js(key):
                try:
                    v = json.loads(parts.get(key, "[]").strip() or "[]")
                    return v if isinstance(v, list) else []
                except ValueError:
                    return []
            return {"status": parts.get("STATUS", out[-3000:]), "topq": parts.get("TOPQ", ""),
                    "suspended": js("SUSPENDED"), "bounces": js("BOUNCES")}

        @r("POST", S + "/queue-action", role="admin")
        def queue_action(req, user, sid):
            s = self._server(sid)
            b = req.json()
            action, kind, target = b.get("action"), b.get("kind") or "domain", (b.get("target") or "").strip()
            if action not in ("pause", "resume", "delete", "delete_all", "restart", "cancel_bounce"):
                raise HttpError(400, "Unknown action")
            if kind not in ("domain", "tenant", "campaign"):
                raise HttpError(400, "Target type must be domain, tenant or campaign")
            if target not in ("", "*", "*/*", "all") and not re.match(r"^[A-Za-z0-9._@:-]{1,253}$", target):
                raise HttpError(400, "Invalid queue target")
            if action == "cancel_bounce" and not re.match(r"^[A-Za-z0-9-]{8,64}$", target):
                raise HttpError(400, "Invalid bounce rule id")
            if action == "delete" and target in ("", "*", "*/*", "all"):
                raise HttpError(400, "Enter a domain to delete, or use ALL QUEUE DELETE")
            cmd = scripts.queue_action(s["config"], action, kind, target)
            code, out = Executor(s, self.data_dir).run(cmd, timeout=60)
            self.store.audit(user["username"], f"queue.{action}", {"server": s["name"], "kind": kind, "target": target})
            return {"ok": code == 0, "output": out.strip()}

        # config --------------------------------------------------------
        @r("GET", S + "/config")
        def get_config(req, user, sid):
            s = self._server(sid)
            cfg = dict(generator.DEFAULT_CONFIG)
            cfg.update(s["config"])
            return generator.public_config(cfg)

        @r("PUT", S + "/config", role="admin")
        def put_config(req, user, sid):
            s = self._server(sid)
            try:
                cfg = generator.normalize(self._encrypt_new_passwords(generator.merge_secrets(req.json(), s["config"])))
            except generator.ConfigError as e:
                raise HttpError(400, str(e))
            self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), int(sid)))
            self.store.audit(user["username"], "config.save", {"server": int(sid)})
            return generator.public_config(cfg)

        @r("POST", S + "/preview")
        def preview(req, user, sid):
            s = self._server(sid)
            body = generator.merge_secrets(req.json(), s["config"]) if req.json() else s["config"]
            try:
                cfg = generator.normalize(body)
            except generator.ConfigError as e:
                raise HttpError(400, str(e))
            files = generator.render_all(cfg)
            last = self.store.one("SELECT files FROM versions WHERE server_id=? AND status='applied' "
                                  "ORDER BY id DESC LIMIT 1", (int(sid),))
            prev = json.loads(last["files"]) if last else {}
            out = []
            for path, content in files.items():
                diff = "".join(difflib.unified_diff(
                    prev.get(path, "").splitlines(True), content.splitlines(True),
                    fromfile="deployed", tofile="new"))
                out.append({"path": path, "content": content, "diff": diff,
                            "changed": prev.get(path) != content})
            return {"files": out, "has_deployed": bool(last)}

        @r("POST", S + "/deploy", role="admin")
        def deploy(req, user, sid):
            s = self._server(sid)
            b = req.json()
            try:
                cfg = generator.normalize(s["config"])
            except generator.ConfigError as e:
                raise HttpError(400, "Saved config is invalid:\n" + str(e))
            files = generator.render_all(cfg)
            listens, source_ips = self._listens(cfg)
            return self._deploy_files(s, files, b, user, note=b.get("note", ""), listens=listens, source_ips=source_ips)

        @r("GET", S + "/versions")
        def versions(req, user, sid):
            rows = self.store.q("SELECT id, note, status, job_id, created, created_by FROM versions "
                                "WHERE server_id=? ORDER BY id DESC LIMIT 50", (int(sid),))
            return rows

        @r("GET", S + r"/versions/(\d+)")
        def version(req, user, sid, vid):
            v = self.store.one("SELECT * FROM versions WHERE id=? AND server_id=?", (int(vid), int(sid)))
            if not v:
                raise HttpError(404, "Version not found")
            v["files"] = json.loads(v["files"])
            return v

        @r("POST", S + r"/versions/(\d+)/rollback", role="admin")
        def rollback(req, user, sid, vid):
            s = self._server(sid)
            v = self.store.one("SELECT * FROM versions WHERE id=? AND server_id=?", (int(vid), int(sid)))
            if not v:
                raise HttpError(404, "Version not found")
            return self._deploy_files(s, json.loads(v["files"]), {"validate": True, "restart": True},
                                      user, note=f"rollback to v{vid}")

        # operations ----------------------------------------------------
        @r("POST", S + "/install", role="admin")
        def install(req, user, sid):
            s = self._server(sid)
            b = req.json()
            script = scripts.install(enable_tsa=bool(b.get("enable_tsa", True)),
                                     stop_postfix=bool(b.get("stop_postfix", True)))
            jid = self.jobs.submit(s, "install", "Install KumoMTA", script, user["username"], timeout=1800)
            self.store.audit(user["username"], "install", {"server": s["name"], "job": jid})
            return {"job_id": jid}

        @r("GET", S + "/actions")
        def list_actions(req, user, sid):
            s = self._server(sid)
            return [{"id": k, "title": v[0], "command": v[1]} for k, v in scripts.actions(s["config"]).items()]

        @r("POST", S + r"/actions/([a-z_]+)")
        def run_action(req, user, sid, name):
            s = self._server(sid)
            acts = scripts.actions(s["config"])
            if name not in acts:
                raise HttpError(404, "Unknown action")
            if name in ("start", "stop", "restart", "restart_tsa") and user["role"] != "admin":
                raise HttpError(403, "Admin role required")
            title, cmd = acts[name]
            jid = self.jobs.submit(s, "action", title, cmd, user["username"], timeout=300)
            self.store.audit(user["username"], f"action.{name}", {"server": s["name"], "job": jid})
            return {"job_id": jid}

        @r("POST", S + "/exec", role="admin")
        def run_exec(req, user, sid):
            s = self._server(sid)
            cmd = (req.json().get("command") or "").strip()
            if not cmd:
                raise HttpError(400, "Command is empty")
            if len(cmd) > 20000:
                raise HttpError(400, "Command too long")
            jid = self.jobs.submit(s, "exec", cmd.splitlines()[0][:120], cmd, user["username"], timeout=900)
            self.store.audit(user["username"], "exec", {"server": s["name"], "job": jid, "command": cmd[:1000]})
            return {"job_id": jid}

        @r("POST", S + "/dkim/generate", role="admin")
        def dkim_generate(req, user, sid):
            s = self._server(sid)
            b = req.json()
            dom, sel = b.get("domain", ""), b.get("selector", "")
            algo = b.get("algo", "sha256")
            bits = int(b.get("bits") or 2048)
            if not generator.DOMAIN_RE.match(dom) or not generator.NAME_RE.match(sel):
                raise HttpError(400, "Invalid domain or selector")
            if algo not in ("sha256", "ed25519") or bits not in (1024, 2048, 4096):
                raise HttpError(400, "Invalid algorithm or key size")
            script = scripts.dkim_generate(dom, sel, algo, bits, bool(b.get("overwrite")))
            sid_i = int(sid)

            def done(code, output):
                m = re.search(r"^DKIM_PUB=(\S+)$", output, re.M)
                kt = re.search(r"^DKIM_KTYPE=(\S+)$", output, re.M)
                if code != 0 or not m:
                    return None
                srv = self.store.get_server(sid_i)
                cfg = srv["config"]
                entries = [d for d in cfg.get("dkim", []) if d.get("domain") != dom]
                entries.append({"domain": dom, "selector": sel, "algo": algo, "bits": bits,
                                "public_key": m.group(1), "key_type": kt.group(1) if kt else "rsa"})
                cfg["dkim"] = sorted(entries, key=lambda d: d["domain"])
                self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), sid_i))
                return (f"\n==> Saved to portal. Publish this DNS TXT record:\n"
                        f"{sel}._domainkey.{dom}  TXT  \"v=DKIM1; k={kt.group(1) if kt else 'rsa'}; p={m.group(1)}\"\n"
                        "==> Deploy the config to start signing.\n")

            jid = self.jobs.submit(s, "dkim", f"DKIM key {sel}._domainkey.{dom}", script, user["username"],
                                   timeout=120, on_done=done)
            self.store.audit(user["username"], "dkim.generate", {"server": s["name"], "domain": dom})
            return {"job_id": jid}

        @r("POST", S + "/dkim/import", role="admin")
        def dkim_import(req, user, sid):
            """Use an existing DKIM private key (e.g. moved from PowerMTA or another provider)."""
            s = self._server(sid)
            b = req.json()
            dom, sel = (b.get("domain") or "").strip().lower(), (b.get("selector") or "").strip()
            pem = (b.get("private_key") or "").strip()
            if not generator.DOMAIN_RE.match(dom) or not generator.NAME_RE.match(sel):
                raise HttpError(400, "Invalid domain or selector")
            if not re.search(r"-----BEGIN [A-Z ]*PRIVATE KEY-----", pem) or len(pem) > 16000:
                raise HttpError(400, "Paste the PRIVATE key in PEM format (-----BEGIN ... PRIVATE KEY-----)")
            if "ENCRYPTED" in pem:
                raise HttpError(400, "This key is password-protected. Decrypt it first: openssl pkey -in old.key -out new.key")
            sid_i = int(sid)

            def done(code, output):
                m = re.search(r"^DKIM_PUB=(\S+)$", output, re.M)
                kt = re.search(r"^DKIM_KTYPE=(\S+)$", output, re.M)
                if code != 0 or not m:
                    return None
                ktype = kt.group(1) if kt else "rsa"
                srv = self.store.get_server(sid_i)
                cfg = srv["config"]
                entries = [d for d in cfg.get("dkim", []) if d.get("domain") != dom]
                entries.append({"domain": dom, "selector": sel, "algo": "ed25519" if ktype == "ed25519" else "sha256",
                                "public_key": m.group(1), "key_type": ktype, "imported": True})
                cfg["dkim"] = sorted(entries, key=lambda d: d["domain"])
                self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), sid_i))
                return (f"\n==> Saved to portal. Your DNS must have this TXT record (if you moved the key, it already does):\n"
                        f"{sel}._domainkey.{dom}  TXT  \"v=DKIM1; k={ktype}; p={m.group(1)}\"\n"
                        "==> Click Check DNS, then Deploy to start signing.\n")

            jid = self.jobs.submit(s, "dkim", f"Import DKIM key {sel}._domainkey.{dom}",
                                   scripts.dkim_import(dom, sel, pem, bool(b.get("overwrite"))), user["username"],
                                   timeout=60, on_done=done, stored_script="(redacted: contains a DKIM private key)")
            self.store.audit(user["username"], "dkim.import", {"server": s["name"], "domain": dom, "selector": sel})
            return {"job_id": jid}

        @r("POST", S + "/test-send", role="admin")
        def test_send(req, user, sid):
            s = self._server(sid)
            b = req.json()
            if not EMAIL_RE.match(b.get("from", "")) or not EMAIL_RE.match(b.get("to", "")):
                raise HttpError(400, "Enter valid from/to email addresses")
            tenant, pool = b.get("tenant", ""), b.get("pool", "")
            if tenant and not generator.NAME_RE.match(tenant):
                raise HttpError(400, "Invalid tenant")
            cfg = dict(generator.DEFAULT_CONFIG)
            cfg.update(s["config"])
            label = f"tenant {tenant}" if tenant else ""
            if pool:
                p = next((x for x in cfg.get("pools", []) if x["name"] == pool), None)
                if not p:
                    raise HttpError(400, "Unknown pool")
                tenant = generator.POOL_TENANT_PREFIX + pool
                ips = {x["name"]: x["source_address"] for x in cfg.get("sources", [])}
                label = f"pool {pool} ({', '.join(ips.get(m['source'], m['source']) for m in p['members'])})"
            script = scripts.test_send(cfg["http_listen"], b["from"], b["to"], tenant, cfg["tenant_header"] or "X-Tenant",
                                       route_label=label)
            jid = self.jobs.submit(s, "test", f"Test send to {b['to']}", script, user["username"], timeout=60)
            self.store.audit(user["username"], "test-send", {"server": s["name"], "to": b["to"]})
            return {"job_id": jid}

        @r("POST", S + "/smtp-test", role="admin")
        def smtp_test(req, user, sid):
            s = self._server(sid)
            b = req.json()
            cfg = generator.normalize(s["config"])
            if not cfg["smtp_auth"]["listen"]:
                raise HttpError(400, "No SMTP AUTH listener configured")
            username, password = b.get("username", ""), b.get("password", "")
            if username and not password:
                stored = next((x for x in s["config"].get("smtp_users", []) if x.get("username") == username), None)
                password = self.box.decrypt(stored.get("pw_enc", "")) if stored else None
                if not password:
                    raise HttpError(400, "No stored password for this user - type it, or Reset the user to get a viewable password")
            if not username or not password:
                raise HttpError(400, "Enter the username and password to test")
            to = b.get("to", "")
            if to and (not EMAIL_RE.match(to) or not EMAIL_RE.match(b.get("from", ""))):
                raise HttpError(400, "Enter valid from/to addresses (or leave 'to' empty to test login only)")
            tenant = b.get("tenant", "")
            if tenant and not generator.NAME_RE.match(tenant):
                raise HttpError(400, "Invalid tenant/pool name")
            lhost, _, port = cfg["smtp_auth"]["listen"][0].rpartition(":")
            lhost = lhost.strip("[]")
            if lhost in ("", "0.0.0.0", "::"):  # listening on all addresses -> test via localhost
                lhost = "127.0.0.1"
            script = scripts.smtp_login_test(lhost, port, username, password, b.get("from", ""), to,
                                             tenant, cfg["tenant_header"] or "X-Tenant")
            jid = self.jobs.submit(s, "smtp-test", f"SMTP AUTH test as {username}", script, user["username"],
                                   timeout=60, stored_script="(redacted: contains SMTP password)")
            self.store.audit(user["username"], "smtp-test", {"server": s["name"], "smtp_user": username, "to": to})
            return {"job_id": jid}

        @r("POST", S + "/log-retention", role="admin")
        def log_retention(req, user, sid):
            s = self._server(sid)
            try:
                days = int(req.json().get("days", 3))
            except (TypeError, ValueError):
                raise HttpError(400, "Days must be a number")
            if not 0 <= days <= 365:
                raise HttpError(400, "Days must be between 0 (off) and 365")
            cfg = s["config"]
            cfg["log_retention_days"] = days
            self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), s["id"]))
            jid = self.jobs.submit(s, "logs", f"Log cleanup: keep {days} day(s)" if days else "Log cleanup: off",
                                   scripts.log_retention(days), user["username"], timeout=300)
            self.store.audit(user["username"], "log_retention", {"server": s["name"], "days": days})
            return {"job_id": jid}

        @r("POST", S + "/force-restart", role="admin")
        def force_restart(req, user, sid):
            s = self._server(sid)
            try:
                listens, _ = self._listens(generator.normalize(s["config"]))
            except generator.ConfigError:
                listens = []
            jid = self.jobs.submit(s, "force-restart", "KUMO force restart", scripts.force_restart(listens),
                                   user["username"], timeout=300)
            self.store.audit(user["username"], "force_restart", {"server": s["name"]})
            return {"job_id": jid}

        @r("POST", S + "/port-check", role="admin")
        def port_check(req, user, sid):
            s = self._server(sid)
            try:
                cfg = generator.normalize(s["config"])
            except generator.ConfigError as e:
                raise HttpError(400, "Saved config is invalid:\n" + str(e))
            listens, _ = self._listens(cfg)
            if not listens:
                raise HttpError(400, "No SMTP listeners configured")
            src_ip = {x["name"]: x["source_address"] for x in cfg["sources"]}
            stored = {x.get("username"): x for x in s["config"].get("smtp_users", [])}
            tests, ports = [], []
            for addr in listens:
                host, _, port = addr.rpartition(":")
                host, port = host.strip("[]"), int(port)
                if port not in ports:
                    ports.append(port)
                for u in cfg["smtp_users"]:
                    if not u["enabled"]:
                        continue
                    pool = next((p for p in cfg["pools"] if p["name"] == u["pool"]), None)
                    ips = [src_ip.get(m["source"]) for m in (pool or {}).get("members", [])]
                    ip = ips[0] if len(ips) == 1 and ips[0] else "127.0.0.1"
                    if host not in ("", "0.0.0.0", "::") and host != ip:
                        continue  # this listener is bound to another address
                    pw = self.box.decrypt(stored.get(u["username"], {}).get("pw_enc", ""))
                    tests.append({"user": u["username"], "ip": ip if host in ("", "0.0.0.0", "::") else host,
                                  "port": port, "pw": pw})
            if not tests:
                raise HttpError(400, "No enabled SMTP users to test - create users first")
            dom = (cfg["hostname"].split(".", 1)[-1] if cfg["hostname"].count(".") >= 2 else cfg["hostname"]) or "example.com"
            jid = self.jobs.submit(s, "port-check", f"Port check ({len(tests)} tests)",
                                   scripts.port_check(tests, ports, f"port-check@{dom}"), user["username"],
                                   timeout=300, stored_script="(redacted: contains SMTP passwords)")
            self.store.audit(user["username"], "port_check", {"server": s["name"]})
            return {"job_id": jid}

        @r("POST", S + "/config-check")
        def config_check(req, user, sid):
            s = self._server(sid)
            try:
                cfg = generator.normalize(s["config"])
            except generator.ConfigError as e:
                raise HttpError(400, "Saved config is invalid:\n" + str(e))
            files = generator.render_all(cfg)
            expected = {p: hashlib.sha256(c.encode()).hexdigest() for p, c in files.items()}
            extra = [(f"DKIM {d['domain']}", generator.dkim_key_path(d["domain"], d["selector"])) for d in cfg["dkim"]]
            sa = cfg["smtp_auth"]
            if sa.get("tls_certificate"):
                extra += [("TLS certificate", sa["tls_certificate"]), ("TLS key", sa["tls_private_key"])]
            listens, source_ips = self._listens(cfg)
            jid = self.jobs.submit(s, "config-check", "Config check",
                                   scripts.config_check(expected, listens, source_ips, extra), user["username"], timeout=120)
            return {"job_id": jid}

        # ESP-style credentials ---------------------------------------
        @r("GET", S + r"/smtp-users/([^/]+)/password", role="admin")
        def smtp_user_password(req, user, sid, uname):
            s = self._server(sid)
            u = self._smtp_user(s, uname)
            pw = self.box.decrypt(u.get("pw_enc", ""))
            if pw is None:
                raise HttpError(404, "This password was created before passwords were stored. Click Reset to make a new one you can view.")
            self.store.audit(user["username"], "smtp_user.view_password", {"server": s["name"], "smtp_user": u["username"]})
            return {"username": u["username"], "password": pw}

        @r("POST", S + r"/smtp-users/([^/]+)/reset", role="admin")
        def smtp_user_reset(req, user, sid, uname):
            s = self._server(sid)
            cfg = s["config"]
            u = self._smtp_user(s, uname)
            pw = self._set_password(u)
            for i, x in enumerate(cfg["smtp_users"]):
                if x.get("username") == u["username"]:
                    cfg["smtp_users"][i] = u
            self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), s["id"]))
            self.store.audit(user["username"], "smtp_user.reset", {"server": s["name"], "smtp_user": u["username"]})
            return {"username": u["username"], "password": pw, "deploy_needed": True}

        @r("POST", S + "/smtp-users/reset-all", role="admin")
        def smtp_user_reset_all(req, user, sid):
            s = self._server(sid)
            cfg = s["config"]
            only_missing = bool(req.json().get("only_missing"))
            out = []
            for u in cfg.get("smtp_users", []):
                if only_missing and self.box.decrypt(u.get("pw_enc", "")) is not None:
                    continue
                out.append({"username": u["username"], "password": self._set_password(u), "pool": u.get("pool")})
            self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), s["id"]))
            self.store.audit(user["username"], "smtp_user.reset_all", {"server": s["name"], "count": len(out)})
            return {"users": out, "deploy_needed": bool(out)}

        @r("POST", S + "/tls/letsencrypt", role="admin")
        def letsencrypt(req, user, sid):
            s = self._server(sid)
            b = req.json()
            host = (b.get("hostname") or s["config"].get("hostname") or "").strip()
            email = (b.get("email") or "").strip()
            if not generator.DOMAIN_RE.match(host):
                raise HttpError(400, "Set a valid server hostname first (Listeners & settings)")
            if not EMAIL_RE.match(email):
                raise HttpError(400, "Enter a valid email for Let's Encrypt notices")
            sid_i = int(sid)

            def done(code, output):
                crt = re.search(r"^TLS_CERT=(\S+)$", output, re.M)
                key = re.search(r"^TLS_KEY=(\S+)$", output, re.M)
                if code != 0 or not crt or not key:
                    return None
                srv = self.store.get_server(sid_i)
                cfg = srv["config"]
                sa = {**generator.DEFAULT_CONFIG["smtp_auth"], **cfg.get("smtp_auth", {})}
                sa["tls_certificate"], sa["tls_private_key"] = crt.group(1), key.group(1)
                cfg["smtp_auth"] = sa
                self.store.x("UPDATE servers SET config=? WHERE id=?", (json.dumps(cfg), sid_i))
                return "\n==> Certificate paths saved in the portal. Deploy to start using it.\n"

            extra = sorted({x.get("ehlo_domain") for x in s["config"].get("sources", [])
                            if x.get("enabled", True) and generator.DOMAIN_RE.match(x.get("ehlo_domain") or "")} - {host})
            jid = self.jobs.submit(s, "tls", f"Let's Encrypt certificate for {host}" + (f" + {len(extra)} IP hostnames" if extra else ""),
                                   scripts.letsencrypt(host, email, extra), user["username"], timeout=600, on_done=done)
            self.store.audit(user["username"], "tls.letsencrypt", {"server": s["name"], "host": host})
            return {"job_id": jid}

        # jobs ----------------------------------------------------------
        @r("GET", "/api/jobs")
        def list_jobs(req, user):
            sid = req.query.get("server")
            sql = ("SELECT j.id, j.server_id, s.name AS server, j.kind, j.title, j.status, j.exit_code, "
                   "j.created, j.finished, j.created_by FROM jobs j LEFT JOIN servers s ON s.id=j.server_id ")
            if sid:
                return self.store.q(sql + "WHERE j.server_id=? ORDER BY j.id DESC LIMIT 100", (int(sid),))
            return self.store.q(sql + "ORDER BY j.id DESC LIMIT 100")

        @r("GET", r"/api/jobs/(\d+)")
        def get_job(req, user, jid):
            j = self.store.one("SELECT id, server_id, kind, title, script, status, exit_code, created, finished, "
                               "created_by FROM jobs WHERE id=?", (int(jid),))
            if not j:
                raise HttpError(404, "Job not found")
            offset = int(req.query.get("offset", 0))
            out = self.jobs.output(int(jid))
            j["output"] = out[offset:]
            j["offset"] = len(out)
            if j["status"] == "running" and int(jid) not in self.jobs.live:
                j = {**j, **self.store.one("SELECT status, exit_code, finished FROM jobs WHERE id=?", (int(jid),))}
            return j

        @r("POST", r"/api/jobs/(\d+)/cancel", role="admin")
        def cancel_job(req, user, jid):
            return {"cancelled": self.jobs.cancel(int(jid))}

    # -- helpers ---------------------------------------------------------
    def _server(self, sid):
        s = self.store.get_server(int(sid))
        if not s:
            raise HttpError(404, "Server not found")
        return s

    def _encrypt_new_passwords(self, body):
        for u in (body or {}).get("smtp_users", []) or []:
            if u.get("password"):
                u["pw_enc"] = self.box.encrypt(u["password"])
        return body

    def _smtp_user(self, s, uname):
        from urllib.parse import unquote
        uname = unquote(uname)
        u = next((x for x in s["config"].get("smtp_users", []) if x.get("username") == uname), None)
        if not u:
            raise HttpError(404, "SMTP user not found (save the config first)")
        return dict(u)

    def _set_password(self, u):
        import secrets as _s
        import string as _st
        pw = "".join(_s.choice(_st.ascii_letters + _st.digits) for _ in range(18))
        u["salt"], u["hash"] = generator.hash_smtp_password(pw)
        u["pw_enc"] = self.box.encrypt(pw)
        return pw

    def _server_fields(self, b):
        out = {
            "name": (b.get("name") or "").strip(),
            "mode": b.get("mode") or "ssh",
            "host": (b.get("host") or "").strip(),
            "port": int(b.get("port") or 22),
            "username": (b.get("username") or "root").strip(),
            "key_path": (b.get("key_path") or "").strip(),
            "use_sudo": bool(b.get("use_sudo")),
        }
        if not generator.NAME_RE.match(out["name"]):
            raise HttpError(400, "Name: letters, digits, . _ - (max 64)")
        if out["mode"] not in ("ssh", "local"):
            raise HttpError(400, "Mode must be ssh or local")
        if out["mode"] == "ssh":
            if not HOST_RE.match(out["host"]):
                raise HttpError(400, "Enter a valid host / IP")
            if not USER_RE.match(out["username"]):
                raise HttpError(400, "Invalid SSH username")
        if not (0 < out["port"] < 65536):
            raise HttpError(400, "Invalid port")
        if out["key_path"] and not os.path.isfile(out["key_path"]):
            raise HttpError(400, f"Key file not found on portal host: {out['key_path']}")
        return out

    @staticmethod
    def _listens(cfg):
        listens = list(cfg["smtp_listen"])
        if cfg["smtp_auth"]["enabled"] and any(u["enabled"] for u in cfg["smtp_users"]) and not cfg.get("custom_init_lua", "").strip():
            listens += cfg["smtp_auth"]["listen"]
        return listens, [x["source_address"] for x in cfg["sources"] if x.get("enabled")]

    def _deploy_files(self, s, files, opts, user, note="", listens=None, source_ips=None):
        vid = self.store.x("INSERT INTO versions(server_id,files,note,status,created,created_by) VALUES(?,?,?,?,?,?)",
                           (s["id"], json.dumps(files), note[:200], "pending", time.time(), user["username"]))
        rs = opts.get("restart", "auto")
        restart = rs if rs in ("auto", "always", "never") else ("auto" if rs else "never")
        init = files.get(f"{generator.POLICY_DIR}/init.lua", "")
        validate_init = init.replace(f"{generator.POLICY_DIR}/", "__KP_STAGE__/")
        script = scripts.deploy(files, validate=bool(opts.get("validate", True)), restart=restart,
                                listens=listens, source_ips=source_ips, validate_init=validate_init)

        def done(code, output):
            ok = code == 0 and "DEPLOY_OK" in output
            self.store.x("UPDATE versions SET status=? WHERE id=?", ("applied" if ok else "failed", vid))
            return None

        jid = self.jobs.submit(s, "deploy", f"Deploy config v{vid}" + (f" ({note})" if note else ""),
                               script, user["username"], timeout=600, on_done=done)
        self.store.x("UPDATE versions SET job_id=? WHERE id=?", (jid, vid))
        self.store.audit(user["username"], "deploy", {"server": s["name"], "version": vid, "job": jid})
        return {"job_id": jid, "version_id": vid}


def make_handler(portal: Portal, secure_cookie: bool):
    class Handler(BaseHTTPRequestHandler):
        server_version = "KumoPortal"
        protocol_version = "HTTP/1.1"

        def log_message(self, fmt, *args):
            sys.stderr.write("%s - %s\n" % (self.client_address[0], fmt % args))

        # request helpers
        def json(self):
            if self._body is None:
                if self._raw is None:
                    raise HttpError(413, "Request too large")
                try:
                    self._body = json.loads(self._raw or b"{}")
                except ValueError:
                    raise HttpError(400, "Invalid JSON")
                if not isinstance(self._body, dict):
                    raise HttpError(400, "Expected a JSON object")
            return self._body

        def _send(self, status, body, ctype="application/json", extra=None):
            if isinstance(body, (dict, list)):
                body = json.dumps(body).encode()
            elif isinstance(body, str):
                body = body.encode()
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Cache-Control", "no-store")
            for k, v in (extra or {}).items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)

        def _dispatch(self, method):
            self._body = None
            self.set_cookie = None
            # Always consume the whole request body. If it is left unread on a keep-alive
            # connection, it gets parsed as the start of the next request ("{}GET" -> 501).
            try:
                n = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                n = 0
            if n > 5 * 1024 * 1024:
                self._raw = None
                self.close_connection = True
            else:
                self._raw = self.rfile.read(n) if n > 0 else b""
            url = urlparse(self.path)
            self.query = {k: v[0] for k, v in parse_qs(url.query).items()}
            if url.path.rstrip("/") == "/live_logView":  # public read-only log page (data needs ?key=)
                return self._static("/live.html", {"X-Robots-Tag": "noindex, nofollow"})
            if not url.path.startswith("/api/"):
                return self._static(url.path)
            cookies = http.cookies.SimpleCookie(self.headers.get("Cookie", ""))
            self.token = cookies["kp_session"].value if "kp_session" in cookies else None
            try:
                # CSRF guard: state-changing requests must come from our JS (custom header).
                if method != "GET" and self.headers.get("X-Requested-With") != "kumoportal":
                    raise HttpError(403, "Missing CSRF header")
                user = portal.store.session_user(self.token)
                for m, rx, role, fn in portal.routes:
                    match = rx.match(url.path)
                    if m == method and match:
                        if role is not None:
                            if not user:
                                raise HttpError(401, "Login required")
                            if role == "admin" and user["role"] != "admin":
                                raise HttpError(403, "Admin role required")
                        result = fn(self, user, *match.groups())
                        extra = {}
                        if self.set_cookie is not None:
                            c = f"kp_session={self.set_cookie}; Path=/; HttpOnly; SameSite=Strict"
                            c += "; Max-Age=43200" if self.set_cookie else "; Max-Age=0"
                            if secure_cookie:
                                c += "; Secure"
                            extra["Set-Cookie"] = c
                        return self._send(200, result, extra=extra)
                raise HttpError(404, "Not found")
            except HttpError as e:
                self._send(e.status, {"error": e.message})
            except Exception:  # noqa: BLE001
                traceback.print_exc()
                self._send(500, {"error": "Internal error - see portal logs"})

        def _static(self, path, extra=None):
            if path in ("", "/"):
                path = "/index.html"
            full = os.path.realpath(os.path.join(STATIC_DIR, path.lstrip("/")))
            if not full.startswith(os.path.realpath(STATIC_DIR)) or not os.path.isfile(full):
                full = os.path.join(STATIC_DIR, "index.html")
            with open(full, "rb") as f:
                data = f.read()
            ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
            self._send(200, data, ctype, {
                "Content-Security-Policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:", **(extra or {})})

        def do_GET(self):
            self._dispatch("GET")

        def do_HEAD(self):
            self._dispatch("GET")

        def do_POST(self):
            override = (self.headers.get("X-HTTP-Method-Override") or "POST").upper()
            self._dispatch(override if override in ("PUT", "DELETE") else "POST")

        def do_PUT(self):
            self._dispatch("PUT")

        def do_DELETE(self):
            self._dispatch("DELETE")

    return Handler


def main(argv=None):
    ap = argparse.ArgumentParser(description="KumoPortal - web control panel for KumoMTA")
    ap.add_argument("--host", default=os.environ.get("KUMOPORTAL_HOST", "0.0.0.0"))
    ap.add_argument("--port", type=int, default=int(os.environ.get("KUMOPORTAL_PORT", "8090")))
    ap.add_argument("--data", default=os.environ.get("KUMOPORTAL_DATA", os.path.expanduser("~/.kumoportal")))
    ap.add_argument("--cert", default=os.environ.get("KUMOPORTAL_CERT"), help="TLS certificate (PEM)")
    ap.add_argument("--key", default=os.environ.get("KUMOPORTAL_KEY"), help="TLS private key (PEM)")
    ap.add_argument("--self-signed", action="store_true", help="Generate and use a self-signed TLS cert")
    ap.add_argument("--reset-admin-password", metavar="PASSWORD", help="Set the 'admin' password and exit")
    args = ap.parse_args(argv)

    portal = Portal(args.data)
    if args.reset_admin_password:
        if portal.store.one("SELECT id FROM users WHERE username='admin'"):
            portal.store.x("UPDATE users SET pw_hash=? WHERE username='admin'", (hash_password(args.reset_admin_password),))
        else:
            portal.store.x("INSERT INTO users(username,pw_hash,role,created) VALUES('admin',?,'admin',?)",
                           (hash_password(args.reset_admin_password), time.time()))
        print("admin password updated")
        return
    env_pw = os.environ.get("KUMOPORTAL_ADMIN_PASSWORD")
    pw = portal.store.ensure_admin(env_pw)
    if pw and env_pw:
        print("First run: created user 'admin' with the password from KUMOPORTAL_ADMIN_PASSWORD")
    elif pw:
        pfile = os.path.join(portal.data_dir, "initial_admin_password.txt")
        with open(pfile, "w") as f:
            f.write(pw + "\n")
        os.chmod(pfile, 0o600)
        print("=" * 60)
        print(f" First run: login 'admin' / '{pw}'")
        print(f" (also saved to {pfile} - change it after login)")
        print("=" * 60)
    portal.portal_key()

    cert, key = args.cert, args.key
    if args.self_signed and not cert:
        cert = os.path.join(portal.data_dir, "tls.crt")
        key = os.path.join(portal.data_dir, "tls.key")
        if not os.path.exists(cert):
            subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "825",
                            "-subj", "/CN=kumoportal", "-keyout", key, "-out", cert], check=True,
                           capture_output=True)
            os.chmod(key, 0o600)
    httpd = ThreadingHTTPServer((args.host, args.port), make_handler(portal, secure_cookie=bool(cert)))
    httpd.daemon_threads = True
    scheme = "http"
    if cert:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(cert, key)
        httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
        scheme = "https"
    print(f"KumoPortal {VERSION} listening on {scheme}://{args.host}:{args.port}  (data: {portal.data_dir})")
    if not cert and args.host not in ("127.0.0.1", "localhost"):
        print("WARNING: serving plain HTTP on a public interface. Use --self-signed / --cert or put it behind nginx.")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
