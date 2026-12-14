"""SQLite persistence for KumoPortal (stdlib only)."""
import hashlib
import hmac
import json
import os
import secrets
import sqlite3
import threading
import time

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    pw_hash TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'admin',
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
    token TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    expires REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS servers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    mode TEXT NOT NULL DEFAULT 'ssh',
    host TEXT NOT NULL DEFAULT '',
    port INTEGER NOT NULL DEFAULT 22,
    username TEXT NOT NULL DEFAULT 'root',
    key_path TEXT NOT NULL DEFAULT '',
    use_sudo INTEGER NOT NULL DEFAULT 0,
    config TEXT NOT NULL DEFAULT '{}',
    last_status TEXT NOT NULL DEFAULT '',
    last_check REAL NOT NULL DEFAULT 0,
    created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER NOT NULL,
    files TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending',
    job_id INTEGER,
    created REAL NOT NULL,
    created_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id INTEGER,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    script TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    exit_code INTEGER,
    output TEXT NOT NULL DEFAULT '',
    created REAL NOT NULL,
    finished REAL,
    created_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS public_links (
    server_id INTEGER PRIMARY KEY,
    token TEXT NOT NULL UNIQUE,
    created REAL NOT NULL,
    created_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts REAL NOT NULL,
    username TEXT NOT NULL,
    action TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT ''
);
"""

PBKDF2_ITERATIONS = 260000


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${salt}${dk.hex()}"


def verify_password(password: str, stored: str) -> bool:
    try:
        _, iters, salt, digest = stored.split("$")
        dk = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), int(iters))
        return hmac.compare_digest(dk.hex(), digest)
    except Exception:
        return False


class Store:
    def __init__(self, path: str):
        self.path = path
        self._lock = threading.RLock()
        os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.executescript(SCHEMA)
        self.conn.commit()
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass

    # -- generic helpers -------------------------------------------------
    def q(self, sql, args=()):
        with self._lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    def one(self, sql, args=()):
        rows = self.q(sql, args)
        return rows[0] if rows else None

    def x(self, sql, args=()):
        with self._lock:
            cur = self.conn.execute(sql, args)
            self.conn.commit()
            return cur.lastrowid

    # -- users / sessions ------------------------------------------------
    def ensure_admin(self, password=None):
        """Create the first admin if no users exist. Returns the password if one was generated."""
        if self.one("SELECT id FROM users LIMIT 1"):
            return None
        pw = password or secrets.token_urlsafe(12)
        self.x("INSERT INTO users(username,pw_hash,role,created) VALUES(?,?,?,?)",
               ("admin", hash_password(pw), "admin", time.time()))
        return pw

    def create_session(self, user_id, ttl=12 * 3600):
        token = secrets.token_urlsafe(32)
        self.x("INSERT INTO sessions(token,user_id,expires) VALUES(?,?,?)", (token, user_id, time.time() + ttl))
        self.x("DELETE FROM sessions WHERE expires < ?", (time.time(),))
        return token

    def session_user(self, token):
        if not token:
            return None
        return self.one(
            "SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id=s.user_id "
            "WHERE s.token=? AND s.expires>?", (token, time.time()))

    def audit(self, username, action, detail=""):
        if not isinstance(detail, str):
            detail = json.dumps(detail)
        self.x("INSERT INTO audit(ts,username,action,detail) VALUES(?,?,?,?)",
               (time.time(), username, action, detail[:4000]))

    # -- servers ---------------------------------------------------------
    def get_server(self, sid):
        s = self.one("SELECT * FROM servers WHERE id=?", (sid,))
        if s:
            s["config"] = json.loads(s["config"] or "{}")
            s["use_sudo"] = bool(s["use_sudo"])
        return s

    def list_servers(self):
        out = []
        for s in self.q("SELECT * FROM servers ORDER BY name"):
            cfg = json.loads(s.pop("config") or "{}")
            s["use_sudo"] = bool(s["use_sudo"])
            s["counts"] = {
                "sources": len(cfg.get("sources", [])),
                "pools": len(cfg.get("pools", [])),
                "dkim": len(cfg.get("dkim", [])),
            }
            out.append(s)
        return out
