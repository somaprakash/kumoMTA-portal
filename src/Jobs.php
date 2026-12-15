<?php
declare(strict_types=1);

namespace KumoPortal;

/**
 * Background jobs. PHP (www-data) never runs root commands itself: it writes the script to a spool
 * folder and the root worker (worker/worker.php, systemd "kumoportal-worker") runs it and streams the
 * output to a file. Long jobs (install, deploy, certificates) therefore never hit a PHP timeout.
 *
 * Spool:  <data>/agent/queue/<id>.sh  (+ <id>.timeout, <id>.cancel)
 *         <data>/agent/out/<id>.log   live output      <data>/agent/out/<id>.exit  exit code
 */
final class Jobs
{
    public const MAX_OUTPUT = 2 * 1024 * 1024;
    private string $queue;
    private string $out;
    /** @var callable(array $fin, int $code, string $output): ?string */
    private $finalizer;

    public function __construct(private Store $store, private string $dataDir, callable $finalizer)
    {
        $this->queue = "$dataDir/agent/queue";
        $this->out = "$dataDir/agent/out";
        foreach ([$this->queue, $this->out] as $d) if (!is_dir($d)) @mkdir($d, 0770, true);
        $this->finalizer = $finalizer;
        if (random_int(1, 50) === 1) $store->x('DELETE FROM jobs WHERE created < ?', [microtime(true) - 30 * 86400]);
    }

    /** The full script the worker runs: the job itself (local) or ssh + the job (remote server). */
    public function wrap(array $server, string $script): string
    {
        if (($server['mode'] ?? 'local') === 'local') return $script;
        $runner = !empty($server['use_sudo']) ? 'sudo -n bash' : 'bash';
        $boot = 't=$(mktemp /tmp/kumoportal.XXXXXX) && cat > "$t" && ' . $runner . ' "$t" </dev/null 2>&1; rc=$?; rm -f "$t"; exit $rc';
        $key = ($server['key_path'] ?? '') ?: "{$this->dataDir}/ssh/id_ed25519";
        $a = ['ssh', '-T', '-p', (string)((int)($server['port'] ?? 22) ?: 22), '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
            '-o', "UserKnownHostsFile={$this->dataDir}/known_hosts", '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=6'];
        if (!empty($server['key_path']) || is_file($key)) array_push($a, '-i', $key, '-o', 'IdentitiesOnly=yes');
        $a[] = ($server['username'] ?: 'root') . '@' . $server['host'];
        $a[] = $boot;
        $eof = 'KP_EOF_' . bin2hex(random_bytes(6));
        return implode(' ', array_map(fn($x) => q($x), $a)) . " <<'$eof'\n" . rtrim($script, "\n") . "\n$eof\n";
    }

    private function enqueue(string $id, string $script, int $timeout): void
    {
        $tmp = "{$this->queue}/.$id.tmp";
        file_put_contents("{$this->queue}/$id.timeout", (string)$timeout);
        file_put_contents($tmp, $script, LOCK_EX);
        @chmod($tmp, 0600);
        rename($tmp, "{$this->queue}/$id.sh");
    }

    public function submit(?array $server, string $kind, string $title, string $script, string $user,
                           int $timeout = 3600, array $finalize = [], ?string $storedScript = null): int
    {
        $id = $this->store->x('INSERT INTO jobs(server_id,kind,title,script,status,created,created_by,finalize) VALUES(?,?,?,?,?,?,?,?)',
            [$server['id'] ?? null, $kind, mb_substr($title, 0, 200), $storedScript ?? $script, 'running', microtime(true), $user,
                $finalize ? json_encode($finalize) : '']);
        $this->enqueue((string)$id, $server ? $this->wrap($server, $script) : $script, $timeout);
        return $id;
    }

    /** Run and wait (for quick reads: IP list, monitor, logs). Returns [exit code, output]. */
    public function run(array $server, string $script, int $timeout = 60): array
    {
        $id = '9' . substr(str_replace('.', '', sprintf('%.6f', microtime(true))), -14) . random_int(10, 99);
        $this->enqueue($id, $this->wrap($server, $script), $timeout);
        $start = microtime(true);
        $exit = "{$this->out}/$id.exit";
        while (!is_file($exit)) {
            usleep(100000);
            clearstatcache(true, $exit);
            if (microtime(true) - $start > 4 && is_file("{$this->queue}/$id.sh")) {
                @unlink("{$this->queue}/$id.sh"); @unlink("{$this->queue}/$id.timeout");
                throw new HttpError(503, "The portal worker is not running. On the server run:  systemctl enable --now kumoportal-worker");
            }
            if (microtime(true) - $start > $timeout + 10) {
                @touch("{$this->queue}/$id.cancel");
                return [124, (string)@file_get_contents("{$this->out}/$id.log") . "\n[timed out]"];
            }
        }
        $code = (int)trim((string)file_get_contents($exit));
        $out = (string)@file_get_contents("{$this->out}/$id.log");
        @unlink($exit); @unlink("{$this->out}/$id.log");
        return [$code, $out];
    }

    public function liveOutput(int $id): ?string
    {
        $f = "{$this->out}/$id.log";
        if (!is_file($f)) return null;
        return (string)file_get_contents($f, false, null, 0, self::MAX_OUTPUT);
    }

    /** If the worker finished this job: store result, run its finalizer (deploy status, DKIM save, ...). */
    public function refresh(int $id): void
    {
        $exit = "{$this->out}/$id.exit";
        if (!is_file($exit)) return;
        $j = $this->store->one('SELECT status, finalize FROM jobs WHERE id=?', [$id]);
        if (!$j || $j['status'] !== 'running') return;
        $lock = fopen("{$this->out}/$id.lock", 'c');
        if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) return;  // another request is finishing it
        $code = (int)trim((string)file_get_contents($exit));
        $output = (string)$this->liveOutput($id);
        if ($j['finalize']) {
            try {
                $extra = ($this->finalizer)(json_decode($j['finalize'], true) ?: [], $code, $output);
                if ($extra) $output .= $extra;
            } catch (\Throwable $e) {
                $output .= "\n[post-processing error] " . $e->getMessage() . "\n";
            }
        }
        $status = $code === 0 ? 'success' : 'failed';
        $this->store->x('UPDATE jobs SET status=?, exit_code=?, output=?, finished=? WHERE id=? AND status=?',
            [$status, $code, $output, microtime(true), $id, 'running']);
        foreach (['exit', 'log'] as $ext) @unlink("{$this->out}/$id.$ext");
        flock($lock, LOCK_UN); fclose($lock); @unlink("{$this->out}/$id.lock");
    }

    public function refreshRunning(): void
    {
        foreach ($this->store->q("SELECT id FROM jobs WHERE status='running'") as $r) $this->refresh((int)$r['id']);
    }

    public function cancel(int $id): bool
    {
        $j = $this->store->one('SELECT status FROM jobs WHERE id=?', [$id]);
        if (!$j || $j['status'] !== 'running') return false;
        return (bool)@touch("{$this->queue}/$id.cancel");
    }
}
