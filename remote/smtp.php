<?php
/**
 * Minimal SMTP client used ON the KumoMTA host by the portal (needs php-cli with openssl).
 *  mode "login": STARTTLS -> AUTH PLAIN -> optionally send one test message
 *  mode "ports": every SMTP user x port: STARTTLS -> AUTH PLAIN -> MAIL/RCPT -> RSET (nothing sent),
 *                plus "does relaying WITHOUT login work?" (open relay guard) and ufw state.
 * Input: env KP_ARGS = base64(JSON)
 */
$a = json_decode(base64_decode(getenv('KP_ARGS') ?: ''), true) ?: [];

final class Smtp
{
    private $s;
    public array $ext = [];

    public function __construct(string $host, int $port, int $timeout = 12)
    {
        $this->s = @stream_socket_client("tcp://$host:$port", $en, $es, $timeout);
        if (!$this->s) throw new RuntimeException("connect $host:$port failed: $es");
        stream_set_timeout($this->s, $timeout);
        [$c, $m] = $this->read();
        if ($c !== 220) throw new RuntimeException("greeting $c $m");
    }

    public function read(): array
    {
        $msg = []; $code = 0;
        while (($l = fgets($this->s, 4096)) !== false) {
            $code = (int)substr($l, 0, 3);
            $msg[] = trim(substr($l, 4));
            if (($l[3] ?? ' ') !== '-') break;
        }
        if ($code === 0) throw new RuntimeException('connection closed by server');
        return [$code, implode("\n", $msg)];
    }

    public function cmd(string $c): array { fwrite($this->s, $c . "\r\n"); return $this->read(); }

    public function ehlo(string $name): void
    {
        [$c, $m] = $this->cmd("EHLO $name");
        if ($c !== 250) throw new RuntimeException("EHLO $c $m");
        $this->ext = [];
        foreach (array_slice(explode("\n", $m), 1) as $e) { $p = explode(' ', $e, 2); $this->ext[strtolower($p[0])] = $p[1] ?? ''; }
    }

    public function starttls(): void
    {
        [$c, $m] = $this->cmd('STARTTLS');
        if ($c !== 220) throw new RuntimeException("STARTTLS $c $m");
        stream_context_set_option($this->s, 'ssl', 'verify_peer', false);
        stream_context_set_option($this->s, 'ssl', 'verify_peer_name', false);
        stream_context_set_option($this->s, 'ssl', 'allow_self_signed', true);
        $method = STREAM_CRYPTO_METHOD_TLSv1_2_CLIENT | (defined('STREAM_CRYPTO_METHOD_TLSv1_3_CLIENT') ? STREAM_CRYPTO_METHOD_TLSv1_3_CLIENT : 0);
        if (!@stream_socket_enable_crypto($this->s, true, $method)) {
            $e = error_get_last();
            throw new RuntimeException('TLS handshake failed: ' . ($e['message'] ?? 'unknown') . ' (check the certificate/key paths and that kumod can read them)');
        }
    }

    public function auth(string $u, string $p): array { return $this->cmd('AUTH PLAIN ' . base64_encode("\0$u\0$p")); }

    public function data(string $msg): array
    {
        [$c, $m] = $this->cmd('DATA');
        if ($c !== 354) return [$c, $m];
        $msg = preg_replace('/^\./m', '..', str_replace("\n", "\r\n", str_replace("\r\n", "\n", $msg)));
        fwrite($this->s, $msg . "\r\n.\r\n");
        return $this->read();
    }

    public function quit(): void { @fwrite($this->s, "QUIT\r\n"); @fclose($this->s); }
}

function line(string $kind, array $kw): void { echo $kind, ' ', json_encode($kw, JSON_UNESCAPED_SLASHES), "\n"; flush(); }

if (($a['mode'] ?? '') === 'login') {
    try {
        echo "==> Connecting to {$a['host']}:{$a['port']}\n";
        $s = new Smtp($a['host'], (int)$a['port'], 20);
        $s->ehlo('kumoportal-test');
        if (!isset($s->ext['starttls'])) { echo "ERROR: server does not offer STARTTLS on this port\n"; exit(1); }
        $s->starttls(); $s->ehlo('kumoportal-test');
        echo '==> STARTTLS OK, AUTH methods: ', ($s->ext['auth'] ?? '(none)'), "\n";
        [$c, $m] = $s->auth($a['user'], $a['pw']);
        if ($c !== 235) { echo "ERROR: login rejected ($c $m)\n"; exit(1); }
        echo "==> AUTH PLAIN OK as {$a['user']}\n";
        if (!empty($a['to'])) {
            $dom = substr(strrchr($a['from'], '@'), 1);
            $mid = '<' . bin2hex(random_bytes(12)) . '.' . time() . "@$dom>";
            echo "==> Message-ID: $mid\n";
            [$c, $m] = $s->cmd("MAIL FROM:<{$a['from']}>"); if ($c >= 300) { echo "ERROR: MAIL FROM $c $m\n"; exit(1); }
            [$c, $m] = $s->cmd("RCPT TO:<{$a['to']}>"); if ($c >= 300) { echo "ERROR: RCPT TO $c $m\n"; exit(1); }
            $hdr = "From: {$a['from']}\nTo: {$a['to']}\nSubject: KumoPortal SMTP AUTH test\nDate: " . date('r') . "\nMessage-ID: $mid\n"
                . "MIME-Version: 1.0\nContent-Type: text/plain; charset=UTF-8\n" . (!empty($a['tenant']) ? "{$a['tenant_header']}: {$a['tenant']}\n" : '');
            [$c, $m] = $s->data($hdr . "\nTest message sent with SMTP AUTH through KumoMTA.\n");
            if ($c >= 300) { echo "ERROR: DATA $c $m\n"; exit(1); }
            echo "==> Message accepted for {$a['to']} ($c $m)\n";
        }
        $s->quit();
    } catch (Throwable $e) { echo 'ERROR: ', $e->getMessage(), "\n"; exit(1); }
    exit(0);
}

