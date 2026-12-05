"""Validate the portal's server model and render KumoMTA policy files.

The model is a JSON object per server (see DEFAULT_CONFIG). It renders into the
helper files used by KumoMTA's policy-extras modules:

  /opt/kumomta/etc/policy/init.lua
  /opt/kumomta/etc/policy/sources.toml           (egress sources = IPs, pools)
  /opt/kumomta/etc/policy/queues.toml            (tenants -> pools, queue defaults)
  /opt/kumomta/etc/policy/dkim_data.toml         (DKIM signing)
  /opt/kumomta/etc/policy/listener_domains.toml  (inbound / bounce domains)
  /opt/kumomta/etc/policy/shaping.toml           (traffic shaping)
"""
import copy
import hashlib
import ipaddress
import secrets
import json
import re

POLICY_DIR = "/opt/kumomta/etc/policy"
DKIM_DIR = "/opt/kumomta/etc/dkim"

DEFAULT_CONFIG = {
    "hostname": "",
    "smtp_listen": ["0.0.0.0:25"],
    "relay_hosts": ["127.0.0.1"],
    "http_listen": "127.0.0.1:8000",
    "http_trusted_hosts": ["127.0.0.1", "::1"],
    "tsa_enabled": True,
    "tenant_header": "X-Tenant",
    "remove_tenant_header": True,
    "campaign_header": "X-Campaign",
    "default_pool": "",
    "queue_defaults": {"max_age": "3 days", "retry_interval": "20 minutes", "max_retry_interval": "8 hours"},
    "dkim_headers": ["From", "To", "Subject", "Date", "MIME-Version", "Content-Type", "Sender"],
    "sources": [],           # {name, source_address, ehlo_domain, enabled, note}
    "pools": [],             # {name, members:[{source, weight}]}
    "tenants": [],           # {name, pool}
    "dkim": [],              # {domain, selector, algo, bits, public_key}
    "listener_domains": [],  # {domain, relay_to, log_oob, log_arf}
    "shaping": [             # {domain, source, settings:{...}}
        {"domain": "default", "source": "", "settings": {
            "connection_limit": 10, "max_deliveries_per_connection": 100,
            "max_message_rate": "100/s", "idle_timeout": "60s", "enable_tls": "Opportunistic"}},
    ],
    "smtp_auth": {            # PowerMTA <smtp-user> equivalent (AUTH PLAIN over STARTTLS)
        "enabled": False,
        "listen": ["0.0.0.0:587"],
        "tls_certificate": "",    # empty = KumoMTA's automatic self-signed certificate
        "tls_private_key": "",
    },
    "smtp_users": [],        # {username, salt, hash, pool, allow_override, enabled, note}
    "custom_init_lua": "",
}

POOL_TENANT_PREFIX = "__pool__"
NO_RELAY = "0.0.0.0/32"  # placeholder for "trust no client IP" (an empty list would be invalid Lua->JSON)

NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
DOMAIN_RE = re.compile(r"^(?=.{1,253}$)([A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z0-9-]{2,63}$")
RATE_RE = re.compile(r"^\d+\s*/\s*(s|sec|second|m|min|minute|h|hr|hour|d|day)$")
DURATION_RE = re.compile(r"^[0-9][0-9a-z ]{0,30}$")
HEADER_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")
SMTP_USER_RE = re.compile(r"^[A-Za-z0-9._@+-]{1,128}$")
PATH_RE = re.compile(r"^/[A-Za-z0-9._/@+-]{1,250}$")


def hash_smtp_password(password, salt=None):
    """Salted SHA-256, verified in Lua with kumo.digest.sha256(salt .. password).hex"""
    salt = salt or secrets.token_hex(12)
    return salt, hashlib.sha256((salt + password).encode()).hexdigest()
TLS_VALUES = {"Opportunistic", "OpportunisticInsecure", "Required", "RequiredInsecure", "Disabled"}

