"""Bash scripts the portal runs on KumoMTA hosts."""
import base64

from .executor import q
from .generator import DKIM_DIR, POLICY_DIR

KUMOD = "/opt/kumomta/sbin/kumod"
KCLI = "/opt/kumomta/sbin/kcli"

PREAMBLE = """set -uo pipefail
export DEBIAN_FRONTEND=noninteractive
export PATH="$PATH:/usr/sbin:/sbin:/opt/kumomta/sbin"
if [ "$(id -u)" -ne 0 ]; then echo "ERROR: needs root. Log in as root or enable 'use sudo' (passwordless sudo) for this server."; exit 1; fi
"""


def probe():
    return """set -u
echo "host=$(hostname -f 2>/dev/null || hostname)"
echo "user=$(id -un) uid=$(id -u)"
. /etc/os-release 2>/dev/null && echo "os=$PRETTY_NAME" && echo "os_id=$ID" && echo "os_version=$VERSION_ID"
echo "kernel=$(uname -r)"
if [ -x /opt/kumomta/sbin/kumod ]; then echo "kumod=$(/opt/kumomta/sbin/kumod --version 2>/dev/null | head -1)"; else echo "kumod=not-installed"; fi
echo "kumomta=$(systemctl is-active kumomta 2>/dev/null || echo unknown)"
echo "tsa=$(systemctl is-active kumo-tsa-daemon 2>/dev/null || echo unknown)"
echo "uptime=$(uptime -p 2>/dev/null || uptime)"
"""


def discover_ips():
    return """set -u
if command -v ip >/dev/null 2>&1; then
  ip -o addr show scope global | awk '{split($4,a,"/"); print "ip", $2, a[1], a[2]}'
else
  for a in $(hostname -I 2>/dev/null); do echo "ip ? $a ?"; done
fi
echo "hostname $(hostname -f 2>/dev/null || hostname)"
"""


def install(enable_tsa=True, stop_postfix=True):
    pkg = "kumomta"
    s = ""
    return PREAMBLE + f"""
set -e
PKG={pkg}
. /etc/os-release
echo "==> Detected $PRETTY_NAME"
case "$ID" in
  ubuntu|debian)
    MAJOR="${{VERSION_ID%%.*}}"
    apt-get update -y
    apt-get install -y curl gnupg ca-certificates openssl
    curl -fsSL "https://openrepo.kumomta.com/kumomta-ubuntu-$MAJOR{s}/public.gpg" | gpg --yes --dearmor -o /usr/share/keyrings/kumomta.gpg
    chmod 644 /usr/share/keyrings/kumomta.gpg
    curl -fsSL "https://openrepo.kumomta.com/files/kumomta-ubuntu$MAJOR{s}.list" > /etc/apt/sources.list.d/kumomta.list
    apt-get update -y
    apt-get install -y "$PKG"
    ;;
  rocky|rhel|almalinux|centos|ol)
    dnf -y install dnf-plugins-core openssl
    dnf config-manager --add-repo "https://openrepo.kumomta.com/files/kumomta-rocky{s}.repo"
    dnf -y install "$PKG"
    ;;
  amzn)
    if [ "${{VERSION_ID%%.*}}" = "2023" ]; then
      dnf -y install dnf-plugins-core openssl
      dnf config-manager --add-repo "https://openrepo.kumomta.com/files/kumomta-amazon2023{s}.repo"
      dnf -y install "$PKG"
    else
      yum install -y yum-utils openssl
      yum-config-manager --add-repo="https://openrepo.kumomta.com/files/kumomta-amazon{s}.repo"
      yum install -y "$PKG"
    fi
    ;;
  *) echo "Unsupported OS '$ID'. See https://docs.kumomta.com/userguide/installation/linux/"; exit 2;;
esac
set +e
{"systemctl disable --now postfix 2>/dev/null && echo '==> Stopped postfix (port 25)'" if stop_postfix else ""}
mkdir -p {DKIM_DIR} && chown -R kumod:kumod {DKIM_DIR}
systemctl enable --now kumomta
{"systemctl enable --now kumo-tsa-daemon" if enable_tsa else ""}
sleep 2
echo "==> Installed: $({KUMOD} --version 2>/dev/null | head -1)"
systemctl --no-pager status kumomta | head -15
"""


def _preflight(listens, source_ips=None):
    """Before touching anything: each listen IP must exist on this host and its port must be free
    (or already held by kumod). Validation can't catch these - they only fail when kumod starts.
    Every enabled sending IP must also exist on the host, otherwise mail through it never leaves."""
    checks = []
    for ip in source_ips or []:
        checks.append(
            f"ip -o addr show | awk '{{print $4}}' | cut -d/ -f1 | grep -qxF {q(ip)} || "
            f"{{ echo \"ERROR: sending IP {ip} is not configured on this server - mail through it can never go out. "
            f"Add it to the network config (netplan) or untick it in the IPs tab.\"; FAIL=1; }}")
    for addr in listens or []:
        host, _, port = addr.rpartition(":")
        host = host.strip("[]")
        if host not in ("", "0.0.0.0", "::"):
            checks.append(
                f"ip -o addr show | awk '{{print $4}}' | cut -d/ -f1 | grep -qxF {q(host)} || "
                f"{{ echo \"ERROR: {addr}: IP {host} is not configured on this server (see: ip -o addr show).\"; FAIL=1; }}")
        checks.append(
            f"OWNER=$(ss -ltnpH \"( sport = :{int(port)} )\" 2>/dev/null | grep -v kumod | grep -oE 'users:\\(\\(\"[^\"]+' | head -1 | cut -d'\"' -f2); "
            f"[ -n \"$OWNER\" ] && {{ echo \"ERROR: {addr}: port {int(port)} is already used by '$OWNER'. Stop it or choose another port.\"; FAIL=1; }}")
    if not checks:
        return ""
    body = "\n".join(checks)
    return f"""echo "==> Pre-flight: checking sending IPs and listen addresses"
FAIL=0
{body}
if [ "$FAIL" = 1 ]; then echo "Nothing was changed - KumoMTA keeps running with the current policy."; exit 7; fi
echo "==> Pre-flight OK"
"""


