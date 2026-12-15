<?php
declare(strict_types=1);

namespace KumoPortal;

/** Small unified diff (deployed -> new) for the Deploy preview. */
final class Diff
{
    public static function unified(string $old, string $new, int $ctx = 3): string
    {
        if ($old === $new) return '';
        $a = $old === '' ? [] : explode("\n", rtrim($old, "\n"));
        $b = $new === '' ? [] : explode("\n", rtrim($new, "\n"));
        $n = count($a); $m = count($b);
        if ($n * $m > 4000000) return "--- deployed\n+++ new\n(file too large to diff)\n";
        // LCS table
        $L = array_fill(0, $n + 1, array_fill(0, $m + 1, 0));
        for ($i = $n - 1; $i >= 0; $i--) for ($j = $m - 1; $j >= 0; $j--)
            $L[$i][$j] = $a[$i] === $b[$j] ? $L[$i + 1][$j + 1] + 1 : max($L[$i + 1][$j], $L[$i][$j + 1]);
        $ops = []; $i = 0; $j = 0;
        while ($i < $n || $j < $m) {
            if ($i < $n && $j < $m && $a[$i] === $b[$j]) { $ops[] = [' ', $a[$i], $i, $j]; $i++; $j++; }
            elseif ($j < $m && ($i >= $n || $L[$i][$j + 1] > $L[$i + 1][$j])) { $ops[] = ['+', $b[$j], $i, $j]; $j++; }
            else { $ops[] = ['-', $a[$i], $i, $j]; $i++; }
        }
        $out = "--- deployed\n+++ new\n";
        $k = 0; $cnt = count($ops);
        while ($k < $cnt) {
            if ($ops[$k][0] === ' ') { $k++; continue; }
            $s = max(0, $k - $ctx); $e = $k;
            while ($e < $cnt) {  // extend hunk while changes are close
                if ($ops[$e][0] !== ' ') { $e++; continue; }
                $run = 0; while ($e + $run < $cnt && $ops[$e + $run][0] === ' ') $run++;
                if ($e + $run >= $cnt || $run > 2 * $ctx) { $e = min($cnt, $e + $ctx); break; }
                $e += $run;
            }
            $h = array_slice($ops, $s, $e - $s);
            $oa = count(array_filter($h, fn($o) => $o[0] !== '+')); $nb = count(array_filter($h, fn($o) => $o[0] !== '-'));
            $out .= sprintf("@@ -%d,%d +%d,%d @@\n", $h[0][2] + 1, $oa, $h[0][3] + 1, $nb);
            foreach ($h as $o) $out .= $o[0] . $o[1] . "\n";
            $k = $e;
        }
        return $out;
    }
}
