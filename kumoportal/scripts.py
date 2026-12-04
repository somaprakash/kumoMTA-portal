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


def deploy(files: dict, validate=True, restart=True):
    """Back up current policy, write files, validate (auto-rollback on failure), restart."""
    writes = []
    for path, content in files.items():
        b64 = base64.b64encode(content.encode()).decode()
        writes.append(f"echo {q(b64)} | base64 -d > \"$STAGE/$(basename {q(path)})\"")
        mode = "0640" if path.endswith("init.lua") else "0644"  # init.lua holds SMTP password hashes
        writes.append(f"install -m {mode} $OWN \"$STAGE/$(basename {q(path)})\" {q(path)} || {{ restore; exit 6; }}")
    write_block = "\n".join(writes)
    return PREAMBLE + f"""
POLICY={POLICY_DIR}
if [ ! -x {KUMOD} ]; then echo "ERROR: KumoMTA is not installed on this host. Run Install first."; exit 3; fi
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=/opt/kumomta/etc/policy-backups/$STAMP
STAGE=$(mktemp -d)
OWN=""; id kumod >/dev/null 2>&1 && OWN="-o kumod -g kumod"
trap 'rm -rf "$STAGE"' EXIT
mkdir -p "$BACKUP" "$POLICY"
cp -a "$POLICY"/. "$BACKUP"/ 2>/dev/null
echo "==> Backed up current policy to $BACKUP"
restore() {{
  echo "==> Restoring previous policy from $BACKUP"
  rm -f "$POLICY"/*.lua "$POLICY"/*.toml
  cp -a "$BACKUP"/. "$POLICY"/
}}
{write_block}
echo "==> Wrote {len(files)} policy files to $POLICY"
if {"true" if validate else "false"}; then
  echo "==> Validating policy"
  if ! {KUMOD} --policy "$POLICY/init.lua" --user kumod --validate; then
    echo "ERROR: validation failed - nothing was applied."
    restore
    exit 4
  fi
  echo "==> Validation OK"
fi
if {"true" if restart else "false"}; then
  echo "==> Restarting kumomta"
  systemctl restart kumomta
  sleep 2
  if ! systemctl is-active --quiet kumomta; then
    echo "ERROR: kumomta failed to start with the new policy:"
    journalctl -u kumomta -n 40 --no-pager
    restore
    systemctl restart kumomta
    exit 5
  fi
  echo "==> kumomta is running"
else
  echo "==> Files applied without restart (KumoMTA reloads changed policy files automatically)."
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


def test_send(http_listen, sender, recipient, tenant="", tenant_header="X-Tenant", subject="KumoPortal test"):
    import json
    headers = f"From: {sender}\r\nTo: {recipient}\r\nSubject: {subject}\r\n"
    if tenant:
        headers += f"{tenant_header}: {tenant}\r\n"
    payload = json.dumps({
        "envelope_sender": sender,
        "content": headers + "\r\nThis is a test message sent from KumoPortal.\r\n",
        "recipients": [{"email": recipient}],
    })
    host = http_listen.replace("0.0.0.0", "127.0.0.1")
    return f"""set -u
curl -sS -m 20 -H 'Content-Type: application/json' -X POST http://{host}/api/inject/v1 -d {q(payload)}
echo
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


def letsencrypt(hostname, email):
    tls = "/opt/kumomta/etc/tls"
    crt, key = f"{tls}/{hostname}.crt", f"{tls}/{hostname}.key"
    return PREAMBLE + f"""
set -e
if ! command -v certbot >/dev/null; then
  echo "==> Installing certbot"
  if command -v apt-get >/dev/null; then apt-get update -y && apt-get install -y certbot
  else dnf install -y epel-release && dnf install -y certbot; fi
fi
echo "==> Requesting certificate for {hostname} (needs DNS A record -> this server and port 80 open)"
certbot certonly --standalone --non-interactive --agree-tos -m {q(email)} -d {q(hostname)} --keep-until-expiring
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