def deploy(files: dict, validate=True, restart="auto", listens=None, source_ips=None, validate_init=None):
    """Safe deploy:
       1. lock (one deploy at a time)            2. pre-flight (IPs exist, ports free)
       3. write + VALIDATE in a staging folder   -> live policy untouched if invalid
       4. decide restart: auto = only if the init() block (listeners, spool, logs) changed
       5. back up live policy, install new files
       6. restart (or hot-reload) and WAIT until kumod is up and listening; auto-recover on failure
    validate_init: init.lua text with the policy dir replaced by __KP_STAGE__ (so validation reads the
    staged TOML files instead of the live ones)."""
    if restart is True:
        restart = "auto"
    elif restart is False:
        restart = "never"
    stage_writes = []
    installs = []
    for path, content in files.items():
        b64 = base64.b64encode(content.encode()).decode()
        name = path.rsplit("/", 1)[-1]
        stage_writes.append(f"echo {q(b64)} | base64 -d > \"$STAGE/{name}\"")
        mode = "0640" if name.endswith(".lua") else "0644"  # init.lua holds SMTP password hashes
        installs.append(f"install -m {mode} $OWN \"$STAGE/{name}\" {q(path)} || {{ restore; exit 6; }}")
    vinit = base64.b64encode((validate_init or files.get(f"{POLICY_DIR}/init.lua", "")).encode()).decode()
    ports = sorted({a.rpartition(":")[2] for a in (listens or [])})
    port_check = " ".join(ports)
    return PREAMBLE + f"""
POLICY={POLICY_DIR}
if [ ! -x {KUMOD} ]; then echo "ERROR: KumoMTA is not installed on this host. Run Install first."; exit 3; fi
exec 9>/run/kumoportal-deploy.lock
if ! flock -n 9; then echo "ERROR: another deploy is running on this server - wait for it to finish."; exit 8; fi
{_preflight(listens, source_ips)}
STAMP=$(date +%Y%m%d-%H%M%S)
OWN=""; id kumod >/dev/null 2>&1 && OWN="-o kumod -g kumod"
STAGE=/opt/kumomta/etc/policy-staging/$STAMP
mkdir -p "$STAGE" && chmod 750 "$STAGE"
trap 'rm -rf "$STAGE"' EXIT
{chr(10).join(stage_writes)}
echo {q(vinit)} | base64 -d | sed "s#__KP_STAGE__#$STAGE#g" > "$STAGE/validate-init.lua"
[ -n "$OWN" ] && chown -R kumod:kumod /opt/kumomta/etc/policy-staging
echo "==> Prepared {len(files)} policy files in a staging folder"

if {"true" if validate else "false"}; then
  echo "==> Validating the NEW policy before touching the live one"
  VOUT=$({KUMOD} --policy "$STAGE/validate-init.lua" --user kumod --validate 2>&1); VRC=$?
  echo "$VOUT" | grep -v 'fewer than 4 cores'
  if [ "$VRC" -ne 0 ]; then
    echo "ERROR: the new policy is invalid (see above). Nothing was changed - KumoMTA keeps running as before."
    exit 4
  fi
  echo "==> Validation OK"
fi

# Restart only when needed: listeners/spool/logs live in the init() block; everything else is hot-reloaded.
MODE={q(restart)}
NEED=no
if [ "$MODE" = "always" ]; then NEED=yes
elif [ "$MODE" = "auto" ]; then
  NEED=$(python3 - "$POLICY/init.lua" "$STAGE/init.lua" <<'PYEOF'
import sys
def block(p):
    try:
        t = open(p).read()
    except OSError:
        return None
    i = t.find("kumo.on('init'")
    if i < 0:
        return t
    j = t.find("\\nend)", i)
    return t[i:j]
print("yes" if block(sys.argv[1]) != block(sys.argv[2]) else "no")
PYEOF
)
  systemctl is-active --quiet kumomta || NEED=yes
fi

BACKUP=/opt/kumomta/etc/policy-backups/$STAMP
mkdir -p "$BACKUP" "$POLICY"
cp -a "$POLICY"/. "$BACKUP"/ 2>/dev/null
echo "==> Backed up current policy to $BACKUP"
restore() {{
  echo "==> Restoring previous policy from $BACKUP"
  rm -f "$POLICY"/*.lua "$POLICY"/*.toml
  cp -a "$BACKUP"/. "$POLICY"/
}}
{chr(10).join(installs)}
echo "==> Installed new policy files"

wait_up() {{
  # kumod must be active, stay active, and listen on every configured SMTP port
  for i in $(seq 1 30); do
    sleep 1
    systemctl is-active --quiet kumomta || continue
    ok=1
    for p in {port_check}; do ss -ltnpH "( sport = :$p )" 2>/dev/null | grep -q kumod || ok=0; done
    [ "$ok" = 1 ] && [ "$i" -ge 3 ] && return 0
  done
  return 1
}}

if [ "$NEED" = yes ]; then
  echo "==> Restarting kumomta (listeners or service settings changed)"
  SINCE=$(date '+%Y-%m-%d %H:%M:%S')
  systemctl reset-failed kumomta 2>/dev/null
  systemctl restart kumomta
  if ! wait_up; then
    echo "ERROR: kumomta did not come up with the new policy. KumoMTA said:"
    journalctl -u kumomta --since "$SINCE" --no-pager -o cat 2>/dev/null | grep -v 'fewer than 4 cores' | grep -iE 'error|fail|bind|address|denied|panic' | head -20
    restore
    echo "==> Starting kumomta again with the previous policy"
    systemctl reset-failed kumomta 2>/dev/null
    sleep 2
    systemctl restart kumomta
    if wait_up; then echo "==> kumomta is running again with the previous policy (nothing changed)."
    else echo "ERROR: kumomta is still not running. Check: journalctl -u kumomta -n 80"; fi
    exit 5
  fi
  echo "==> kumomta restarted and listening"
else
  echo "==> No restart needed - KumoMTA picks up the changed files automatically"
  sleep 3
  if ! systemctl is-active --quiet kumomta; then
    echo "WARNING: kumomta was not running - starting it"
    systemctl reset-failed kumomta 2>/dev/null; systemctl start kumomta
    wait_up || {{ echo "ERROR: kumomta does not start - check: journalctl -u kumomta -n 80"; exit 5; }}
  fi
fi
ls -1t /opt/kumomta/etc/policy-backups | tail -n +21 | while read -r d; do rm -rf "/opt/kumomta/etc/policy-backups/$d"; done
echo "DEPLOY_OK"
"""