# Shaping keys the UI exposes, and their type.
SHAPING_KEYS = {
    "connection_limit": "int",
    "max_connection_rate": "rate",
    "max_deliveries_per_connection": "int",
    "max_message_rate": "rate",
    "idle_timeout": "duration",
    "enable_tls": "tls",
    "max_ready": "int",
    "consecutive_connection_failures_before_delay": "int",
    "connect_timeout": "duration",
}


class ConfigError(ValueError):
    pass


def is_ip(v):
    try:
        ipaddress.ip_address(v)
        return True
    except ValueError:
        return False


def is_listen(v):
    if not isinstance(v, str) or ":" not in v:
        return False
    host, _, port = v.rpartition(":")
    host = host.strip("[]")
    return port.isdigit() and 0 < int(port) < 65536 and (is_ip(host) or DOMAIN_RE.match(host) or host == "localhost")


def is_cidr(v):
    try:
        ipaddress.ip_network(v, strict=False)
        return True
    except ValueError:
        return False


def normalize(cfg: dict) -> dict:
    """Merge with defaults, coerce types and validate. Raises ConfigError listing every problem."""
    out = copy.deepcopy(DEFAULT_CONFIG)
    for k, v in (cfg or {}).items():
        if k in out:
            out[k] = v
    errs = []

    def err(msg):
        errs.append(msg)

    if out["hostname"] and not DOMAIN_RE.match(out["hostname"]):
        err(f"hostname '{out['hostname']}' is not a valid FQDN")
    out["smtp_listen"] = [s.strip() for s in out["smtp_listen"] if str(s).strip()]
    for s in out["smtp_listen"]:
        if not is_listen(s):
            err(f"SMTP listener '{s}' must look like 0.0.0.0:25")
    if not is_listen(out["http_listen"]):
        err(f"HTTP listener '{out['http_listen']}' must look like 127.0.0.1:8000")
    for key in ("relay_hosts", "http_trusted_hosts"):
        out[key] = [s.strip() for s in out[key] if str(s).strip()]
        for h in out[key]:
            if not is_cidr(h):
                err(f"{key}: '{h}' is not an IP or CIDR")
    for key in ("tenant_header", "campaign_header"):
        if out[key] and not HEADER_RE.match(out[key]):
            err(f"{key} '{out[key]}' is not a valid header name")
    out["dkim_headers"] = [h.strip() for h in out["dkim_headers"] if str(h).strip()]
    for h in out["dkim_headers"]:
        if not HEADER_RE.match(h):
            err(f"DKIM header '{h}' is invalid")
    for k, v in list(out["queue_defaults"].items()):
        if v in ("", None):
            out["queue_defaults"].pop(k)
        elif k not in ("max_age", "retry_interval", "max_retry_interval") or not DURATION_RE.match(str(v)):
            err(f"queue default {k}='{v}' is invalid (use e.g. '20 minutes')")

    # Sources (IPs)
    names = set()
    for s in out["sources"]:
        s.setdefault("enabled", True)
        s.setdefault("note", "")
        # EHLO mode: "auto" = follow the IP's PTR (rDNS) record, "manual" = typed by the user
        s.setdefault("ehlo_mode", "manual" if s.get("ehlo_domain") else "auto")
        if s["ehlo_mode"] not in ("auto", "manual"):
            err(f"source '{s.get('name')}': EHLO mode must be auto or manual")
        s["ptr"] = str(s.get("ptr") or "").rstrip(".")[:253]
        s["fcrdns"] = bool(s.get("fcrdns"))
        s["rdns_checked"] = float(s.get("rdns_checked") or 0)
        n = s.get("name", "")
        if not NAME_RE.match(n):
            err(f"source name '{n}' is invalid (letters, digits, . _ -)")
        if n in names:
            err(f"duplicate source name '{n}'")
        names.add(n)
        if not is_ip(s.get("source_address", "")):
            err(f"source '{n}': '{s.get('source_address')}' is not an IP address")
        if s.get("ehlo_domain") and not DOMAIN_RE.match(s["ehlo_domain"]):
            err(f"source '{n}': EHLO domain '{s['ehlo_domain']}' is invalid")
    enabled = {s["name"] for s in out["sources"] if s.get("enabled")}

    # Pools
    pnames = set()
    for p in out["pools"]:
        n = p.get("name", "")
        if not NAME_RE.match(n):
            err(f"pool name '{n}' is invalid")
        if n in pnames:
            err(f"duplicate pool name '{n}'")
        pnames.add(n)
        p["members"] = [m for m in p.get("members", []) if m.get("source")]
        for m in p["members"]:
            if m["source"] not in names:
                err(f"pool '{n}' references unknown source '{m['source']}'")
            try:
                m["weight"] = int(m.get("weight") or 1)
                if m["weight"] < 1:
                    raise ValueError
            except (TypeError, ValueError):
                err(f"pool '{n}': weight for '{m['source']}' must be a positive integer")
        if not [m for m in p["members"] if m["source"] in enabled]:
            err(f"pool '{n}' has no enabled sources")
    if out["default_pool"] and out["default_pool"] not in pnames:
        err(f"default pool '{out['default_pool']}' does not exist")

    # Tenants
    tnames = set()
    for t in out["tenants"]:
        n = t.get("name", "")
        if not NAME_RE.match(n):
            err(f"tenant name '{n}' is invalid")
        if n in tnames:
            err(f"duplicate tenant '{n}'")
        tnames.add(n)
        if t.get("pool") not in pnames:
            err(f"tenant '{n}' references unknown pool '{t.get('pool')}'")

    # DKIM
    seen = set()
    for d in out["dkim"]:
        d.setdefault("algo", "sha256")
        d.setdefault("public_key", "")
        if not DOMAIN_RE.match(d.get("domain", "")):
            err(f"DKIM domain '{d.get('domain')}' is invalid")
        if not NAME_RE.match(d.get("selector", "")):
            err(f"DKIM selector '{d.get('selector')}' is invalid")
        if d["algo"] not in ("sha256", "ed25519"):
            err(f"DKIM algo for {d.get('domain')} must be sha256 or ed25519")
        if d.get("domain") in seen:
            err(f"duplicate DKIM domain '{d.get('domain')}'")
        seen.add(d.get("domain"))

    # Listener domains
    for ld in out["listener_domains"]:
        if not DOMAIN_RE.match(ld.get("domain", "")):
            err(f"listener domain '{ld.get('domain')}' is invalid")
        for k in ("relay_to", "log_oob", "log_arf"):
            ld[k] = bool(ld.get(k))

    # Shaping
    keys = set()
    for r in out["shaping"]:
        dom = r.get("domain", "")
        src = r.get("source", "") or ""
        if dom != "default" and not DOMAIN_RE.match(dom):
            err(f"shaping domain '{dom}' is invalid")
        if src and src not in names:
            err(f"shaping rule for {dom} references unknown source '{src}'")
        if (dom, src) in keys:
            err(f"duplicate shaping rule for {dom}{' / ' + src if src else ''}")
        keys.add((dom, src))
        clean = {}
        for k, v in (r.get("settings") or {}).items():
            if v in ("", None):
                continue
            kind = SHAPING_KEYS.get(k)
            if kind is None:
                err(f"shaping {dom}: unknown option '{k}'")
            elif kind == "int":
                try:
                    clean[k] = int(v)
                except (TypeError, ValueError):
                    err(f"shaping {dom}: {k} must be a number")
            elif kind == "rate" and not RATE_RE.match(str(v)):
                err(f"shaping {dom}: {k}='{v}' must look like 100/s, 500/h")
            elif kind == "duration" and not DURATION_RE.match(str(v)):
                err(f"shaping {dom}: {k}='{v}' must look like 60s or 5 minutes")
            elif kind == "tls" and v not in TLS_VALUES:
                err(f"shaping {dom}: enable_tls must be one of {', '.join(sorted(TLS_VALUES))}")
            else:
                clean.setdefault(k, str(v).replace(" ", "") if kind == "rate" else v)
        r["settings"] = clean
        r["source"] = src

    # SMTP AUTH listener + users
    sa = out["smtp_auth"] = {**DEFAULT_CONFIG["smtp_auth"], **(out.get("smtp_auth") or {})}
    sa["enabled"] = bool(sa.get("enabled"))
    if isinstance(sa["listen"], str):
        sa["listen"] = [sa["listen"]]
    sa["listen"] = [x.strip() for x in sa["listen"] if str(x).strip()]
    for x in sa["listen"]:
        if not is_listen(x):
            err(f"SMTP AUTH listener '{x}' must look like 0.0.0.0:587")
        if x in out["smtp_listen"]:
            err(f"SMTP AUTH listener '{x}' is also a relay listener - use a different port (e.g. 587)")
    if sa["enabled"] and not sa["listen"]:
        err("SMTP AUTH is enabled but has no listen address")
    for k in ("tls_certificate", "tls_private_key"):
        sa[k] = (sa.get(k) or "").strip()
        if sa[k] and not PATH_RE.match(sa[k]):
            err(f"{k} must be an absolute file path on the server")
    if bool(sa["tls_certificate"]) != bool(sa["tls_private_key"]):
        err("Set both the TLS certificate and private key paths, or neither")
    # Listener conflicts: KumoMTA fails to START (not to validate) if two listeners share a port
    # and one of them is a wildcard (0.0.0.0 / ::) or both are the same address.
    all_listens = [("SMTP listen", a) for a in out["smtp_listen"]]
    if sa["enabled"]:
        all_listens += [("SMTP AUTH listen", a) for a in sa["listen"]]
    by_port = {}
    for label, a in all_listens:
        host, _, port = a.rpartition(":")
        by_port.setdefault(port, []).append((label, host.strip("[]"), a))
    for port, items in by_port.items():
        if len(items) < 2:
            continue
        hosts = [h for _, h, _ in items]
        wild = [a for _, h, a in items if h in ("0.0.0.0", "::", "")]
        if wild:
            others = [a for _, h, a in items if a not in wild]
            err(f"port {port}: {wild[0]} already listens on ALL IPs, so {', '.join(others) or wild[1]} cannot also use port {port}. "
                f"Keep only {wild[0]}, or replace it with the specific IPs you want.")
        elif len(set(hosts)) != len(hosts):
            err(f"port {port}: the same address is listed twice ({', '.join(a for _, _, a in items)})")
    unames = set()
    for u in out["smtp_users"]:
        n = (u.get("username") or "").strip()
        u["username"] = n
        u.pop("orig_username", None)
        if not SMTP_USER_RE.match(n):
            err(f"SMTP username '{n}' is invalid (letters, digits, . _ @ + -)")
        if n in unames:
            err(f"duplicate SMTP user '{n}'")
        unames.add(n)
        pw = u.pop("password", "") or ""
        if pw:
            if len(pw) < 8:
                err(f"SMTP user '{n}': password must be at least 8 characters")
            else:
                u["salt"], u["hash"] = hash_smtp_password(pw)
        if not u.get("hash") or not u.get("salt"):
            err(f"SMTP user '{n}': set a password")
        if u.get("pool") not in pnames:
            err(f"SMTP user '{n}': choose an existing pool")
        u["allow_override"] = bool(u.get("allow_override", True))
        u["enabled"] = bool(u.get("enabled", True))
        u["note"] = str(u.get("note") or "")[:200]
        u.pop("has_password", None)
        u.pop("pw_stored", None)
    for t in out["tenants"]:
        if t.get("name", "").startswith(POOL_TENANT_PREFIX):
            err(f"tenant names may not start with {POOL_TENANT_PREFIX}")

    if errs:
        raise ConfigError("\n".join(errs))
    return out


