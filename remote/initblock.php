<?php
/** Runs ON the KumoMTA host during deploy: prints "yes" if the init() block (listeners, spool, logs) differs. */
function block(string $p): ?string
{
    $t = @file_get_contents($p);
    if ($t === false) return null;
    $i = strpos($t, "kumo.on('init'");
    if ($i === false) return $t;
    $j = strpos($t, "\nend)", $i);
    return $j === false ? substr($t, $i) : substr($t, $i, $j - $i);
}
echo block($argv[1] ?? '') !== block($argv[2] ?? '') ? 'yes' : 'no';