def dkim_generate(domain, selector, algo="sha256", bits=2048, overwrite=False):
    d = f"{DKIM_DIR}/{domain}"
    key = f"{d}/{selector}.key"
    pub = f"{d}/{selector}.pub"
    if algo == "ed25519":
        gen = f"openssl genpkey -algorithm ed25519 -out {q(key)}"
        extract = (f"openssl pkey -in {q(key)} -pubout -outform DER | tail -c 32 | base64 -w0")
        ktype = "ed25519"
    else:
        gen = f"openssl genrsa -f4 -out {q(key)} {int(bits)}"
        extract = f"openssl rsa -in {q(key)} -pubout -outform PEM 2>/dev/null | grep -v -- '-----' | tr -d '\\n'"
        ktype = "rsa"
    return PREAMBLE + f"""
set -e
mkdir -p {q(d)}
if [ -f {q(key)} ] && [ "{1 if overwrite else 0}" != "1" ]; then
  echo "==> Key {key} already exists - reusing it (tick 'overwrite' to rotate)."
else
  {gen}
  echo "==> Generated {ktype} key {key}"
fi
openssl pkey -in {q(key)} -pubout -out {q(pub)} 2>/dev/null || true
chown -R kumod:kumod {q(DKIM_DIR)} 2>/dev/null || true
chmod 600 {q(key)}
echo "DKIM_KTYPE={ktype}"
echo "DKIM_PUB=$({extract})"
"""


def dkim_import(domain, selector, private_key_pem, overwrite=False):
    """Install an EXISTING DKIM private key (moved from another server / provider).
    Checks it with openssl, detects RSA / Ed25519, prints the public key for the DNS record."""
    d = f"{DKIM_DIR}/{domain}"
    key = f"{d}/{selector}.key"
    b64 = base64.b64encode(private_key_pem.strip().encode() + b"\n").decode()
    return PREAMBLE + f"""
umask 077
mkdir -p {q(d)}
TMP=$(mktemp {q(d)}/.import.XXXXXX)
trap 'rm -f "$TMP"' EXIT
echo {q(b64)} | base64 -d > "$TMP"
if ! openssl pkey -in "$TMP" -noout 2>/dev/null; then
  echo "ERROR: this is not a valid PEM private key (it must start with -----BEGIN ... PRIVATE KEY-----)."
  echo "       Encrypted keys (with a passphrase) are not supported - decrypt it first: openssl pkey -in old.key -out new.key"
  exit 4
fi
if openssl pkey -in "$TMP" -text -noout 2>/dev/null | head -1 | grep -qi ed25519; then KT=ed25519
  PUB=$(openssl pkey -in "$TMP" -pubout -outform DER | tail -c 32 | base64 -w0)
else KT=rsa
  BITS=$(openssl pkey -in "$TMP" -text -noout 2>/dev/null | head -1 | grep -oE '[0-9]+' | head -1)
  [ -n "$BITS" ] && [ "$BITS" -lt 1024 ] && {{ echo "ERROR: RSA key is only $BITS bits - use at least 1024 (2048 recommended)."; exit 4; }}
  PUB=$(openssl pkey -in "$TMP" -pubout -outform PEM 2>/dev/null | grep -v -- '-----' | tr -d '\\n')
  echo "==> RSA key, $BITS bits"
fi
if [ -f {q(key)} ] && ! cmp -s "$TMP" {q(key)} && [ "{1 if overwrite else 0}" != "1" ]; then
  echo "ERROR: {key} already exists with a DIFFERENT key. Tick 'overwrite' to replace it."
  exit 5
fi
if [ -f {q(key)} ] && ! cmp -s "$TMP" {q(key)}; then cp -a {q(key)} {q(key)}.bak-$(date +%Y%m%d%H%M%S) && echo "==> Old key backed up next to it"; fi
mv "$TMP" {q(key)}
trap - EXIT
openssl pkey -in {q(key)} -pubout -out {q(d)}/{q(selector)}.pub 2>/dev/null || true
chown -R kumod:kumod {q(DKIM_DIR)} 2>/dev/null || true
chmod 600 {q(key)}
echo "==> Installed {key} (owner kumod, mode 600)"
echo "DKIM_KTYPE=$KT"
echo "DKIM_PUB=$PUB"
"""