def public_config(cfg):
    """Config as sent to the browser: password hashes replaced by a flag."""
    c = copy.deepcopy(cfg)
    for u in c.get("smtp_users", []):
        u["has_password"] = bool(u.pop("hash", None))
        u["pw_stored"] = bool(u.pop("pw_enc", None))   # password viewable in the portal
        u.pop("salt", None)
    return c


def merge_secrets(incoming, stored):
    """Carry existing password hashes over for users whose password wasn't changed."""
    old = {u.get("username"): u for u in (stored or {}).get("smtp_users", [])}
    for u in (incoming or {}).get("smtp_users", []) or []:
        u.pop("pw_enc", None)  # never trust an encrypted value sent by the browser
        if u.get("password"):
            continue
        src = old.get(u.get("orig_username") or u.get("username"))
        if src and src.get("hash"):
            u["salt"], u["hash"] = src["salt"], src["hash"]
            if src.get("pw_enc"):
                u["pw_enc"] = src["pw_enc"]
    return incoming


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------

def tstr(v) -> str:
    """TOML basic string (JSON escaping is TOML-compatible)."""
    return json.dumps(str(v), ensure_ascii=False)


def tval(v) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, int):
        return str(v)
    if isinstance(v, list):
        return "[" + ", ".join(tval(x) for x in v) + "]"
    return tstr(v)