// ---- mode "ports" ----------------------------------------------------------------------------
$RCPT = 'kumoportal-port-check@gmail.com';
$ufw = (string)@shell_exec('ufw status 2>/dev/null');
foreach ($a['ports'] ?? [] as $p) {
    if ($ufw === '' || str_contains($ufw, 'inactive')) $state = 'inactive';
    else {
        $state = 'blocked';
        foreach (explode("\n", $ufw) as $l) { $f = preg_split('/\s+/', trim($l)); if (in_array($f[0] ?? '', ["$p", "$p/tcp"], true) && str_contains($l, 'ALLOW')) $state = 'allow'; }
    }
    line('UFW', ['port' => $p, 'state' => $state]);
    echo "==> firewall port $p: $state\n";
}

function session(string $ip, int $port, string $from, string $rcpt, ?string $user = null, ?string $pw = null): array
{
    $s = new Smtp($ip, $port);
    try {
        $s->ehlo('kumoportal-portcheck');
        if ($user === null) {
            $s->cmd("MAIL FROM:<$from>"); [$c, $m] = $s->cmd("RCPT TO:<$rcpt>"); $s->cmd('RSET');
            return $c < 300 ? ['open-relay', "$c $m"] : ['ok', "refused without login ($c)"];
        }
        if (!isset($s->ext['starttls'])) return ['starttls', 'STARTTLS not offered'];
        try { $s->starttls(); } catch (Throwable $e) { return ['tls', $e->getMessage()]; }
        $s->ehlo('kumoportal-portcheck');
        if (!str_contains(strtolower($s->ext['auth'] ?? ''), 'plain')) return ['auth', 'AUTH PLAIN not offered after STARTTLS'];
        [$c, $m] = $s->auth($user, $pw);
        if ($c !== 235) return ['auth', "login rejected $c $m"];
        [$c, $m] = $s->cmd("MAIL FROM:<$from>"); if ($c >= 300) return ['mail', "MAIL FROM $c $m"];
        [$c, $m] = $s->cmd("RCPT TO:<$rcpt>"); $s->cmd('RSET');
        if ($c >= 300) return ['relay', "RCPT $c $m"];
        return ['ok', 'STARTTLS + login + relay OK'];
    } finally { $s->quit(); }
}

$done = [];
foreach ($a['tests'] ?? [] as $t) {
    $k = $t['ip'] . ':' . $t['port'];
    if (!isset($done[$k])) {
        $done[$k] = true;
        try { [$st, $msg] = session($t['ip'], (int)$t['port'], $a['from'], $RCPT); } catch (Throwable $e) { [$st, $msg] = ['connect', $e->getMessage()]; }
        line('NOAUTH', ['ip' => $t['ip'], 'port' => $t['port'], 'stage' => $st, 'msg' => $msg]);
    }
    if (empty($t['pw'])) {
        line('PM', ['user' => $t['user'], 'ip' => $t['ip'], 'port' => $t['port'], 'ok' => false, 'stage' => 'password', 'msg' => 'password not stored in the portal - Reset this user to test it']);
        printf("    %-22s %s:%-5s SKIP  no stored password\n", $t['user'], $t['ip'], $t['port']);
        continue;
    }
    try { [$st, $msg] = session($t['ip'], (int)$t['port'], $a['from'], $RCPT, $t['user'], $t['pw']); } catch (Throwable $e) { [$st, $msg] = ['connect', $e->getMessage()]; }
    line('PM', ['user' => $t['user'], 'ip' => $t['ip'], 'port' => $t['port'], 'ok' => $st === 'ok', 'stage' => $st, 'msg' => $msg]);
    printf("    %-22s %s:%-5s %s  %s\n", $t['user'], $t['ip'], $t['port'], $st === 'ok' ? 'OK  ' : 'FAIL', $msg);
}
echo "PORT_CHECK_DONE\n";