def test_send(http_listen, sender, recipient, tenant="", tenant_header="X-Tenant", subject="KumoPortal test",
              route_label=""):
    """Inject a properly formed test message (Message-ID, Date, MIME headers) via the HTTP API."""
    import json
    import time
    import uuid
    from email.utils import formatdate
    dom = sender.rsplit("@", 1)[-1]
    msgid = f"<{uuid.uuid4().hex}.{int(time.time())}@{dom}>"
    headers = (
        f"From: {sender}\r\nTo: {recipient}\r\nSubject: {subject}\r\n"
        f"Date: {formatdate(localtime=True)}\r\nMessage-ID: {msgid}\r\n"
        "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n")
    if tenant:
        headers += f"{tenant_header}: {tenant}\r\n"
    body = ("This is a test message sent from KumoPortal.\r\n\r\n"
            f"Message-ID: {msgid}\r\nRoute: {route_label or 'default pool'}\r\n")
    payload = json.dumps({
        "envelope_sender": sender,
        "content": headers + "\r\n" + body,
        "recipients": [{"email": recipient}],
    })
    host = http_listen.replace("0.0.0.0", "127.0.0.1")
    return f"""set -u
echo "==> Message-ID: {msgid}"
echo "==> Route: {route_label or 'default pool'}"
curl -sS -m 20 -H 'Content-Type: application/json' -X POST http://{host}/api/inject/v1 -d {q(payload)}
echo
echo "==> Accepted by KumoMTA. Check Monitor > Dashboard (search the recipient) for the delivery result."
"""


def actions(cfg):
    """Named one-click actions (PMTA-style 'pmta <cmd>' equivalents)."""
    http = (cfg.get("http_listen") or "127.0.0.1:8000").replace("0.0.0.0", "127.0.0.1")
    kc = f"{KCLI} --endpoint http://{http}"
    return {
        "status": ("Service status", "systemctl --no-pager status kumomta kumo-tsa-daemon | head -40"),
        "start": ("Start KumoMTA", "systemctl start kumomta && systemctl is-active kumomta"),
        "stop": ("Stop KumoMTA", "systemctl stop kumomta; systemctl is-active kumomta; true"),
        "restart": ("Restart KumoMTA", "systemctl restart kumomta && sleep 2 && systemctl is-active kumomta"),
        "restart_tsa": ("Restart TSA daemon", "systemctl restart kumo-tsa-daemon && systemctl is-active kumo-tsa-daemon"),
        "logs": ("Service logs (last 200)", "journalctl -u kumomta -n 200 --no-pager"),
        "queue_summary": ("Queue summary", f"{kc} queue-summary"),
        "validate": ("Validate live policy", f"{KUMOD} --policy {POLICY_DIR}/init.lua --user kumod --validate && echo VALID"),
        "version": ("KumoMTA version", f"{KUMOD} --version"),
        "ports": ("Listening ports", "ss -ltnp | grep -E 'kumod|tsa|:25 |:587 |:8000|:8008' || ss -ltnp"),
        "disk": ("Spool & log disk usage", "df -h /var/spool/kumomta /var/log/kumomta 2>/dev/null; du -sh /var/spool/kumomta/* 2>/dev/null"),
        "ips": ("Interface IPs", "ip -o addr show scope global"),
        "policy_ls": ("Policy files on server", f"ls -la {POLICY_DIR}; echo; ls -1t /opt/kumomta/etc/policy-backups 2>/dev/null | head"),
        "security": ("Security check (OpenSSH CVEs, firewall, SSH config, open relay, file permissions)",
                     _remote_py("security-check.sh")),
        "recent_log": ("Latest delivery log lines", "f=$(ls -1t /var/log/kumomta/* 2>/dev/null | head -1); [ -n \"$f\" ] && (zstdcat \"$f\" 2>/dev/null || cat \"$f\") | tail -n 30"),
    }


def smtp_login_test(host, port, username, password, sender, recipient, tenant="", tenant_header="X-Tenant"):
    """Log in with AUTH PLAIN over STARTTLS from the server itself and send a test message."""
    import json
    args = base64.b64encode(json.dumps({
        "host": host, "port": int(port), "user": username, "pw": password, "from": sender, "to": recipient,
        "tenant": tenant, "tenant_header": tenant_header}).encode()).decode()
    return f"""set -u
command -v python3 >/dev/null || {{ echo "python3 is needed on the server for this test"; exit 2; }}
KP_ARGS={q(args)} python3 - <<'PY'
import base64, json, os, smtplib, ssl, sys
from email.message import EmailMessage
from email.utils import formatdate, make_msgid
a = json.loads(base64.b64decode(os.environ["KP_ARGS"]))
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
try:
    print(f"==> Connecting to {{a['host']}}:{{a['port']}}")
    s = smtplib.SMTP(a["host"], a["port"], timeout=20)
    s.ehlo("kumoportal-test")
    if not s.has_extn("starttls"):
        sys.exit("ERROR: server does not offer STARTTLS on this port")
    s.starttls(context=ctx); s.ehlo("kumoportal-test")
    print("==> STARTTLS OK, AUTH methods:", s.esmtp_features.get("auth", "(none)"))
    s.login(a["user"], a["pw"])
    print(f"==> AUTH PLAIN OK as {{a['user']}}")
    if a["to"]:
        m = EmailMessage()
        m["From"], m["To"], m["Subject"] = a["from"], a["to"], "KumoPortal SMTP AUTH test"
        m["Date"] = formatdate(localtime=True)
        m["Message-ID"] = make_msgid(domain=a["from"].rsplit("@", 1)[-1])
        print("==> Message-ID:", m["Message-ID"])
        if a["tenant"]:
            m[a["tenant_header"]] = a["tenant"]
        m.set_content("Test message sent with SMTP AUTH through KumoMTA.")
        s.send_message(m)
        print(f"==> Message accepted for {{a['to']}}")
    s.quit()
except smtplib.SMTPAuthenticationError as e:
    sys.exit(f"ERROR: login rejected ({{e.smtp_code}} {{e.smtp_error.decode(errors='replace')}})")
except Exception as e:
    sys.exit(f"ERROR: {{e}}")
PY
"""


