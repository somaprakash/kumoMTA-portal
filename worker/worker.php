<?php
/**
 * KumoPortal worker - runs queued portal jobs as root (systemd: kumoportal-worker.service).
 * The web part (PHP as www-data) only writes job scripts into the spool; this loop runs them,
 * streams output to out/<id>.log and writes out/<id>.exit. Only files owned by the spool owner
 * (the web server user) are accepted, and job ids must be digits.
 *
 *   php worker.php [--spool /var/lib/kumoportal/agent] [--once]
 */
$opt = getopt('', ['spool:', 'once']);
$spool = rtrim($opt['spool'] ?? (getenv('KUMOPORTAL_SPOOL') ?: '/var/lib/kumoportal/agent'), '/');
$once = isset($opt['once']);
const MAX_PARALLEL = 6;
$q = "$spool/queue"; $out = "$spool/out";
foreach ([$q, $out] as $d) if (!is_dir($d)) mkdir($d, 0770, true);
$owner = fileowner($q);
$group = filegroup($q);
fwrite(STDERR, "kumoportal-worker: watching $q (jobs owned by uid $owner)\n");

function finish(string $out, string $id, int $code, string $note, int $owner, int $group): void
{
    if ($note !== '') file_put_contents("$out/$id.log", "\n$note\n", FILE_APPEND);
    file_put_contents("$out/$id.exit.tmp", "$code\n");
    @chown("$out/$id.exit.tmp", $owner); @chgrp("$out/$id.exit.tmp", $group);
    rename("$out/$id.exit.tmp", "$out/$id.exit");
}

function killGroup(int $pid): void { exec('kill -KILL -- -' . $pid . ' 2>/dev/null'); }

$jobs = [];
$stop = false;
if (function_exists("pcntl_async_signals")) { pcntl_async_signals(true); pcntl_signal(SIGTERM, function () use (&$stop) { $stop = true; }); }

while (!$stop) {
    // start new jobs (oldest id first)
    $ids = [];
    foreach (glob("$q/*.sh") ?: [] as $f) {
        $id = basename($f, '.sh');
        if (ctype_digit($id) && strlen($id) <= 20 && is_file($f) && fileowner($f) === $owner) $ids[] = $id;
    }
    usort($ids, fn($a, $b) => strcmp(str_pad($a, 20, '0', STR_PAD_LEFT), str_pad($b, 20, '0', STR_PAD_LEFT)));
    foreach ($ids as $id) {
        if (count($jobs) >= MAX_PARALLEL || isset($jobs[$id])) break;
        if (is_file("$q/$id.cancel")) {
            @unlink("$q/$id.sh"); @unlink("$q/$id.cancel"); @unlink("$q/$id.timeout");
            finish($out, $id, 130, 'worker: cancelled before start', $owner, $group);
            continue;
        }
        $timeout = max(5, min(6 * 3600, (int)(@file_get_contents("$q/$id.timeout") ?: 3600)));
        $run = "$out/$id.sh";
        if (!@rename("$q/$id.sh", $run)) continue;
        @unlink("$q/$id.timeout");
        touch("$out/$id.log"); chmod("$out/$id.log", 0640); @chown("$out/$id.log", $owner); @chgrp("$out/$id.log", $group);
        $p = proc_open(['setsid', 'bash', $run], [0 => ['file', '/dev/null', 'r'], 1 => ['file', "$out/$id.log", 'a'], 2 => ['file', "$out/$id.log", 'a']], $pipes);
        if (!is_resource($p)) { finish($out, $id, 127, 'worker: cannot start bash', $owner, $group); continue; }
        $jobs[$id] = ['p' => $p, 'pid' => proc_get_status($p)['pid'], 'start' => microtime(true), 'timeout' => $timeout];
    }
    // watch running jobs
    foreach ($jobs as $id => $j) {
        $st = proc_get_status($j['p']);
        if (is_file("$q/$id.cancel")) {
            killGroup($j['pid']); proc_close($j['p']); @unlink("$q/$id.cancel");
            finish($out, (string)$id, 130, 'worker: job cancelled', $owner, $group);
        } elseif (microtime(true) - $j['start'] > $j['timeout']) {
            killGroup($j['pid']); proc_close($j['p']);
            finish($out, (string)$id, 124, "worker: timed out after {$j['timeout']}s", $owner, $group);
        } elseif (!$st['running']) {
            $code = $st['exitcode']; proc_close($j['p']);
            finish($out, (string)$id, $code < 0 ? 1 : $code, '', $owner, $group);
        } else {
            continue;
        }
        @unlink("$out/$id.sh");
        unset($jobs[$id]);
    }
    if ($once && !$jobs && !glob("$q/*.sh")) break;
    usleep(200000);
}
foreach ($jobs as $id => $j) { killGroup($j['pid']); finish($out, (string)$id, 143, 'worker: stopped', $owner, $group); }
