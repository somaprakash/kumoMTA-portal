#!/usr/bin/env bash
# KumoPortal security check - READ ONLY, changes nothing.
# Run:  sudo bash /opt/kumoportal/kumoportal/remote/security-check.sh
# Also available in the portal: Console -> "Security check".
# Prints PASS / WARN / FAIL lines with the command to fix each problem.

export PATH="$PATH:/usr/sbin:/sbin"
P=0; W=0; F=0
pass() { echo "  PASS  $*"; P=$((P+1)); }
warn() { echo "  WARN  $*"; W=$((W+1)); }
fail() { echo "  FAIL  $*"; F=$((F+1)); }
fix()  { echo "        fix: $*"; }
sec()  { echo; echo "== $*"; }

. /etc/os-release 2>/dev/null
echo "KumoPortal security check - $(hostname) - ${PRETTY_NAME:-unknown OS} - kernel $(uname -r) - $(date '+%F %T')"

# ---------------------------------------------------------------- OS updates
sec "Operating system updates"
if command -v apt-get >/dev/null; then
  SECUP=$(apt-get -s -o Debug::NoLocking=1 upgrade 2>/dev/null | grep -c '^Inst .*-security')
  ALLUP=$(apt-get -s -o Debug::NoLocking=1 upgrade 2>/dev/null | grep -c '^Inst ')
  if [ "$SECUP" -gt 0 ]; then fail "$SECUP security update(s) not installed ($ALLUP updates in total)"; fix "apt update && apt upgrade -y"
  elif [ "$ALLUP" -gt 0 ]; then warn "$ALLUP normal update(s) pending (no security ones)"; fix "apt update && apt upgrade -y"
  else pass "no pending updates (run 'apt update' first for a fresh list)"; fi
  if systemctl is-enabled --quiet unattended-upgrades 2>/dev/null && grep -qs '"1"' /etc/apt/apt.conf.d/20auto-upgrades; then
    pass "unattended-upgrades is on (security fixes install daily)"
  else warn "automatic security updates are off"; fix "apt install -y unattended-upgrades && dpkg-reconfigure -plow unattended-upgrades"; fi
elif command -v dnf >/dev/null; then
  N=$(dnf -q updateinfo list --security 2>/dev/null | grep -c .)
  [ "$N" -gt 0 ] && { fail "$N security update(s) pending"; fix "dnf upgrade --security -y"; } || pass "no pending security updates"
fi
[ -f /var/run/reboot-required ] && { warn "a reboot is required to load updated kernel/libraries"; fix "reboot (in a quiet hour)"; }

# ---------------------------------------------------------------- OpenSSH
sec "OpenSSH server (remote login)"
if command -v dpkg-query >/dev/null && dpkg-query -W openssh-server >/dev/null 2>&1; then
  V=$(dpkg-query -W -f '${Version}' openssh-server)
  # Minimum patched package per Ubuntu release for:
  #   CVE-2024-6387 "regreSSHion" (unauthenticated remote root, Jul 2024)
  #   CVE-2025-26465 (MitM with VerifyHostKeyDNS) / CVE-2025-26466 (pre-auth DoS), Feb 2025
  case "${VERSION_ID:-}" in
    24.04) MIN="1:9.6p1-3ubuntu13.8" ;;
    22.04) MIN="1:8.9p1-3ubuntu0.11" ;;
    20.04) MIN="1:8.2p1-4ubuntu0.12" ;;
    *) MIN="" ;;
  esac
  if [ -n "$MIN" ] && dpkg --compare-versions "$V" lt "$MIN"; then
    fail "openssh-server $V is older than $MIN - vulnerable to known CVEs (CVE-2024-6387 regreSSHion and/or CVE-2025-26465/26466)"
    fix "apt update && apt install --only-upgrade -y openssh-server openssh-client"
  elif [ -n "$MIN" ]; then pass "openssh-server $V (>= $MIN, known 2024/2025 CVEs patched)"
  else warn "openssh-server $V - no reference version for this OS, make sure it is fully updated"; fi
  apt-get -s upgrade 2>/dev/null | grep -q '^Inst openssh' && { fail "a newer openssh package is available"; fix "apt install --only-upgrade -y openssh-server openssh-client"; }
elif command -v rpm >/dev/null && rpm -q openssh-server >/dev/null 2>&1; then
  warn "openssh $(rpm -q openssh-server 2>/dev/null) - check: dnf updateinfo list --security | grep openssh"
else
  echo "  INFO  openssh-server is not installed (no SSH server on this machine)"
fi
if command -v sshd >/dev/null; then
  T=$(sshd -T 2>/dev/null)
  val() { echo "$T" | awk -v k="$1" '$1==k {print $2; exit}'; }
  [ "$(val passwordauthentication)" = "no" ] && pass "password login disabled (keys only)" \
    || { warn "SSH password login is ON - bots try passwords all day"; fix "add your SSH key first, then in /etc/ssh/sshd_config: PasswordAuthentication no ; systemctl reload ssh"; }
  case "$(val permitrootlogin)" in
    no|prohibit-password|without-password) pass "root login: $(val permitrootlogin)" ;;
    *) warn "root can log in with a password"; fix "PermitRootLogin prohibit-password in /etc/ssh/sshd_config ; systemctl reload ssh" ;;
  esac
  [ "$(val kbdinteractiveauthentication)" = "yes" ] && [ "$(val passwordauthentication)" = "no" ] && warn "KbdInteractiveAuthentication yes can still allow passwords" && fix "KbdInteractiveAuthentication no"
  MT=$(val maxauthtries); [ -n "$MT" ] && [ "$MT" -gt 4 ] && { warn "MaxAuthTries $MT (lower is better)"; fix "MaxAuthTries 3"; }
  [ "$(val x11forwarding)" = "yes" ] && { warn "X11Forwarding is on (not needed on a mail server)"; fix "X11Forwarding no"; }
  [ "$(val logingracetime)" = "0" ] && warn "LoginGraceTime 0 (only a temporary regreSSHion workaround - update openssh instead)"