def letsencrypt(hostname, email, extra_names=None):
    """One certificate for the server hostname plus every per-IP hostname that already points at this
    server (names whose DNS is not ready yet are skipped, so one missing record can't break the request)."""
    tls = "/opt/kumomta/etc/tls"
    crt, key = f"{tls}/{hostname}.crt", f"{tls}/{hostname}.key"
    names = " ".join(q(n) for n in dict.fromkeys([hostname] + list(extra_names or [])))
    return PREAMBLE + f"""
set -e
MYIPS=$(ip -o addr show | awk '{{print $4}}' | cut -d/ -f1)
DOMS=""
for n in {names}; do
  R=$(getent ahostsv4 "$n" | awk '{{print $1}}' | sort -u)
  if [ -n "$R" ] && echo "$R" | grep -qxF -f <(echo "$MYIPS"); then DOMS="$DOMS -d $n"; echo "==> include $n"
  elif [ "$n" = {q(hostname)} ]; then echo "ERROR: {hostname} does not resolve to this server yet - add its DNS A record first."; exit 2
  else echo "==> skip $n (no DNS A record pointing to this server yet - add it and request again later)"; fi
done
if ! command -v certbot >/dev/null; then
  echo "==> Installing certbot"
  if command -v apt-get >/dev/null; then apt-get update -y && apt-get install -y certbot
  else dnf install -y epel-release && dnf install -y certbot; fi
fi
echo "==> Requesting one certificate for:$DOMS (port 80 must be open)"
certbot certonly --standalone --non-interactive --agree-tos -m {q(email)} --cert-name {q(hostname)} --expand $DOMS --keep-until-expiring
mkdir -p {tls}
HOOK=/etc/letsencrypt/renewal-hooks/deploy/kumomta.sh
cat > "$HOOK" <<'HOOKEOF'
#!/bin/bash
cp -L /etc/letsencrypt/live/{hostname}/fullchain.pem {crt}
cp -L /etc/letsencrypt/live/{hostname}/privkey.pem {key}
chown kumod:kumod {crt} {key}; chmod 600 {key}
systemctl restart kumomta
HOOKEOF
chmod +x "$HOOK"
cp -L /etc/letsencrypt/live/{hostname}/fullchain.pem {crt}
cp -L /etc/letsencrypt/live/{hostname}/privkey.pem {key}
chown kumod:kumod {crt} {key}; chmod 600 {key}
echo "==> Installed {crt} (auto-renews via certbot timer)"
echo "TLS_CERT={crt}"
echo "TLS_KEY={key}"
"""


def _remote_py(name):
    import os
    with open(os.path.join(os.path.dirname(__file__), "remote", name)) as f:
        return f.read()


def maillog(date, find="", provider=None, limit=500, tz=None):
    """Read KumoMTA delivery logs for one day on the server; prints one JSON document.
    tz = viewer's offset from UTC in minutes (dates and times are shown in the viewer's timezone)."""
    import json
    args = base64.b64encode(json.dumps({"date": date, "find": find, "provider": provider or [],
                                        "limit": limit, "tz": tz}).encode()).decode()
    return f"""set -u
command -v python3 >/dev/null || {{ echo '{{"error": "python3 is needed on the server"}}'; exit 0; }}
KP_ARGS={q(args)} python3 - <<'PYEOF'
{_remote_py("maillog.py")}
PYEOF
"""


def monitor(cfg):
    """PowerMTA 'show status' + 'show topq' equivalents."""
    http = (cfg.get("http_listen") or "127.0.0.1:8000").replace("0.0.0.0", "127.0.0.1")
    return f"""set -u
echo "=====STATUS"
echo "kumomta:   $(systemctl is-active kumomta 2>/dev/null)   since $(systemctl show kumomta -p ActiveEnterTimestamp --value 2>/dev/null)"
echo "tsa:       $(systemctl is-active kumo-tsa-daemon 2>/dev/null)"
echo "version:   $({KUMOD} --version 2>/dev/null | head -1)"
echo "host:      $(hostname -f 2>/dev/null || hostname)"
echo "load:      $(cut -d' ' -f1-3 /proc/loadavg)"
echo "memory:    $(free -h 2>/dev/null | awk '/Mem:/{{print $3" used of "$2}}')"
echo "spool:     $(du -sh /var/spool/kumomta 2>/dev/null | cut -f1)   disk free: $(df -h /var/spool/kumomta 2>/dev/null | awk 'NR==2{{print $4}}')"
echo "=====TOPQ"
{KCLI} --endpoint http://{http} queue-summary 2>&1 | head -200
echo "=====SUSPENDED"
curl -s -m 10 http://{http}/api/admin/suspend/v1 2>/dev/null || echo "[]"
echo
echo "=====BOUNCES"
curl -s -m 10 http://{http}/api/admin/bounce/v1 2>/dev/null || echo "[]"
"""


