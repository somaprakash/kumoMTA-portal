<?php
declare(strict_types=1);
// Loads the portal classes (no Composer needed).
foreach (['Util', 'Generator', 'Store', 'SecretBox', 'Diff', 'Net', 'Scripts', 'Jobs', 'Api'] as $c) require_once __DIR__ . "/$c.php";