fi

# ---------------------------------------------------------------- brute force
sec "Brute-force protection"
if systemctl is-active --quiet fail2ban 2>/dev/null; then
  pass "fail2ban is running ($(fail2ban-client status 2>/dev/null | awk -F: '/Jail list/ {print $2}' | xargs))"
else warn "fail2ban is not running (blocks IPs that keep failing SSH logins)"; fix "apt install -y fail2ban && systemctl enable --now fail2ban"; fi

# ---------------------------------------------------------------- firewall and open ports
sec "Firewall and open ports"
if command -v ufw >/dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
  pass "ufw firewall is active"
  ufw status 2>/dev/null | grep -qE '^8090(/tcp)? +ALLOW +Anywhere' && { warn "portal port 8090 is open to the whole internet"; fix "ufw delete allow 8090/tcp && ufw allow from <YOUR-OFFICE-IP> to any port 8090 proto tcp"; }
elif command -v firewall-cmd >/dev/null && firewall-cmd --state >/dev/null 2>&1; then pass "firewalld is active"
else fail "no firewall is active"; fix "ufw allow OpenSSH && ufw allow 25/tcp && ufw allow 587/tcp && ufw allow from <YOUR-IP> to any port 8090 && ufw enable"; fi
PUB=$(ss -ltnH 2>/dev/null | awk '{print $4}' | grep -vE '^(127\.|\[::1\]|::1)' | sort -u)
echo "  INFO  listening on public addresses: $(echo $PUB | tr '\n' ' ')"
echo "$PUB" | grep -qE ':(8000)$' && { fail "KumoMTA HTTP API (8000) listens publicly - anyone could inject mail"; fix "Listeners & settings -> HTTP API listen = 127.0.0.1:8000, then Deploy"; }
echo "$PUB" | grep -qE ':(8008)$' && { warn "TSA daemon port 8008 listens publicly"; fix "ufw deny 8008/tcp"; }
echo "$PUB" | grep -qE ':(3306)$' && { warn "MySQL (3306) listens publicly"; fix "bind-address = 127.0.0.1 in MySQL config, or ufw deny 3306"; }

# ---------------------------------------------------------------- KumoMTA
sec "KumoMTA"
if [ -x /opt/kumomta/sbin/kumod ]; then
  pass "$(/opt/kumomta/sbin/kumod --version 2>/dev/null | head -1) - service $(systemctl is-active kumomta 2>/dev/null)"
  P0=/opt/kumomta/etc/policy/init.lua
  [ -f "$P0" ] && { M=$(stat -c %a "$P0"); [ "$M" -le 640 ] && pass "init.lua mode $M (SMTP password hashes not world-readable)" || { fail "init.lua mode $M is too open"; fix "chmod 640 $P0"; }; }
  grep -q "relay_hosts = { \"0.0.0.0/0\"" /opt/kumomta/etc/policy/init.lua 2>/dev/null && { fail "relay_hosts allows ALL IPs - this is an OPEN RELAY"; fix "Listeners & settings -> Relay hosts = 127.0.0.1, Deploy"; }
  BAD=$(find /opt/kumomta/etc/dkim -name '*.key' -perm /077 2>/dev/null | head -3)
  [ -n "$BAD" ] && { fail "DKIM private keys readable by others: $BAD"; fix "chmod 600 /opt/kumomta/etc/dkim/*/*.key"; } || pass "DKIM private keys are mode 600"
else warn "KumoMTA is not installed here"; fi

# ---------------------------------------------------------------- KumoPortal
sec "KumoPortal"
D=/var/lib/kumoportal
if [ -d "$D" ]; then
  M=$(stat -c %a "$D"); [ "$M" = "700" ] && pass "data folder $D mode 700" || { fail "data folder $D mode $M"; fix "chmod 700 $D"; }
  [ -f "$D/secret.key" ] && { M=$(stat -c %a "$D/secret.key"); [ "$M" -le 600 ] && pass "secret.key mode $M" || { fail "secret.key mode $M"; fix "chmod 600 $D/secret.key"; }; }
  U=$(ps -o user= -C python3 2>/dev/null | sort -u | tr '\n' ' ')
  systemctl show kumoportal -p User --value 2>/dev/null | grep -q kumoportal && pass "portal runs as the unprivileged user 'kumoportal'" || warn "portal service user is not 'kumoportal' ($U)"
  [ -f /etc/sudoers.d/kumoportal ] && echo "  INFO  /etc/sudoers.d/kumoportal exists: the portal can run commands as root (needed for local mode). Protect admin logins well."
  grep -q -- '--self-signed' /etc/systemd/system/kumoportal.service 2>/dev/null && echo "  INFO  portal uses a self-signed certificate - fine behind a firewall; use a real one if it is reachable from the internet"
else echo "  INFO  KumoPortal data folder not found (portal not installed here)"; fi

# ---------------------------------------------------------------- summary
echo
echo "RESULT: $P passed, $W warnings, $F failed"
[ "$F" -eq 0 ] && echo "SECURITY_OK" || echo "Fix the FAIL lines first, then the WARN lines."
exit 0