def queue_action(cfg, action, kind="domain", target=""):
    """pause / resume / delete / delete_all / restart  (PowerMTA console buttons)."""
    import json
    http = (cfg.get("http_listen") or "127.0.0.1:8000").replace("0.0.0.0", "127.0.0.1")
    kc = f"{KCLI} --endpoint http://{http}"
    everything = target in ("", "*", "*/*", "all")
    sel = "--everything" if everything else f"--{kind} {q(target)}"
    if action == "pause":
        return f'{kc} suspend {sel} --reason "paused from KumoPortal" --duration 24h && echo "PAUSED (24h or until Resume)"'
    if action == "delete":
        return (f'{kc} bounce {sel} --reason "deleted from KumoPortal" --duration 20s && '
                'echo "Queued messages are being removed (logged as AdminBounce)."')
    if action == "delete_all":
        return (f'{kc} bounce --everything --reason "all queues deleted from KumoPortal" --duration 20s && '
                'echo "ALL queued messages are being removed."')
    if action == "cancel_bounce":
        body = json.dumps({"id": target})
        return (f"curl -s -m 10 -X DELETE -H 'Content-Type: application/json' -d {q(body)} http://{http}/api/admin/bounce/v1 "
                f"&& echo 'Bounce rule {target} cancelled - new mail is accepted again.'")
    if action == "restart":
        return "systemctl restart kumomta && sleep 2 && systemctl is-active kumomta"
    if action == "resume":
        match = json.dumps({"everything": everything, "kind": kind, "target": target})
        return f"""set -u
KP_MATCH={q(match)} KP_URL=http://{http}/api/admin/suspend/v1 python3 - <<'PYEOF'
import json, os, urllib.request
m = json.loads(os.environ["KP_MATCH"]); url = os.environ["KP_URL"]
items = json.load(urllib.request.urlopen(url, timeout=10))
n = 0
for it in items:
    if not m["everything"] and str(it.get(m["kind"]) or "") != m["target"]:
        continue
    req = urllib.request.Request(url, data=json.dumps({{"id": it["id"]}}).encode(), method="DELETE",
                                 headers={{"Content-Type": "application/json"}})
    urllib.request.urlopen(req, timeout=10)
    n += 1
    print("resumed:", it.get("domain") or it.get("tenant") or it.get("campaign") or "everything", "(" + str(it.get("reason", "")) + ")")
print(f"RESUMED {{n}} suspension(s)" if n else "Nothing was paused for that target.")
PYEOF
"""
    raise ValueError("unknown action")


def log_retention(days):
    """Install a daily cron job that deletes KumoMTA delivery logs older than `days` days
    (and policy backups older than 30 days). days=0 removes the job."""
    days = int(days)
    cron = "/etc/cron.d/kumoportal-log-cleanup"
    if days <= 0:
        return PREAMBLE + f'rm -f {cron} && echo "==> Log cleanup disabled (removed {cron})"\n'
    line = (f"17 3 * * * root find /var/log/kumomta -type f -mtime +{days - 1} -delete >/dev/null 2>&1; "
            f"find /opt/kumomta/etc/policy-backups -mindepth 1 -maxdepth 1 -mtime +30 -exec rm -rf {{}} + >/dev/null 2>&1")
    return PREAMBLE + f"""
echo "==> Before: $(du -sh /var/log/kumomta 2>/dev/null | cut -f1) in /var/log/kumomta"
cat > {cron} <<'CRONEOF'
# Managed by KumoPortal: keep {days} day(s) of KumoMTA delivery logs. Runs daily at 03:17.
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
{line}
CRONEOF
chmod 644 {cron}
echo "==> Installed {cron}:"
grep -v '^#' {cron}
echo "==> Cleaning now"
find /var/log/kumomta -type f -mtime +{days - 1} -print -delete | sed 's/^/    deleted /' | tail -20
echo "==> After: $(du -sh /var/log/kumomta 2>/dev/null | cut -f1) in /var/log/kumomta"
echo "==> Logs older than {days} day(s) will now be deleted automatically every night."
"""


def _wait_up_fn(listens):
    ports = " ".join(sorted({a.rpartition(":")[2] for a in (listens or [])}))
    return f"""wait_up() {{
  for i in $(seq 1 ${{1:-40}}); do
    sleep 1
    systemctl is-active --quiet kumomta || continue
    ok=1
    for p in {ports}; do ss -ltnpH "( sport = :$p )" 2>/dev/null | grep -q kumod || ok=0; done
    [ "$ok" = 1 ] && [ "$i" -ge 3 ] && return 0
  done
  return 1
}}"""