def lstr(v) -> str:
    """Lua string literal."""
    s = str(v).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n").replace("\r", "\\r")
    return f'"{s}"'


def llist(items) -> str:
    return "{ " + ", ".join(lstr(i) for i in items) + " }"


HEADER = "# Managed by KumoPortal - manual edits will be overwritten on next deploy.\n"


def render_sources(c):
    lines = [HEADER]
    for s in c["sources"]:
        if not s.get("enabled"):
            continue
        if s.get("note"):
            lines.append(f"# {s['note'][:200]}".replace("\n", " "))
        lines.append(f"[source.{tstr(s['name'])}]")
        lines.append(f"source_address = {tstr(s['source_address'])}")
        if s.get("ehlo_domain"):
            lines.append(f"ehlo_domain = {tstr(s['ehlo_domain'])}")
        lines.append("")
    enabled = {s["name"] for s in c["sources"] if s.get("enabled")}
    for p in c["pools"]:
        lines.append(f"[pool.{tstr(p['name'])}]")
        for m in p["members"]:
            if m["source"] not in enabled:
                continue
            lines.append(f"[pool.{tstr(p['name'])}.{tstr(m['source'])}]")
            if int(m.get("weight", 1)) != 1:
                lines.append(f"weight = {int(m['weight'])}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def render_queues(c):
    lines = [HEADER]
    if c["tenant_header"]:
        lines.append(f"tenant_header = {tstr(c['tenant_header'])}")
        lines.append(f"remove_tenant_header = {tval(bool(c['remove_tenant_header']))}")
    if c["campaign_header"]:
        lines.append(f"campaign_header = {tstr(c['campaign_header'])}")
        lines.append("remove_campaign_header = true")
    lines.append("")
    lines.append("[queue.default]")
    if c["default_pool"]:
        lines.append(f"egress_pool = {tstr(c['default_pool'])}")
    for k, v in c["queue_defaults"].items():
        lines.append(f"{k} = {tstr(v)}")
    lines.append("")
    for t in c["tenants"]:
        lines.append(f"[tenant.{tstr(t['name'])}]")
        lines.append(f"egress_pool = {tstr(t['pool'])}")
        lines.append("")
    if c["pools"]:
        lines.append("# One internal tenant per pool (routes SMTP AUTH users and per-IP tests)")
        for p in c["pools"]:
            lines.append(f"[tenant.{tstr(POOL_TENANT_PREFIX + p['name'])}]")
            lines.append(f"egress_pool = {tstr(p['name'])}")
            lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def dkim_key_path(domain, selector):
    return f"{DKIM_DIR}/{domain}/{selector}.key"


def render_dkim(c):
    lines = [HEADER, "[base]", f"headers = {tval(c['dkim_headers'])}", ""]
    for d in c["dkim"]:
        lines.append(f"[domain.{tstr(d['domain'])}]")
        lines.append(f"selector = {tstr(d['selector'])}")
        lines.append(f"algo = {tstr(d['algo'])}")
        lines.append(f"filename = {tstr(dkim_key_path(d['domain'], d['selector']))}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def render_listener_domains(c):
    lines = [HEADER]
    for ld in c["listener_domains"]:
        lines.append(f"[{tstr(ld['domain'])}]")
        for k in ("relay_to", "log_oob", "log_arf"):
            lines.append(f"{k} = {tval(ld[k])}")
        lines.append("")
    # A successful SMTP AUTH does not grant relaying by itself in KumoMTA: relaying for
    # authenticated sessions is granted with relay_from_authz. "*" is the default entry for
    # every recipient domain (explicit entries above still take precedence).
    users = [u["username"] for u in c.get("smtp_users", []) if u.get("enabled")]
    if c.get("smtp_auth", {}).get("enabled") and users and not c.get("custom_init_lua", "").strip():
        lines.append("# SMTP AUTH users (KumoPortal > SMTP Users) may relay to any domain")
        lines.append('["*"]')
        lines.append(f"relay_from_authz = {tval(users)}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def render_shaping(c):
    lines = [HEADER]
    rules = sorted(c["shaping"], key=lambda r: (r["domain"] != "default", r["domain"], r["source"]))
    for r in rules:
        if r["source"]:
            lines.append(f"[{tstr(r['domain'])}.sources.{tstr(r['source'])}]")
        else:
            lines.append(f"[{tstr(r['domain'])}]")
        for k, v in r["settings"].items():
            lines.append(f"{k} = {tval(v)}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def _listener(addr, c, relay_hosts):
    sa = c["smtp_auth"]
    lines = [f"  kumo.start_esmtp_listener {{", f"    listen = {lstr(addr)},"]
    if c["hostname"]:
        lines.append(f"    hostname = {lstr(c['hostname'])},")
    # An empty Lua table {} is read by KumoMTA as a map, not a list, and fails validation.
    # "0.0.0.0/32" never matches a real client, so nobody is trusted and everyone must log in.
    lines.append(f"    relay_hosts = {llist(relay_hosts or [NO_RELAY])},")
    if sa["tls_certificate"]:
        lines.append(f"    tls_certificate = {lstr(sa['tls_certificate'])},")
        lines.append(f"    tls_private_key = {lstr(sa['tls_private_key'])},")
    lines.append("  }")
    return "\n".join(lines) + "\n"


def _auth_block(c):
    """Lua for SMTP AUTH users (PowerMTA <smtp-user> equivalent)."""
    users = [u for u in c["smtp_users"] if u["enabled"]]
    rows = []
    for u in users:
        rows.append(
            f"  [{lstr(u['username'])}] = {{ salt = {lstr(u['salt'])}, hash = {lstr(u['hash'])}, "
            f"tenant = {lstr(POOL_TENANT_PREFIX + u['pool'])}, allow_override = {'true' if u['allow_override'] else 'false'} }},")
    # Names an authenticated user may put in the tenant header: tenant names and pool names.
    routes = [f"  [{lstr(t['name'])}] = {lstr(t['name'])}," for t in c["tenants"]]
    routes += [f"  [{lstr(p['name'])}] = {lstr(POOL_TENANT_PREFIX + p['name'])}," for p in c["pools"]
               if p["name"] not in {t["name"] for t in c["tenants"]}]
    header = c["tenant_header"] or "X-Tenant"
    return f"""
-- SMTP AUTH users (managed in KumoPortal > SMTP Users). Passwords are salted SHA-256.
local SMTP_USERS = {{
{chr(10).join(rows)}
}}
-- Header values an authenticated user may use to pick another tenant / pool
local ROUTES = {{
{chr(10).join(routes)}
}}

kumo.on('smtp_server_auth_plain', function(authz, authc, password, conn_meta)
  local u = SMTP_USERS[authc]
  if not u or password == '' or authz ~= authc then
    return false
  end
  return kumo.digest.sha256(u.salt .. password).hex == u.hash
end)

-- Pick the tenant (and so the IP pool) for a message.
local function route_message(msg)
  local hdr = msg:get_first_named_header_value({lstr(header)})
  queue_helper:apply(msg)
  local user = SMTP_USERS[msg:get_meta('authn_id') or '']
  if user then
    local wanted = hdr and ROUTES[hdr]
    if user.allow_override and wanted then
      msg:set_meta('tenant', wanted)
    else
      msg:set_meta('tenant', user.tenant)
    end
  end
end
"""


def render_init_lua(c):
    if c.get("custom_init_lua", "").strip():
        return c["custom_init_lua"].rstrip() + "\n"
    P = POLICY_DIR
    sa = c["smtp_auth"]
    auth_on = sa["enabled"] and any(u["enabled"] for u in c["smtp_users"])
    listeners = "".join(_listener(a, c, c["relay_hosts"]) for a in c["smtp_listen"])
    if auth_on:
        # No relay_hosts here: every client on this port must log in.
        listeners += "".join(_listener(a, c, []) for a in sa["listen"])
    tsa = c["tsa_enabled"]
    shaper = (
        "local shaper = shaping:setup_with_automation {\n"
        + ("  publish = { 'http://127.0.0.1:8008' },\n  subscribe = { 'http://127.0.0.1:8008' },\n" if tsa else "")
        + f"  extra_files = {{ {lstr(P + '/shaping.toml')} }},\n}}\n"
    )
    route = _auth_block(c) if auth_on else "\nlocal function route_message(msg)\n  queue_helper:apply(msg)\nend\n"
    return f"""-- Managed by KumoPortal - manual edits will be overwritten on next deploy.
-- To take over this file, paste your own policy into "Custom init.lua" in the portal.
local kumo = require 'kumo'
local shaping = require 'policy-extras.shaping'
local queue_module = require 'policy-extras.queue'
local listener_domains = require 'policy-extras.listener_domains'
local sources = require 'policy-extras.sources'
local dkim_sign = require 'policy-extras.dkim_sign'

-- Sending IPs (egress sources) and pools
sources:setup {{ {lstr(P + '/sources.toml')} }}

-- DKIM signing
local dkim_signer = dkim_sign:setup {{ {lstr(P + '/dkim_data.toml')} }}

-- Traffic shaping{' (with TSA automation)' if tsa else ''}
{shaper}
-- Tenants -> pools, queue defaults
local queue_helper = queue_module:setup {{ {lstr(P + '/queues.toml')} }}
{route}
kumo.on('init', function()
  kumo.define_spool {{ name = 'data', path = '/var/spool/kumomta/data', kind = 'RocksDB' }}
  kumo.define_spool {{ name = 'meta', path = '/var/spool/kumomta/meta', kind = 'RocksDB' }}

  kumo.configure_local_logs {{
    log_dir = '/var/log/kumomta',
    max_segment_duration = '1 minute',
  }}

  kumo.configure_bounce_classifier {{
    files = {{ '/opt/kumomta/share/bounce_classifier/iana.toml' }},
  }}

  kumo.start_http_listener {{
    listen = {lstr(c['http_listen'])},
    trusted_hosts = {llist(c['http_trusted_hosts'] or ['127.0.0.1'])},
  }}

{listeners}{'  shaper.setup_publish()' + chr(10) if tsa else ''}end)

kumo.on('get_listener_domain', listener_domains:setup {{ {lstr(P + '/listener_domains.toml')} }})

kumo.on('get_egress_path_config', shaper.get_egress_path_config)

kumo.on('smtp_server_message_received', function(msg)
  route_message(msg)
  dkim_signer(msg)
end)

kumo.on('http_message_generated', function(msg)
  route_message(msg)
  dkim_signer(msg)
end)
"""


def render_all(cfg: dict) -> dict:
    """Returns {absolute_path: content}. cfg must be normalized."""
    P = POLICY_DIR
    return {
        f"{P}/init.lua": render_init_lua(cfg),
        f"{P}/sources.toml": render_sources(cfg),
        f"{P}/queues.toml": render_queues(cfg),
        f"{P}/dkim_data.toml": render_dkim(cfg),
        f"{P}/listener_domains.toml": render_listener_domains(cfg),
        f"{P}/shaping.toml": render_shaping(cfg),
    }
