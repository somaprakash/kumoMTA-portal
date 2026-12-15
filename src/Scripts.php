<?php
declare(strict_types=1);

namespace KumoPortal;

/**
 * Builds the shell scripts the portal runs on KumoMTA hosts (systemctl, kcli, openssl ...).
 * Helpers that need real logic (log reader, SMTP tests) are PHP files from ../remote, shipped
 * inside the script and run with php-cli on the host.
 */
final class Scripts
{
    public const KUMOD = '/opt/kumomta/sbin/kumod';
    public const KCLI = '/opt/kumomta/sbin/kcli';
    /**
     * live_logView / the portal run as www-data (Apache). KumoMTA's logs belong to kumod, so give
     * www-data READ access (also for log files created later). Safe to run again and again.
     */
    public const LOG_ACL = <<<'SH'
if id www-data >/dev/null 2>&1; then
  command -v setfacl >/dev/null 2>&1 || { apt-get install -y -qq acl >/dev/null 2>&1 || dnf install -y -q acl >/dev/null 2>&1; }
  if [ ! -d /var/log/kumomta ] && id kumod >/dev/null 2>&1; then mkdir -p /var/log/kumomta && chown kumod:kumod /var/log/kumomta; fi
  if [ -d /var/log/kumomta ]; then
    setfacl -R -m u:www-data:rX /var/log/kumomta 2>/dev/null
    setfacl -d -m u:www-data:rX /var/log/kumomta 2>/dev/null
    for d in /opt/kumomta /opt/kumomta/etc /opt/kumomta/etc/policy; do [ -d "$d" ] && setfacl -m u:www-data:rX "$d" 2>/dev/null; done
    [ -f /opt/kumomta/etc/policy/sources.toml ] && setfacl -m u:www-data:r /opt/kumomta/etc/policy/sources.toml 2>/dev/null
    echo "==> Log read access for the web server (live_logView): OK"
  fi
fi
SH;

    public const PREAMBLE = <<<'SH'
set -uo pipefail
export DEBIAN_FRONTEND=noninteractive
export PATH="$PATH:/usr/sbin:/sbin:/opt/kumomta/sbin"
if [ "$(id -u)" -ne 0 ]; then echo "ERROR: needs root. Log in as root or enable 'use sudo' (passwordless sudo) for this server."; exit 1; fi

SH;

    /** Ship a PHP helper from ../remote and run it with php-cli on the host. */
    public static function php(string $name, array $args = [], string $argv = '', string $onMissing = ''): string
    {
        $code = (string)file_get_contents(__DIR__ . '/../remote/' . $name);
        $missing = $onMissing ?: "echo 'ERROR: php-cli is needed on the server (apt install -y php-cli)'; exit 2";
        return "command -v php >/dev/null || { $missing; }\n"
            . "KPT=\$(mktemp /tmp/kp-php.XXXXXX)\ncat > \"\$KPT\" <<'KPPHPEOF'\n$code\nKPPHPEOF\n"
            . 'KP_ARGS=' . q(b64json($args)) . " php \"\$KPT\" $argv; KPRC=\$?; rm -f \"\$KPT\"; (exit \$KPRC)\n";
    }

    private static function http(array $cfg): string
    {
        return str_replace('0.0.0.0', '127.0.0.1', (string)($cfg['http_listen'] ?? '127.0.0.1:8000') ?: '127.0.0.1:8000');
    }

    public static function probe(): string
    {
        return <<<'SH'
set -u
echo "host=$(hostname -f 2>/dev/null || hostname)"
echo "user=$(id -un) uid=$(id -u)"
. /etc/os-release 2>/dev/null && echo "os=$PRETTY_NAME" && echo "os_id=$ID" && echo "os_version=$VERSION_ID"
echo "kernel=$(uname -r)"
if [ -x /opt/kumomta/sbin/kumod ]; then echo "kumod=$(/opt/kumomta/sbin/kumod --version 2>/dev/null | head -1)"; else echo "kumod=not-installed"; fi
echo "kumomta=$(systemctl is-active kumomta 2>/dev/null || echo unknown)"
echo "tsa=$(systemctl is-active kumo-tsa-daemon 2>/dev/null || echo unknown)"
echo "php=$(php -r 'echo PHP_VERSION;' 2>/dev/null || echo missing)"
echo "uptime=$(uptime -p 2>/dev/null || uptime)"
SH;
    }

    public static function discoverIps(): string
    {
        return <<<'SH'
set -u
if command -v ip >/dev/null 2>&1; then
  ip -o addr show scope global | awk '{split($4,a,"/"); print "ip", $2, a[1], a[2]}'
else
  for a in $(hostname -I 2>/dev/null); do echo "ip ? $a ?"; done
fi
echo "hostname $(hostname -f 2>/dev/null || hostname)"
SH;
    }

    public static function install(bool $tsa = true, bool $stopPostfix = true): string
    {
        $dk = Generator::DKIM_DIR;
        $k = self::KUMOD;
        $pf = $stopPostfix ? "systemctl disable --now postfix 2>/dev/null && echo '==> Stopped postfix (port 25)'" : '';
        $ts = $tsa ? 'systemctl enable --now kumo-tsa-daemon' : '';
        $acl = self::LOG_ACL;
        return self::PREAMBLE . <<<SH
set -e
PKG=kumomta
. /etc/os-release
echo "==> Detected \$PRETTY_NAME"
case "\$ID" in
  ubuntu|debian)
    MAJOR="\${VERSION_ID%%.*}"
    apt-get update -y
    apt-get install -y curl gnupg ca-certificates openssl zstd php-cli acl
    curl -fsSL "https://openrepo.kumomta.com/kumomta-ubuntu-\$MAJOR/public.gpg" | gpg --yes --dearmor -o /usr/share/keyrings/kumomta.gpg
    chmod 644 /usr/share/keyrings/kumomta.gpg
    curl -fsSL "https://openrepo.kumomta.com/files/kumomta-ubuntu\$MAJOR.list" > /etc/apt/sources.list.d/kumomta.list
    apt-get update -y
    apt-get install -y "\$PKG"
    ;;
  rocky|rhel|almalinux|centos|ol)
    dnf -y install dnf-plugins-core openssl zstd php-cli acl
    dnf config-manager --add-repo "https://openrepo.kumomta.com/files/kumomta-rocky.repo"
    dnf -y install "\$PKG"
    ;;
  amzn)
    dnf -y install dnf-plugins-core openssl zstd php-cli acl
    dnf config-manager --add-repo "https://openrepo.kumomta.com/files/kumomta-amazon2023.repo"
    dnf -y install "\$PKG"
    ;;
  *) echo "Unsupported OS '\$ID'. See https://docs.kumomta.com/userguide/installation/linux/"; exit 2;;