def force_restart(listens=None):
    """KUMO force restart: for when 'systemctl restart' hangs or the unit is stuck/failed.
    Kills kumod hard (spooled mail is safe on disk), clears systemd's stuck jobs and failure
    counter, frees a stuck deploy lock, checks the policy (falls back to the newest backup that
    validates), starts kumomta and waits until it listens."""
    return PREAMBLE + f"""
POLICY={POLICY_DIR}
if [ ! -x {KUMOD} ]; then echo "ERROR: KumoMTA is not installed on this host."; exit 3; fi
echo "==> Before: kumomta is '$(systemctl is-active kumomta 2>/dev/null)', kumod pids: $(pgrep -d' ' -x kumod || echo none)"

echo "==> Stopping any stuck portal deploy"
fuser -k -9 /run/kumoportal-deploy.lock >/dev/null 2>&1 && echo "    killed a hung deploy" || echo "    none"
rm -rf /opt/kumomta/etc/policy-staging/* 2>/dev/null

echo "==> Cancelling queued systemd jobs for kumomta"
for j in $(systemctl list-jobs --no-legend 2>/dev/null | awk '/kumomta/ {{print $1}}'); do systemctl cancel "$j" && echo "    cancelled job $j"; done

echo "==> Killing kumod (queued mail stays safe in the spool)"
systemctl kill -s SIGKILL kumomta 2>/dev/null
pkill -9 -x kumod 2>/dev/null
for i in $(seq 1 15); do pgrep -x kumod >/dev/null || break; sleep 1; done
if pgrep -x kumod >/dev/null; then echo "ERROR: kumod could not be killed (pids: $(pgrep -d' ' -x kumod)). Reboot the server."; exit 9; fi
echo "    kumod stopped"
systemctl reset-failed kumomta 2>/dev/null

echo "==> Checking ports are free"
ss -ltnp 2>/dev/null | grep -E ':(25|587|465|8000) ' | grep -v kumod | sed 's/^/    IN USE: /' || echo "    ports free"

echo "==> Validating the live policy"
VOUT=$(timeout 60 {KUMOD} --policy $POLICY/init.lua --user kumod --validate 2>&1); VRC=$?
if [ "$VRC" -ne 0 ]; then
  echo "$VOUT" | grep -v 'fewer than 4 cores' | tail -15 | sed 's/^/    /'
  echo "WARNING: live policy is INVALID - looking for the newest backup that validates"
  BROKEN=/opt/kumomta/etc/policy-broken-$(date +%Y%m%d-%H%M%S)
  cp -a $POLICY "$BROKEN" && echo "    saved broken policy to $BROKEN"
  FOUND=""
  for B in $(ls -1dt /opt/kumomta/etc/policy-backups/* 2>/dev/null | head -10); do
    rm -f $POLICY/*.lua $POLICY/*.toml; cp -a "$B"/. $POLICY/
    if timeout 60 {KUMOD} --policy $POLICY/init.lua --user kumod --validate >/dev/null 2>&1; then FOUND=$B; break; fi
  done
  if [ -z "$FOUND" ]; then
    rm -f $POLICY/*.lua $POLICY/*.toml; cp -a "$BROKEN"/. $POLICY/
    echo "ERROR: no valid backup found. Fix the config in the portal and Deploy."; exit 4
  fi
  echo "==> Restored policy from backup $FOUND"
else
  echo "    policy OK"
fi

{_wait_up_fn(listens)}
echo "==> Starting kumomta"
SINCE=$(date '+%Y-%m-%d %H:%M:%S')
systemctl start --no-block kumomta
if wait_up 40; then
  echo "==> After: kumomta is '$(systemctl is-active kumomta)'. Listening:"
  ss -ltnp 2>/dev/null | grep kumod | awk '{{print "    " $4}}'
  echo "FORCE_RESTART_OK"
else
  echo "ERROR: kumomta did not come up. KumoMTA said:"
  journalctl -u kumomta --since "$SINCE" --no-pager -o cat 2>/dev/null | grep -v 'fewer than 4 cores' | tail -25 | sed 's/^/    /'
  exit 5
fi
"""


def config_check(expected: dict, listens=None, source_ips=None, extra_files=None):
    """Read-only: is the policy present on the server and does it match what the portal would deploy?
    expected: {path: sha256 of the portal's version}. extra_files: [(label, path)] that must exist
    (DKIM keys, TLS certificate)."""
    clean = lambda v: str(v).replace("\n", " ").replace("|", " ")  # heredoc is quoted: plain text, no shell
    extra = "\n".join(f"{clean(lbl)}|{clean(p)}" for lbl, p in (extra_files or []))
    exp_lines = "\n".join(f"{clean(p).replace(' ', '')} {h}" for p, h in expected.items())
    ip_checks = "\n".join(
        f"ip -o addr show | awk '{{print $4}}' | cut -d/ -f1 | grep -qxF {q(ip)} && echo \"    OK       {ip}\" || "
        f"{{ echo \"    MISSING  {ip} is not on any interface\"; BAD=$((BAD+1)); }}" for ip in (source_ips or []))
    port_checks = "\n".join(
        f"ss -ltnpH \"( sport = :{a.rpartition(':')[2]} )\" 2>/dev/null | grep -q kumod && echo \"    OK       {a}\" || "
        f"{{ echo \"    DOWN     {a} - kumod is not listening\"; BAD=$((BAD+1)); }}" for a in (listens or []))
    return PREAMBLE + f"""
POLICY={POLICY_DIR}
BAD=0; DIFF=0
echo "==> KumoMTA"
[ -x {KUMOD} ] && echo "    installed: $({KUMOD} --version 2>/dev/null | head -1)" || {{ echo "    NOT INSTALLED"; exit 3; }}
echo "    service:   $(systemctl is-active kumomta 2>/dev/null)  (enabled: $(systemctl is-enabled kumomta 2>/dev/null))"

echo "==> Policy files in $POLICY"
while read -r P H; do
  [ -z "$P" ] && continue
  if [ ! -f "$P" ]; then echo "    MISSING  $P"; BAD=$((BAD+1)); continue; fi
  S=$(stat -c '%s bytes, %y' "$P" | cut -d. -f1)
  if [ "$(sha256sum "$P" | cut -d' ' -f1)" = "$H" ]; then echo "    OK       $P  ($S)"
  else echo "    CHANGED  $P  ($S) - differs from the portal's saved config (Deploy to update)"; DIFF=$((DIFF+1)); fi
done <<'EXPEOF'
{exp_lines}
EXPEOF

echo "==> Keys and certificates"
while IFS='|' read -r L P; do
  [ -z "$P" ] && continue
  if [ -s "$P" ]; then echo "    OK       $L: $P"; else echo "    MISSING  $L: $P"; BAD=$((BAD+1)); fi
done <<'XEOF'
{extra}
XEOF
[ -z {q(extra)} ] && echo "    (none configured)"

echo "==> Sending IPs on this server"
{ip_checks or 'echo "    (no enabled IPs)"'}

echo "==> Listeners"
{port_checks or 'echo "    (none)"'}

echo "==> Validating live policy"
VOUT=$(timeout 60 {KUMOD} --policy $POLICY/init.lua --user kumod --validate 2>&1); VRC=$?
if [ "$VRC" -eq 0 ]; then echo "    VALID"; else echo "$VOUT" | grep -v 'fewer than 4 cores' | tail -15 | sed 's/^/    /'; echo "    INVALID"; BAD=$((BAD+1)); fi

echo "==> Last backups"
ls -1t /opt/kumomta/etc/policy-backups 2>/dev/null | head -3 | sed 's/^/    /' || echo "    none"
echo
if [ "$BAD" -gt 0 ]; then echo "RESULT: $BAD problem(s) found"; exit 2
elif [ "$DIFF" -gt 0 ]; then echo "RESULT: config present and valid, but $DIFF file(s) differ from the portal - click Deploy to apply your latest changes"
else echo "RESULT: CONFIG_OK - everything present, valid and matches the portal"; fi
"""


def port_check(tests, ports, sender):
    """For every SMTP user (IP) x listener port, from the server itself:
    connect -> EHLO -> STARTTLS -> AUTH PLAIN -> MAIL FROM / RCPT TO an outside address -> RSET.
    No message is sent (DATA is never issued). Also checks that WITHOUT login relaying is refused
    (open-relay guard) and whether ufw allows each port.
    tests: [{"user","ip","port","pw"}] (pw None = not stored). Prints one 'PM {json}' line per cell."""
    import json
    args = base64.b64encode(json.dumps({"tests": tests, "ports": ports, "from": sender}).encode()).decode()
    return f"""set -u
command -v python3 >/dev/null || {{ echo "python3 is needed on the server for this test"; exit 2; }}
KP_ARGS={q(args)} python3 - <<'PY'
import base64, json, os, smtplib, ssl, subprocess
a = json.loads(base64.b64decode(os.environ["KP_ARGS"]))
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE
RCPT = "kumoportal-port-check@gmail.com"

def out(kind, **kw):
    print(kind, json.dumps(kw), flush=True)

# firewall
try:
    st = subprocess.run(["ufw", "status"], capture_output=True, text=True, timeout=10).stdout
except Exception:
    st = ""
for p in a["ports"]:
    if not st or "inactive" in st:
        state = "inactive"
    else:
        allowed = any(l.split()[0] in (f"{{p}}", f"{{p}}/tcp") and "ALLOW" in l for l in st.splitlines() if l.strip())
        state = "allow" if allowed else "blocked"
    out("UFW", port=p, state=state)
    print(f"==> firewall port {{p}}: {{state}}")

def session(ip, port, user=None, pw=None):
    s = smtplib.SMTP(ip, port, timeout=12)
    try:
        s.ehlo("kumoportal-portcheck")
        if user is None:
            s.mail(a["from"]); c, m = s.rcpt(RCPT); s.rset()
            return ("open-relay", f"{{c}} {{m.decode(errors='replace')}}") if c < 300 else ("ok", f"refused without login ({{c}})")
        if not s.has_extn("starttls"):
            return "starttls", "STARTTLS not offered"
        s.starttls(context=ctx); s.ehlo("kumoportal-portcheck")
        if "plain" not in s.esmtp_features.get("auth", "").lower():
            return "auth", "AUTH PLAIN not offered after STARTTLS"
        try:
            s.login(user, pw)
        except smtplib.SMTPAuthenticationError as e:
            return "auth", f"login rejected {{e.smtp_code}} {{e.smtp_error.decode(errors='replace')}}"
        c, m = s.mail(a["from"])
        if c >= 300:
            return "mail", f"MAIL FROM {{c}} {{m.decode(errors='replace')}}"
        c, m = s.rcpt(RCPT)
        s.rset()
        if c >= 300:
            return "relay", f"RCPT {{c}} {{m.decode(errors='replace')}}"
        return "ok", "STARTTLS + login + relay OK"
    finally:
        try: s.quit()
        except Exception: pass

done = set()
for t in a["tests"]:
    key = (t["ip"], t["port"])
    if key not in done:
        done.add(key)
        try:
            stage, msg = session(t["ip"], t["port"])
        except Exception as e:
            stage, msg = "connect", str(e)
        out("NOAUTH", ip=t["ip"], port=t["port"], stage=stage, msg=msg)
    if not t.get("pw"):
        out("PM", user=t["user"], ip=t["ip"], port=t["port"], ok=False, stage="password",
            msg="password not stored in the portal - Reset this user to test it")
        print(f"    {{t['user']:<22}} {{t['ip']}}:{{t['port']:<5}} SKIP  no stored password")
        continue
    try:
        stage, msg = session(t["ip"], t["port"], t["user"], t["pw"])
    except Exception as e:
        stage, msg = "connect", str(e) or e.__class__.__name__
    out("PM", user=t["user"], ip=t["ip"], port=t["port"], ok=stage == "ok", stage=stage, msg=msg)
    print(f"    {{t['user']:<22}} {{t['ip']}}:{{t['port']:<5}} {{'OK  ' if stage == 'ok' else 'FAIL'}}  {{msg}}")
print("PORT_CHECK_DONE")
PY
"""