esac
set +e
$pf
mkdir -p $dk && chown -R kumod:kumod $dk
systemctl enable --now kumomta
$ts
sleep 2
echo "==> Installed: \$($k --version 2>/dev/null | head -1)"
systemctl --no-pager status kumomta | head -15
$acl

SH;
    }

    private static function hostPort(string $addr): array
    {
        $i = strrpos($addr, ':');
        return $i === false ? ['', $addr] : [trim(substr($addr, 0, $i), '[]'), substr($addr, $i + 1)];
    }

    private static function preflight(array $listens, array $sourceIps): string
    {
        $c = [];
        foreach ($sourceIps as $ip) {
            $c[] = "ip -o addr show | awk '{print \$4}' | cut -d/ -f1 | grep -qxF " . q($ip) . " || { echo \"ERROR: sending IP $ip is not configured on this server - mail through it can never go out. Add it (IP tunnel tab) or untick it in the IPs tab.\"; FAIL=1; }";
        }
        foreach ($listens as $addr) {
            [$host, $port] = self::hostPort($addr);
            $port = (int)$port;
            if (!in_array($host, ['', '0.0.0.0', '::'], true)) {
                $c[] = "ip -o addr show | awk '{print \$4}' | cut -d/ -f1 | grep -qxF " . q($host) . " || { echo \"ERROR: $addr: IP $host is not configured on this server (see: ip -o addr show).\"; FAIL=1; }";
            }
            $c[] = "OWNER=\$(ss -ltnpH \"( sport = :$port )\" 2>/dev/null | grep -v kumod | grep -oE 'users:\\(\\(\"[^\"]+' | head -1 | cut -d'\"' -f2); [ -n \"\$OWNER\" ] && { echo \"ERROR: $addr: port $port is already used by '\$OWNER'. Stop it or choose another port.\"; FAIL=1; }";
        }
        if (!$c) return '';
        return "echo \"==> Pre-flight: checking sending IPs and listen addresses\"\nFAIL=0\n" . implode("\n", $c)
            . "\nif [ \"\$FAIL\" = 1 ]; then echo \"Nothing was changed - KumoMTA keeps running with the current policy.\"; exit 7; fi\necho \"==> Pre-flight OK\"\n";
    }

    private static function portsOf(array $listens): string
    {
        $p = array_unique(array_map(fn($a) => self::hostPort($a)[1], $listens));
        sort($p);
        return implode(' ', $p);
    }

    /** Safe deploy: lock, pre-flight, validate in staging, restart only if needed, wait until listening, auto-rollback. */
    public static function deploy(array $files, bool $validate, string $restart, array $listens, array $sourceIps, string $validateInit, string $extraPre = ''): string
    {
        $P = Generator::POLICY_DIR;
        $K = self::KUMOD;
        $stage = []; $inst = [];
        foreach ($files as $path => $content) {
            $name = basename($path);
            $stage[] = 'echo ' . q(base64_encode($content)) . " | base64 -d > \"\$STAGE/$name\"";
            $mode = str_ends_with($name, '.lua') ? '0640' : '0644';
            $inst[] = "install -m $mode \$OWN \"\$STAGE/$name\" " . q($path) . ' || { restore; exit 6; }';
        }
        $vinit = q(base64_encode($validateInit));
        $n = count($files);
        $pre = self::preflight($listens, $sourceIps);
        $ports = self::portsOf($listens);
        $v = $validate ? 'true' : 'false';
        $initblock = self::php('initblock.php', [], '"$POLICY/init.lua" "$STAGE/init.lua"', 'echo yes; exit 0');
        $stageS = implode("\n", $stage);
        $instS = implode("\n", $inst);
        $mode = q($restart);
        $acl = self::LOG_ACL;
        return self::PREAMBLE . <<<SH
POLICY=$P
if [ ! -x $K ]; then echo "ERROR: KumoMTA is not installed on this host. Run Install first."; exit 3; fi
exec 9>/run/kumoportal-deploy.lock
if ! flock -n 9; then echo "ERROR: another deploy is running on this server - wait for it to finish."; exit 8; fi
$pre
$extraPre
STAMP=\$(date +%Y%m%d-%H%M%S)
OWN=""; id kumod >/dev/null 2>&1 && OWN="-o kumod -g kumod"
STAGE=/opt/kumomta/etc/policy-staging/\$STAMP
mkdir -p "\$STAGE" && chmod 750 "\$STAGE"
trap 'rm -rf "\$STAGE"' EXIT
$stageS
echo $vinit | base64 -d | sed "s#__KP_STAGE__#\$STAGE#g" > "\$STAGE/validate-init.lua"
[ -n "\$OWN" ] && chown -R kumod:kumod /opt/kumomta/etc/policy-staging
echo "==> Prepared $n policy files in a staging folder"

if $v; then
  echo "==> Validating the NEW policy before touching the live one"
  VOUT=\$($K --policy "\$STAGE/validate-init.lua" --user kumod --validate 2>&1); VRC=\$?
  echo "\$VOUT" | grep -v 'fewer than 4 cores'
  if [ "\$VRC" -ne 0 ]; then
    echo "ERROR: the new policy is invalid (see above). Nothing was changed - KumoMTA keeps running as before."
    exit 4
  fi
  echo "==> Validation OK"
fi

MODE=$mode
NEED=no
if [ "\$MODE" = "always" ]; then NEED=yes
elif [ "\$MODE" = "auto" ]; then
  NEED=\$( $initblock )
  systemctl is-active --quiet kumomta || NEED=yes
fi

BACKUP=/opt/kumomta/etc/policy-backups/\$STAMP
mkdir -p "\$BACKUP" "\$POLICY"
cp -a "\$POLICY"/. "\$BACKUP"/ 2>/dev/null
echo "==> Backed up current policy to \$BACKUP"
restore() {
  echo "==> Restoring previous policy from \$BACKUP"
  rm -f "\$POLICY"/*.lua "\$POLICY"/*.toml
  cp -a "\$BACKUP"/. "\$POLICY"/
}
$instS
echo "==> Installed new policy files"

wait_up() {
  for i in \$(seq 1 30); do
    sleep 1
    systemctl is-active --quiet kumomta || continue
    ok=1
    for p in $ports; do ss -ltnpH "( sport = :\$p )" 2>/dev/null | grep -q kumod || ok=0; done
    [ "\$ok" = 1 ] && [ "\$i" -ge 3 ] && return 0
  done
  return 1
}

if [ "\$NEED" = yes ]; then
  echo "==> Restarting kumomta (listeners or service settings changed)"
  SINCE=\$(date '+%Y-%m-%d %H:%M:%S')
  systemctl reset-failed kumomta 2>/dev/null
  systemctl restart kumomta
  if ! wait_up; then
    echo "ERROR: kumomta did not come up with the new policy. KumoMTA said:"
    journalctl -u kumomta --since "\$SINCE" --no-pager -o cat 2>/dev/null | grep -v 'fewer than 4 cores' | grep -iE 'error|fail|bind|address|denied|panic' | head -20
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
    wait_up || { echo "ERROR: kumomta does not start - check: journalctl -u kumomta -n 80"; exit 5; }
  fi
fi
ls -1t /opt/kumomta/etc/policy-backups | tail -n +21 | while read -r d; do rm -rf "/opt/kumomta/etc/policy-backups/\$d"; done
$acl
echo "DEPLOY_OK"

SH;
    }

    public static function dkimGenerate(string $domain, string $sel, string $algo, int $bits, bool $overwrite): string
    {
        $d = Generator::DKIM_DIR . "/$domain";
        $key = "$d/$sel.key"; $pub = "$d/$sel.pub";
        if ($algo === 'ed25519') {
            $gen = 'openssl genpkey -algorithm ed25519 -out ' . q($key);
            $ext = 'openssl pkey -in ' . q($key) . ' -pubout -outform DER | tail -c 32 | base64 -w0';
            $kt = 'ed25519';
        } else {
            $gen = 'openssl genrsa -f4 -out ' . q($key) . ' ' . $bits;
            $ext = 'openssl rsa -in ' . q($key) . " -pubout -outform PEM 2>/dev/null | grep -v -- '-----' | tr -d '\\n'";
            $kt = 'rsa';
        }
        $ow = $overwrite ? 1 : 0;
        $qd = q($d); $qk = q($key); $qp = q($pub); $qdk = q(Generator::DKIM_DIR);
        return self::PREAMBLE . <<<SH
set -e
mkdir -p $qd
if [ -f $qk ] && [ "$ow" != "1" ]; then
  echo "==> Key $key already exists - reusing it (tick 'overwrite' to rotate)."
else
  $gen
  echo "==> Generated $kt key $key"
fi
openssl pkey -in $qk -pubout -out $qp 2>/dev/null || true
chown -R kumod:kumod $qdk 2>/dev/null || true
chmod 600 $qk
echo "DKIM_KTYPE=$kt"
echo "DKIM_PUB=\$($ext)"

SH;
    }

    public static function dkimImport(string $domain, string $sel, string $pem, bool $overwrite): string
    {
        $d = Generator::DKIM_DIR . "/$domain";
        $key = "$d/$sel.key";
        $b64 = q(base64_encode(trim($pem) . "\n"));
        $ow = $overwrite ? 1 : 0;
        $qd = q($d); $qk = q($key); $qs = q($sel); $qdk = q(Generator::DKIM_DIR);
        return self::PREAMBLE . <<<SH
umask 077
mkdir -p $qd
TMP=\$(mktemp $qd/.import.XXXXXX)
trap 'rm -f "\$TMP"' EXIT
echo $b64 | base64 -d > "\$TMP"
if ! openssl pkey -in "\$TMP" -noout 2>/dev/null; then
  echo "ERROR: this is not a valid PEM private key (it must start with -----BEGIN ... PRIVATE KEY-----)."
  echo "       Encrypted keys (with a passphrase) are not supported - decrypt it first: openssl pkey -in old.key -out new.key"
  exit 4
fi
if openssl pkey -in "\$TMP" -text -noout 2>/dev/null | head -1 | grep -qi ed25519; then KT=ed25519
  PUB=\$(openssl pkey -in "\$TMP" -pubout -outform DER | tail -c 32 | base64 -w0)
else KT=rsa
  BITS=\$(openssl pkey -in "\$TMP" -text -noout 2>/dev/null | head -1 | grep -oE '[0-9]+' | head -1)
  [ -n "\$BITS" ] && [ "\$BITS" -lt 1024 ] && { echo "ERROR: RSA key is only \$BITS bits - use at least 1024 (2048 recommended)."; exit 4; }
  PUB=\$(openssl pkey -in "\$TMP" -pubout -outform PEM 2>/dev/null | grep -v -- '-----' | tr -d '\\n')
  echo "==> RSA key, \$BITS bits"
fi
if [ -f $qk ] && ! cmp -s "\$TMP" $qk && [ "$ow" != "1" ]; then
  echo "ERROR: $key already exists with a DIFFERENT key. Tick 'overwrite' to replace it."
  exit 5
fi
if [ -f $qk ] && ! cmp -s "\$TMP" $qk; then cp -a $qk $qk.bak-\$(date +%Y%m%d%H%M%S) && echo "==> Old key backed up next to it"; fi
mv "\$TMP" $qk
trap - EXIT
openssl pkey -in $qk -pubout -out $qd/$qs.pub 2>/dev/null || true
chown -R kumod:kumod $qdk 2>/dev/null || true
chmod 600 $qk
echo "==> Installed $key (owner kumod, mode 600)"
echo "DKIM_KTYPE=\$KT"
echo "DKIM_PUB=\$PUB"

SH;
    }

    public static function testSend(string $httpListen, string $from, string $to, string $tenant, string $hdr, string $label): string
    {
        $dom = substr(strrchr($from, '@') ?: '@localhost', 1);
        $mid = '<' . bin2hex(random_bytes(16)) . '.' . time() . "@$dom>";
        $h = "From: $from\r\nTo: $to\r\nSubject: KumoPortal test\r\nDate: " . date('r') . "\r\nMessage-ID: $mid\r\n"
            . "MIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: 7bit\r\n";
        if ($tenant !== '') $h .= "$hdr: $tenant\r\n";
        $route = $label ?: 'default pool';
        $body = "This is a test message sent from KumoPortal.\r\n\r\nMessage-ID: $mid\r\nRoute: $route\r\n";
        $payload = json_encode(['envelope_sender' => $from, 'content' => $h . "\r\n" . $body, 'recipients' => [['email' => $to]]], JSON_UNESCAPED_SLASHES);
        $host = str_replace('0.0.0.0', '127.0.0.1', $httpListen);
        $qp = q($payload); $qm = q("==> Message-ID: $mid"); $qr = q("==> Route: $route");
        return <<<SH
set -u
echo $qm
echo $qr
curl -sS -m 20 -H 'Content-Type: application/json' -X POST http://$host/api/inject/v1 -d $qp
echo
echo "==> Accepted by KumoMTA. Check Monitor > Dashboard (search the recipient) for the delivery result."

SH;
    }

    public static function actions(array $cfg): array
    {
        $kc = self::KCLI . ' --endpoint http://' . self::http($cfg);
        $K = self::KUMOD; $P = Generator::POLICY_DIR;
        return [
            'status' => ['Service status', 'systemctl --no-pager status kumomta kumo-tsa-daemon kumoportal-worker | head -50'],
            'start' => ['Start KumoMTA', 'systemctl start kumomta && systemctl is-active kumomta'],
            'stop' => ['Stop KumoMTA', 'systemctl stop kumomta; systemctl is-active kumomta; true'],
            'restart' => ['Restart KumoMTA', 'systemctl restart kumomta && sleep 2 && systemctl is-active kumomta'],
            'restart_tsa' => ['Restart TSA daemon', 'systemctl restart kumo-tsa-daemon && systemctl is-active kumo-tsa-daemon'],
            'logs' => ['Service logs (last 200)', 'journalctl -u kumomta -n 200 --no-pager'],
            'queue_summary' => ['Queue summary', "$kc queue-summary"],
            'validate' => ['Validate live policy', "$K --policy $P/init.lua --user kumod --validate && echo VALID"],
            'version' => ['KumoMTA version', "$K --version"],
            'ports' => ['Listening ports', "ss -ltnp | grep -E 'kumod|tsa|:25 |:587 |:8000|:8008' || ss -ltnp"],
            'disk' => ['Spool & log disk usage', 'df -h /var/spool/kumomta /var/log/kumomta 2>/dev/null; du -sh /var/spool/kumomta/* 2>/dev/null'],
            'ips' => ['Interface IPs', 'ip -o addr show scope global'],
            'policy_ls' => ['Policy files on server', "ls -la $P; echo; ls -1t /opt/kumomta/etc/policy-backups 2>/dev/null | head"],
            'security' => ['Security check (OpenSSH CVEs, firewall, SSH config, open relay, file permissions)', (string)file_get_contents(__DIR__ . '/../remote/security-check.sh')],
            'recent_log' => ['Latest delivery log lines', 'f=$(ls -1t /var/log/kumomta/* 2>/dev/null | head -1); [ -n "$f" ] && (zstdcat "$f" 2>/dev/null || cat "$f") | tail -n 30'],
        ];
    }

    public static function smtpLoginTest(string $host, $port, string $user, string $pw, string $from, string $to, string $tenant, string $hdr): string
    {
        return "set -u\n" . self::php('smtp.php', ['mode' => 'login', 'host' => $host, 'port' => (int)$port, 'user' => $user, 'pw' => $pw,
            'from' => $from, 'to' => $to, 'tenant' => $tenant, 'tenant_header' => $hdr]);
    }

    public static function portCheck(array $tests, array $ports, string $from): string
    {
        return "set -u\n" . self::php('smtp.php', ['mode' => 'ports', 'tests' => $tests, 'ports' => $ports, 'from' => $from]);
    }

    public static function maillog(string $date, string $find, array $provider, int $limit, ?int $tz): string
    {
        return "set -u\n" . self::php('maillog.php', ['date' => $date, 'find' => $find, 'provider' => $provider, 'limit' => $limit, 'tz' => $tz], '',
            "echo '{\"error\": \"php-cli is needed on the server (apt install -y php-cli)\"}'; exit 0");
    }

    public static function letsencrypt(string $host, string $email, array $extra): string
    {
        $tls = '/opt/kumomta/etc/tls';
        $crt = "$tls/$host.crt"; $key = "$tls/$host.key";
        $names = implode(' ', array_map(fn($n) => q($n), array_values(array_unique(array_merge([$host], $extra)))));
        $qh = q($host); $qe = q($email);
        return self::PREAMBLE . <<<SH
set -e
MYIPS=\$(ip -o addr show | awk '{print \$4}' | cut -d/ -f1)
DOMS=""
for n in $names; do
  R=\$(getent ahostsv4 "\$n" | awk '{print \$1}' | sort -u)
  if [ -n "\$R" ] && echo "\$R" | grep -qxF -f <(echo "\$MYIPS"); then DOMS="\$DOMS -d \$n"; echo "==> include \$n"
  elif [ "\$n" = $qh ]; then echo "ERROR: $host does not resolve to this server yet - add its DNS A record first."; exit 2
  else echo "==> skip \$n (no DNS A record pointing to this server yet - add it and request again later)"; fi
done
if ! command -v certbot >/dev/null; then
  echo "==> Installing certbot"
  if command -v apt-get >/dev/null; then apt-get update -y && apt-get install -y certbot
  else dnf install -y epel-release && dnf install -y certbot; fi
fi
# a web server on port 80 (Apache for this portal) is paused while certbot answers the challenge
HOOKS=""
for w in apache2 httpd nginx; do systemctl is-active --quiet \$w && HOOKS="--pre-hook 'systemctl stop \$w' --post-hook 'systemctl start \$w'"; done
echo "==> Requesting one certificate for:\$DOMS (port 80 must be open)"
eval certbot certonly --standalone --non-interactive --agree-tos -m $qe --cert-name $qh --expand \$DOMS --keep-until-expiring \$HOOKS
mkdir -p $tls
HOOK=/etc/letsencrypt/renewal-hooks/deploy/kumomta.sh
cat > "\$HOOK" <<'HOOKEOF'
#!/bin/bash
cp -L /etc/letsencrypt/live/$host/fullchain.pem $crt
cp -L /etc/letsencrypt/live/$host/privkey.pem $key
chown kumod:kumod $crt $key; chmod 600 $key
systemctl restart kumomta
HOOKEOF
chmod +x "\$HOOK"
cp -L /etc/letsencrypt/live/$host/fullchain.pem $crt
cp -L /etc/letsencrypt/live/$host/privkey.pem $key
chown kumod:kumod $crt $key; chmod 600 $key
echo "==> Installed $crt (KumoMTA reads this copy; auto-renews via certbot timer)"
echo "TLS_CERT=$crt"
echo "TLS_KEY=$key"

SH;
    }

    public static function monitor(array $cfg): string
    {
        $h = self::http($cfg); $K = self::KUMOD; $C = self::KCLI;
        return <<<SH
set -u
echo "=====STATUS"
echo "kumomta:   \$(systemctl is-active kumomta 2>/dev/null)   since \$(systemctl show kumomta -p ActiveEnterTimestamp --value 2>/dev/null)"
echo "tsa:       \$(systemctl is-active kumo-tsa-daemon 2>/dev/null)"
echo "version:   \$($K --version 2>/dev/null | head -1)"
echo "host:      \$(hostname -f 2>/dev/null || hostname)"
echo "load:      \$(cut -d' ' -f1-3 /proc/loadavg)"
echo "memory:    \$(free -h 2>/dev/null | awk '/Mem:/{print \$3" used of "\$2}')"
echo "spool:     \$(du -sh /var/spool/kumomta 2>/dev/null | cut -f1)   disk free: \$(df -h /var/spool/kumomta 2>/dev/null | awk 'NR==2{print \$4}')"
echo "=====TOPQ"
$C --endpoint http://$h queue-summary 2>&1 | head -200
echo "=====SUSPENDED"
curl -s -m 10 http://$h/api/admin/suspend/v1 2>/dev/null || echo "[]"
echo
echo "=====BOUNCES"
curl -s -m 10 http://$h/api/admin/bounce/v1 2>/dev/null || echo "[]"

SH;
    }

    public static function queueAction(array $cfg, string $action, string $kind, string $target): string
    {
        $h = self::http($cfg);
        $kc = self::KCLI . " --endpoint http://$h";
        $every = in_array($target, ['', '*', '*/*', 'all'], true);
        $sel = $every ? '--everything' : "--$kind " . q($target);
        switch ($action) {
            case 'pause': return "$kc suspend $sel --reason \"paused from KumoPortal\" --duration 24h && echo \"PAUSED (24h or until Resume)\"";
            case 'delete': return "$kc bounce $sel --reason \"deleted from KumoPortal\" --duration 20s && echo \"Queued messages are being removed (logged as AdminBounce).\"";
            case 'delete_all': return "$kc bounce --everything --reason \"all queues deleted from KumoPortal\" --duration 20s && echo \"ALL queued messages are being removed.\"";
            case 'cancel_bounce':
                return "curl -s -m 10 -X DELETE -H 'Content-Type: application/json' -d " . q(json_encode(['id' => $target])) . " http://$h/api/admin/bounce/v1 && echo 'Bounce rule $target cancelled - new mail is accepted again.'";
            case 'restart': return 'systemctl restart kumomta && sleep 2 && systemctl is-active kumomta';
            case 'resume': return "set -u\n" . self::php('resume.php', ['url' => "http://$h/api/admin/suspend/v1", 'everything' => $every, 'kind' => $kind, 'target' => $target]);
        }
        throw new \InvalidArgumentException('unknown action');
    }

    public static function logRetention(int $days): string
    {
        $cron = '/etc/cron.d/kumoportal-log-cleanup';
        if ($days <= 0) return self::PREAMBLE . "rm -f $cron && echo \"==> Log cleanup disabled (removed $cron)\"\n";
        $m = $days - 1;
        $line = "17 3 * * * root find /var/log/kumomta -type f -mtime +$m -delete >/dev/null 2>&1; find /opt/kumomta/etc/policy-backups -mindepth 1 -maxdepth 1 -mtime +30 -exec rm -rf {} + >/dev/null 2>&1";
        return self::PREAMBLE . <<<SH
echo "==> Before: \$(du -sh /var/log/kumomta 2>/dev/null | cut -f1) in /var/log/kumomta"
cat > $cron <<'CRONEOF'
# Managed by KumoPortal: keep $days day(s) of KumoMTA delivery logs. Runs daily at 03:17.
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
$line
CRONEOF
chmod 644 $cron
echo "==> Installed $cron:"
grep -v '^#' $cron
echo "==> Cleaning now"
find /var/log/kumomta -type f -mtime +$m -print -delete | sed 's/^/    deleted /' | tail -20
echo "==> After: \$(du -sh /var/log/kumomta 2>/dev/null | cut -f1) in /var/log/kumomta"
echo "==> Logs older than $days day(s) will now be deleted automatically every night."

SH;
    }

    private static function waitUpFn(array $listens): string
    {
        $ports = self::portsOf($listens);
        return <<<SH
wait_up() {
  for i in \$(seq 1 \${1:-40}); do
    sleep 1
    systemctl is-active --quiet kumomta || continue
    ok=1
    for p in $ports; do ss -ltnpH "( sport = :\$p )" 2>/dev/null | grep -q kumod || ok=0; done
    [ "\$ok" = 1 ] && [ "\$i" -ge 3 ] && return 0
  done
  return 1
}
SH;
    }

    public static function forceRestart(array $listens): string
    {
        $P = Generator::POLICY_DIR; $K = self::KUMOD; $w = self::waitUpFn($listens);
        return self::PREAMBLE . <<<SH
POLICY=$P
if [ ! -x $K ]; then echo "ERROR: KumoMTA is not installed on this host."; exit 3; fi
echo "==> Before: kumomta is '\$(systemctl is-active kumomta 2>/dev/null)', kumod pids: \$(pgrep -d' ' -x kumod || echo none)"
echo "==> Stopping any stuck portal deploy"
fuser -k -9 /run/kumoportal-deploy.lock >/dev/null 2>&1 && echo "    killed a hung deploy" || echo "    none"
rm -rf /opt/kumomta/etc/policy-staging/* 2>/dev/null
echo "==> Cancelling queued systemd jobs for kumomta"
for j in \$(systemctl list-jobs --no-legend 2>/dev/null | awk '/kumomta/ {print \$1}'); do systemctl cancel "\$j" && echo "    cancelled job \$j"; done
echo "==> Killing kumod (queued mail stays safe in the spool)"
systemctl kill -s SIGKILL kumomta 2>/dev/null
pkill -9 -x kumod 2>/dev/null
for i in \$(seq 1 15); do pgrep -x kumod >/dev/null || break; sleep 1; done
if pgrep -x kumod >/dev/null; then echo "ERROR: kumod could not be killed (pids: \$(pgrep -d' ' -x kumod)). Reboot the server."; exit 9; fi
echo "    kumod stopped"
systemctl reset-failed kumomta 2>/dev/null
echo "==> Checking ports are free"
ss -ltnp 2>/dev/null | grep -E ':(25|587|465|8000) ' | grep -v kumod | sed 's/^/    IN USE: /' || echo "    ports free"
echo "==> Validating the live policy"
VOUT=\$(timeout 60 $K --policy \$POLICY/init.lua --user kumod --validate 2>&1); VRC=\$?
if [ "\$VRC" -ne 0 ]; then
  echo "\$VOUT" | grep -v 'fewer than 4 cores' | tail -15 | sed 's/^/    /'
  echo "WARNING: live policy is INVALID - looking for the newest backup that validates"
  BROKEN=/opt/kumomta/etc/policy-broken-\$(date +%Y%m%d-%H%M%S)
  cp -a \$POLICY "\$BROKEN" && echo "    saved broken policy to \$BROKEN"
  FOUND=""
  for B in \$(ls -1dt /opt/kumomta/etc/policy-backups/* 2>/dev/null | head -10); do
    rm -f \$POLICY/*.lua \$POLICY/*.toml; cp -a "\$B"/. \$POLICY/
    if timeout 60 $K --policy \$POLICY/init.lua --user kumod --validate >/dev/null 2>&1; then FOUND=\$B; break; fi
  done
  if [ -z "\$FOUND" ]; then
    rm -f \$POLICY/*.lua \$POLICY/*.toml; cp -a "\$BROKEN"/. \$POLICY/
    echo "ERROR: no valid backup found. Fix the config in the portal and Deploy."; exit 4
  fi
  echo "==> Restored policy from backup \$FOUND"
else
  echo "    policy OK"
fi
$w
echo "==> Starting kumomta"
SINCE=\$(date '+%Y-%m-%d %H:%M:%S')
systemctl start --no-block kumomta
if wait_up 40; then
  echo "==> After: kumomta is '\$(systemctl is-active kumomta)'. Listening:"
  ss -ltnp 2>/dev/null | grep kumod | awk '{print "    " \$4}'
  echo "FORCE_RESTART_OK"
else
  echo "ERROR: kumomta did not come up. KumoMTA said:"
  journalctl -u kumomta --since "\$SINCE" --no-pager -o cat 2>/dev/null | grep -v 'fewer than 4 cores' | tail -25 | sed 's/^/    /'
  exit 5
fi

SH;
    }

    public static function configCheck(array $expected, array $listens, array $sourceIps, array $extra, array $notes = []): string
    {
        $clean = fn($v) => str_replace(["\n", '|'], ' ', (string)$v);
        $ex = implode("\n", array_map(fn($x) => $clean($x[0]) . '|' . $clean($x[1]), $extra));
        $exp = implode("\n", array_map(fn($p, $h) => str_replace(' ', '', $clean($p)) . " $h", array_keys($expected), $expected));
        $ipc = implode("\n", array_map(fn($ip) => "ip -o addr show | awk '{print \$4}' | cut -d/ -f1 | grep -qxF " . q($ip) . " && echo \"    OK       $ip\" || { echo \"    MISSING  $ip is not on any interface\"; BAD=\$((BAD+1)); }", $sourceIps)) ?: 'echo "    (no enabled IPs)"';
        $pc = implode("\n", array_map(fn($a) => 'ss -ltnpH "( sport = :' . self::hostPort($a)[1] . " )\" 2>/dev/null | grep -q kumod && echo \"    OK       $a\" || { echo \"    DOWN     $a - kumod is not listening\"; BAD=\$((BAD+1)); }", $listens)) ?: 'echo "    (none)"';
        $P = Generator::POLICY_DIR; $K = self::KUMOD; $qex = q($ex);
        $nt = self::notes($notes);
        return self::PREAMBLE . <<<SH
POLICY=$P
BAD=0; DIFF=0
$nt
echo "==> KumoMTA"
[ -x $K ] && echo "    installed: \$($K --version 2>/dev/null | head -1)" || { echo "    NOT INSTALLED"; exit 3; }
echo "    service:   \$(systemctl is-active kumomta 2>/dev/null)  (enabled: \$(systemctl is-enabled kumomta 2>/dev/null))"
echo "==> Policy files in \$POLICY"
while read -r P H; do
  [ -z "\$P" ] && continue
  if [ ! -f "\$P" ]; then echo "    MISSING  \$P"; BAD=\$((BAD+1)); continue; fi
  S=\$(stat -c '%s bytes, %y' "\$P" | cut -d. -f1)
  if [ "\$(sha256sum "\$P" | cut -d' ' -f1)" = "\$H" ]; then echo "    OK       \$P  (\$S)"
  else echo "    CHANGED  \$P  (\$S) - differs from the portal's saved config (Deploy to update)"; DIFF=\$((DIFF+1)); fi
done <<'EXPEOF'
$exp
EXPEOF
echo "==> Keys and certificates"
while IFS='|' read -r L P; do
  [ -z "\$P" ] && continue
  if [ -s "\$P" ] && { ! id kumod >/dev/null 2>&1 || su -s /bin/sh kumod -c "test -r '\$P'" 2>/dev/null || runuser -u kumod -- test -r "\$P" 2>/dev/null; }; then echo "    OK       \$L: \$P"
  elif [ -s "\$P" ]; then echo "    NO-READ  \$L: \$P - kumod cannot read it (copy it to /opt/kumomta/etc/tls and chown kumod)"; BAD=\$((BAD+1))
  else echo "    MISSING  \$L: \$P"; BAD=\$((BAD+1)); fi
done <<'XEOF'
$ex
XEOF
[ -z $qex ] && echo "    (none configured)"
echo "==> Sending IPs on this server"
$ipc
echo "==> Listeners"
$pc
echo "==> Validating live policy"
VOUT=\$(timeout 60 $K --policy \$POLICY/init.lua --user kumod --validate 2>&1); VRC=\$?
if [ "\$VRC" -eq 0 ]; then echo "    VALID"; else echo "\$VOUT" | grep -v 'fewer than 4 cores' | tail -15 | sed 's/^/    /'; echo "    INVALID"; BAD=\$((BAD+1)); fi
echo "==> Last backups"
ls -1t /opt/kumomta/etc/policy-backups 2>/dev/null | head -3 | sed 's/^/    /' || echo "    none"
echo
if [ "\$BAD" -gt 0 ]; then echo "RESULT: \$BAD problem(s) found"; exit 2
elif [ "\$DIFF" -gt 0 ]; then echo "RESULT: config present and valid, but \$DIFF file(s) differ from the portal - click Deploy to apply your latest changes"
else echo "RESULT: CONFIG_OK - everything present, valid and matches the portal"; fi

SH;
    }

    // ---------------------------------------------------------------- IP tunnel / detunnel
    public const TUNNEL_CONF = '/etc/kumoportal/tunnel-ips.conf';

    /** Network devices + IPs on them + the IPs the portal keeps after reboot. */
    public static function netInfo(): string
    {
        $c = self::TUNNEL_CONF;
        return <<<SH
set -u
for d in \$(ls /sys/class/net); do
  [ "\$d" = lo ] && continue
  echo "DEV \$d \$(cat /sys/class/net/\$d/operstate 2>/dev/null)"
done
ip -o -4 addr show | awk '{print "ADDR", \$2, \$4}'
ip -o -6 addr show scope global | awk '{print "ADDR", \$2, \$4}'
echo "MAIN \$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \\K[0-9.]+' | head -1)"
echo "SSH \${SSH_CONNECTION:-}"
[ -f $c ] && sed 's/^/KEEP /' $c
true

SH;
    }

    /**
     * Tunnel = put IPs on a network device (ip addr add) and keep them after reboot.
     * Detunnel = take IPs off the device and stop keeping them.
     * Persistence: /etc/kumoportal/tunnel-ips.conf + kumoportal-ips.service (never touches netplan).
     */
    public static function tunnel(string $action, string $dev, array $cidrs): string
    {
        $c = self::TUNNEL_CONF;
        $list = implode(' ', array_map(fn($x) => q($x), $cidrs));
        $qd = q($dev);
        $add = $action === 'tunnel';
        $body = $add ? <<<SH
for C in $list; do
  IP=\${C%/*}
  if ip -o addr show | awk '{print \$4}' | cut -d/ -f1 | grep -qxF "\$IP"; then
    echo "    = \$C already on \$(ip -o addr show | awk -v ip="\$IP" '{split(\$4,a,"/"); if (a[1]==ip) print \$2}' | head -1)"
  elif ip addr add "\$C" dev $qd 2>/tmp/kp-ip-err; then echo "    + \$C added to $dev"; ADDED=\$((ADDED+1))
  else echo "    ! \$C: \$(cat /tmp/kp-ip-err)"; FAILED=\$((FAILED+1)); continue; fi
  grep -qxF "$dev \$C" $c 2>/dev/null || echo "$dev \$C" >> $c
done
SH
        : <<<SH
MAIN=\$(ip -4 route get 1.1.1.1 2>/dev/null | grep -oP 'src \\K[0-9.]+' | head -1)
SSHIPS=" \$(echo "\${SSH_CONNECTION:-}" | awk '{print \$3}') \$(ss -Htn state established '( sport = :22 )' 2>/dev/null | awk '{print \$3}' | sed 's/:[0-9]*\$//; s/^\\[//; s/\\]\$//' | tr '\\n' ' ') "
for C in $list; do
  IP=\${C%/*}
  if [ "\$IP" = "\$MAIN" ] || [[ "\$SSHIPS" == *" \$IP "* ]]; then echo "    ! \$IP is the server's main / SSH address - refused (the server would go offline)"; FAILED=\$((FAILED+1)); continue; fi
  if [ -f /opt/kumomta/etc/policy/sources.toml ] && grep -q "source_address = \\"\$IP\\"" /opt/kumomta/etc/policy/sources.toml; then
    echo "    ! warning: \$IP is still a sending IP in KumoMTA - untick it in the IPs tab and Deploy, or mail through it will fail"
  fi
  CUR=\$(ip -o addr show dev $qd | awk -v ip="\$IP" '{split(\$4,a,"/"); if (a[1]==ip) print \$4}' | head -1)
  if [ -z "\$CUR" ]; then echo "    = \$IP is not on $dev"
  elif ip addr del "\$CUR" dev $qd 2>/tmp/kp-ip-err; then echo "    - \$CUR removed from $dev"; ADDED=\$((ADDED+1))
  else echo "    ! \$CUR: \$(cat /tmp/kp-ip-err)"; FAILED=\$((FAILED+1)); fi
  [ -f $c ] && sed -i "\\#^$dev \$IP/#d" $c
done
SH;
        $verb = $add ? 'Tunnel (add)' : 'Detunnel (remove)';
        return self::PREAMBLE . <<<SH
if ! ip link show $qd >/dev/null 2>&1; then echo "ERROR: network device '$dev' does not exist (see: ip link)"; exit 2; fi
mkdir -p /etc/kumoportal && touch $c && chmod 644 $c
ADDED=0; FAILED=0
echo "==> $verb on $dev"
$body
# boot service: puts every kept IP back after a reboot, before KumoMTA starts
cat > /usr/local/sbin/kumoportal-ips <<'IPSEOF'
#!/bin/bash
# Managed by KumoPortal (IP tunnel tab). Format of $c: "<device> <ip>/<prefix>" per line.
while read -r DEV CIDR; do
  [ -z "\$DEV" ] && continue; case "\$DEV" in \#*) continue;; esac
  ip -o addr show dev "\$DEV" 2>/dev/null | awk '{print \$4}' | grep -qxF "\$CIDR" || ip addr add "\$CIDR" dev "\$DEV" 2>/dev/null
done < $c
exit 0
IPSEOF
chmod 755 /usr/local/sbin/kumoportal-ips
cat > /etc/systemd/system/kumoportal-ips.service <<'UNITEOF'
[Unit]
Description=KumoPortal - add tunnelled IPs to their network devices
After=network-online.target
Wants=network-online.target
Before=kumomta.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/kumoportal-ips
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
UNITEOF
systemctl daemon-reload && systemctl enable kumoportal-ips.service >/dev/null 2>&1
echo "==> Kept after reboot ($c):"
sed 's/^/    /' $c
echo "==> Now on $dev:"
ip -o addr show dev $qd | awk '{print "    " \$4}'
echo "RESULT: \$ADDED changed, \$FAILED failed"
if [ "\$FAILED" -eq 0 ]; then echo "TUNNEL_OK"; exit 0; fi
exit 1

SH;
    }

    /** Lines printed at the top of a job (warnings found in the portal config). */
    public static function notes(array $notes): string
    {
        return implode("\n", array_map(fn($n) => 'echo ' . q($n), $notes));
    }

    /**
     * kumod cannot read /etc/letsencrypt/live/... (root only). Copy the certificate to
     * /opt/kumomta/etc/tls/<domain>.crt/.key owned by kumod, and keep the copy fresh on renewal.
     */
    public static function tlsCopy(string $dom): string
    {
        $src = "/etc/letsencrypt/live/$dom"; $crt = "/opt/kumomta/etc/tls/$dom.crt"; $key = "/opt/kumomta/etc/tls/$dom.key";
        $hook = "/etc/letsencrypt/renewal-hooks/deploy/kumomta-$dom.sh";
        return <<<SH
echo "==> TLS: copying the Let's Encrypt certificate for $dom to /opt/kumomta/etc/tls (kumod cannot read /etc/letsencrypt)"
if [ ! -s $src/fullchain.pem ] || [ ! -s $src/privkey.pem ]; then echo "ERROR: $src/fullchain.pem or privkey.pem not found - request the certificate first (SMTP Users -> Let's Encrypt)"; exit 9; fi
mkdir -p /opt/kumomta/etc/tls
cp -L $src/fullchain.pem $crt && cp -L $src/privkey.pem $key
chown kumod:kumod $crt $key 2>/dev/null; chmod 644 $crt; chmod 600 $key
mkdir -p /etc/letsencrypt/renewal-hooks/deploy
cat > $hook <<'HOOKEOF'
#!/bin/bash
# KumoPortal: refresh the copy KumoMTA reads after every renewal
cp -L $src/fullchain.pem $crt && cp -L $src/privkey.pem $key
chown kumod:kumod $crt $key; chmod 600 $key
systemctl restart kumomta
HOOKEOF
chmod +x $hook
echo "    OK  $crt  $key  (auto-refreshed on renewal)"
SH;
    }

    /** Firewall: what is active, which ports are open, which port SSH uses. */
    public static function firewallStatus(): string
    {
        return self::PREAMBLE . <<<'SH'
SSHP=$( (sshd -T 2>/dev/null | awk '/^port /{print $2}'; echo "${SSH_CONNECTION:-}" | awk '{print $4}') | grep -E '^[0-9]+$' | sort -un | tr '\n' ' ')
echo "SSHPORT ${SSHP:-22}"
if systemctl is-active --quiet firewalld 2>/dev/null; then
  echo "FW firewalld active"; echo "=====RULES"; firewall-cmd --list-all 2>&1
elif command -v ufw >/dev/null; then
  if ufw status | grep -q "Status: active"; then echo "FW ufw active"; else echo "FW ufw inactive"; fi
  echo "=====RULES"; ufw status verbose 2>&1
else
  echo "FW none inactive"; echo "=====RULES"; echo "No firewall installed (ufw will be installed by Set up firewall)."
fi
echo "=====LISTEN"
ss -Hltn 2>/dev/null | awk '{print $4}' | sort -u
exit 0
SH;
    }

    /** Open the given ports (+ the SSH port, always first), block everything else incoming, enable the firewall. */
    public static function firewallSetup(array $ports): string
    {
        $list = implode(' ', array_map(fn($p) => q($p), $ports));
        return self::PREAMBLE . <<<SH
SSHP=\$( (sshd -T 2>/dev/null | awk '/^port /{print \$2}'; echo "\${SSH_CONNECTION:-}" | awk '{print \$4}') | grep -E '^[0-9]+\$' | sort -un)
[ -z "\$SSHP" ] && SSHP=22
echo "==> SSH port(s) kept open first: \$(echo \$SSHP)"
if systemctl is-active --quiet firewalld 2>/dev/null; then
  echo "==> firewalld is active - adding the rules there"
  for p in \$SSHP; do firewall-cmd --permanent --add-port=\$p/tcp >/dev/null && echo "    + \$p/tcp (SSH)"; done
  for p in $list; do case "\$p" in */*) P="\$p";; *) P="\$p/tcp";; esac; firewall-cmd --permanent --add-port="\$P" >/dev/null && echo "    + \$P"; done
  firewall-cmd --reload >/dev/null
  echo "==> Firewall now:"; firewall-cmd --list-all
else
  if ! command -v ufw >/dev/null; then
    echo "==> Installing ufw"
    if command -v apt-get >/dev/null; then apt-get install -y -qq ufw >/dev/null; else dnf install -y -q ufw >/dev/null; fi
  fi
  command -v ufw >/dev/null || { echo "ERROR: could not install ufw"; exit 2; }
  for p in \$SSHP; do ufw allow "\$p/tcp" >/dev/null && echo "    + \$p/tcp (SSH)"; done
  for p in $list; do ufw allow "\$p" >/dev/null && echo "    + \$p"; done
  ufw default deny incoming >/dev/null
  ufw default allow outgoing >/dev/null
  ufw --force enable >/dev/null
  echo "==> Firewall now (everything else incoming is blocked, e.g. KumoMTA API 8000 / TSA 8008 from outside):"
  ufw status verbose
fi
echo "FIREWALL_OK"
SH;
    }
}
