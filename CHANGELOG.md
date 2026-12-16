# Changelog

## 2.0.0 (PHP version, branch `php-ported-version`) — 2026-12-15

- The whole portal rebuilt in **PHP + HTML + CSS + JavaScript**: no Python service, no Rust agent, no separate port. Apache serves it at `/kumoportal/` on 80/443.
- Same database and data folder as 1.x (`/var/lib/kumoportal`): servers, users, SMTP passwords, versions and the public link keep working. Generated KumoMTA files are byte-for-byte the same as 1.4.5 (`php tests/run.php`).
- Root jobs run by `kumoportal-worker` (PHP CLI). Server-side helpers (log reader, SMTP / port tests, suspension resume) are PHP.
- **New: IP tunnel tab.** Tunnel (add) or detunnel (remove) IPs on a chosen network device. Kept after reboot by `kumoportal-ips.service`, main / SSH IP protected.
- **live_logView: live server status.** Adds traffic in/out (messages and data: last 1/10/60 min, per-minute chart), queues right now (SITE · SOURCE · PROTO · D · T · C · Q · STATE), the scheduled queue per domain, and connections in/out, from KumoMTA's local API and logs. Respects `mainIp=` filters. Existing installs: `live_logView/update-status.sh` (sed-based in-place update with backup).
- **OS detection:** `install.sh` installs on Ubuntu/Debian (apache2 + mod_php, ufw) and Rocky/AlmaLinux/RHEL 8–9 (httpd + php-fpm, PHP 8.1+ module stream, firewalld, SELinux labels).
- **Maintenance cron jobs installed automatically:** watchdog every 2 min (restarts Apache/php-fpm/KumoMTA/worker if down or hung, re-opens 80/443), log cleanup older than 48 h (hourly), safe daily restart (KumoMTA only if the config validates). Scripts in `maintenance/`.
- **Fix:** live_logView `Cannot read /var/log/kumomta` - installer, Install and Deploy now always give www-data read access to the logs; clearer error with the fix command ([#8](docs/FIXES.md)).
- **live_logView on Apache + PHP:** `install.sh` now serves `/live_logView/` and `/live_logView/mainIp=IP1,IP2` through Apache (Alias + rewrite) and gives `www-data` read-only access to the KumoMTA logs (setfacl).
- **New: Firewall tab.** Opens SSH (detected), the SMTP ports, 80 and 443 in one click, blocks the rest and turns on ufw/firewalld.
- **Deploy fixes TLS automatically:** certificate paths under /etc/letsencrypt are copied to /opt/kumomta/etc/tls (owned by kumod) with a renewal hook, and the paths are switched.
- Deploy and Config check warn when relay_hosts has a range wider than one IP (open-relay risk).
- All fixes with cause and what to do: [docs/FIXES.md](docs/FIXES.md).
- Config check also tells you when `kumod` cannot read the TLS key/certificate. Let's Encrypt stops/starts Apache around certbot and copies the certificate to `/opt/kumomta/etc/tls/`.


## live_logView 1.0 — 2026-12-15

- New stand-alone **PHP + HTML + Tailwind + JS** live delivery log in `live_logView/`: `/live_logView/` (all IPs) or `/live_logView/mainIp=IP1,IP2,...` (any number of IPs), no login, optional access key.
- Every SMTP reply is classified into **PowerMTA bounce categories** (bad-mailbox, spam-related, policy-related, rate-limited, …) with what it means and what to do; "Errors by category" table, click to filter.
- Totals, per-IP table, latest deliveries (recipients masked), auto refresh, date and provider filter, 15 s cache.

## 1.4.5 — 2026-12-15

- **Public log link (no login):** Live monitor → 🔗 Public link creates `/live_logView?key=<secret>`, a read-only page with totals, per-IP relayed / delayed / failed and the latest deliveries (recipients masked, no source names / hostnames / settings). Auto refresh, date and provider filter. Regenerate or switch off any time; logs are read at most every 20 s however many people watch.

## 1.4.4 — 2026-12-07

- **Import existing DKIM key** (Domains → Import existing key…): paste the private key of a domain that already sends elsewhere; checked with openssl (RSA / Ed25519), installed as kumod mode 600, old key backed up, DNS record shown; never stored in the DB or job history.
- **Security check** (Console, or `remote/security-check.sh`): pending security updates, OpenSSH vs CVE-2024-6387 / CVE-2025-26465 / CVE-2025-26466 patched versions, SSH config, fail2ban, firewall, public ports (8000/8008/3306), open relay, DKIM / portal file permissions.
- Docs: how it works, server requirements & limitations, security hardening, cron jobs (required vs recommended), version history, detailed PDF. Git history now has one tagged commit per version.

## 1.4.3 — 2026-12-07

- **Ports & IPs:** ports 25 and 587 are always listed (with an "Enable port" button when off); matrix shows every SMTP user even when login is off.
- **Monitoring:** `kcli queue-summary` shown PMTA-style - "Ready queues / connections" table (Destination, Source IP, Protocol, Delivered (D), Temp failed (T), Connections (C), Queued (Q), totals), "Scheduled queues" table (recipient domain, pool, campaign, messages), legend with full names, raw output toggle.
- **Privacy:** EHLO / rDNS columns removed from IP & Domain stats and the Live monitor.
- **Domains:** new sidebar entry and renamed tab. Top card lists added domains with DKIM/DNS status and mail counts per From domain (date picker), flags domains sending without DKIM, and the "Add a new domain" form sits right below.

## 1.4.2 — 2026-12-07

- **Ports & IPs card on the server overview:** every listener port, which addresses it listens on, who may send (SMTP users with STARTTLS + login / trusted relay hosts), TLS certificate type and firewall state.
- **Test all ports:** from the server itself, logs in as every SMTP user on every port (STARTTLS -> AUTH PLAIN -> MAIL/RCPT -> RSET, nothing is sent), shows an IP x port matrix, and warns if any IP relays without login.

## 1.4.1 — 2026-12-07

- **KUMO Force restart** (left sidebar): for a stuck KumoMTA — stops a hung deploy, cancels stuck systemd jobs, kills kumod (spool is safe), reset-failed, validates the policy (restores the newest valid backup if broken), starts and waits until listening.
- **Config check** (left sidebar, read-only): policy files present and matching the portal, DKIM keys / TLS cert present, sending IPs on the interface, kumod listening on every port, live policy validates.

## 1.4.0 — 2026-12-07

- **Tenants removed.** Old tenant entries are dropped automatically on save. Pool selection: SMTP user's pool → `X-Tenant: <pool name>` header → default pool.
- **Live monitor page** (sidebar → Live monitor): per-IP relayed / delayed / failed counts, delivery %, latest deliveries, auto-refresh (15/30/60s), working date picker (viewer's timezone).
- **Safer deploys:** deploy lock, pre-flight checks (IPs on interface, ports free), staged validation (live config untouched if invalid), restart only when listeners/service settings change, wait-until-listening, automatic rollback on bad start. Deploy tab restart mode: Auto / Always / Never.
- **Log cleanup:** Settings → Log cleanup installs `/etc/cron.d/kumoportal-log-cleanup` (default: keep 3 days).
- **Unique hostname per IP:** IPs → "Assign unique hostnames…" (pattern `mta{n}.<domain>`), duplicate-hostname badge, DNS records dialog; One-user-per-IP wizard and credential export use each IP's own host.
- **Recipient masking is always on** (masked server-side).

## 1.3.0
- **ESP-style SMTP credentials** (like SMTP.com / Mailercloud / SenderBird): 👁 Show / Copy password, Credentials card
  (host, port, encryption, user, password, PHPMailer, .env), per-user **Test** that logs in, sends a test mail and then
  shows the delivery result (delivered / deferred / bounced + the provider's reply), **Reset** and **Reset hidden
  passwords** with a **Deploy now** banner. Passwords are kept encrypted in the portal (key in /var/lib/kumoportal/secret.key);
  KumoMTA still receives salted hashes only.
- SMTP AUTH users may relay (`relay_from_authz`): fixes `550 5.7.1 relaying not permitted` after a successful login.

## 1.2.1
- Fixed empty `relay_hosts` table that broke the 587 listener (placeholder `0.0.0.0/32`).
- Save rejects conflicting listeners (e.g. 0.0.0.0:25 together with 203.0.113.12:25).
- Deploy pre-flight checks (sending IPs exist, listen IP exists, port free); restart recovery (reset-failed + previous policy) with clear KumoMTA error lines.
- Installer always restarts the service and prints the running version; UI warns if the service is older than the page.
- Login test uses the configured listen IP.

## 1.2.0
- **Monitor tab (PowerMTA console style):** accounting log (date/time, IP, from, to, action, report) read from the
  KumoMTA logs, date picker, Yahoo/Gmail/Outlook/Aol/Comcast filters, search, recipient masking, sortable columns;
  PAUSE / RESUME / DELETE / ALL QUEUE DELETE / RESTART / SHOW TOP QUEUES buttons (kcli suspend/bounce + admin API);
  server status, top queues and paused-queue list.
- **Mails per IP** and per sending domain / recipient domain (delivered, deferred, failed, delivery rate).
- **One SMTP user per IP:** creates a single-IP pool and a locked login for every IP; credentials export as
  CSV, MySQL (CREATE TABLE + INSERT ... ON DUPLICATE KEY UPDATE) and a PHPMailer example that reads the table.
- **Auto rDNS:** per-IP EHLO mode Auto/Manual; "Detect rDNS & save" stores PTR + FCrDNS and sets EHLO from PTR;
  runs automatically after Discover / Bulk add; typing an EHLO switches that IP to Manual.
- **Sending domains DNS check:** SPF (which IPs are listed), DKIM (published / matches key), DMARC.
- **Proper test messages:** Message-ID, Date, MIME headers; choose the pool/IP to send the test from.
- PowerMTA-style colours for the tab ribbon.

## 1.1.0
- New **SMTP Users** tab (PowerMTA `<smtp-user>` equivalent): username/password login for apps like PHPMailer
  on port 587 (AUTH PLAIN over STARTTLS), each user mapped to an IP pool, optional `X-Tenant` header override.
- Passwords stored as salted SHA-256 (never sent back to the browser); `init.lua` installed with mode 0640.
- "Test a login" from the server (password not stored in job history).
- One-click Let's Encrypt certificate for the SMTP listener (auto-renew hook restarts kumomta).
- PHPMailer connection snippet in the UI.

## 1.0.2
- Fixed HTTP 501 "Unsupported method ('{}GET')": the server now always reads the full request body,
  so leftover bytes no longer corrupt the next request on a keep-alive connection.

## 1.0.1
- Saves/deletes are sent as POST with `X-HTTP-Method-Override` so proxies that block PUT/DELETE don't break the portal.

## 1.0.0
- Initial release: servers (SSH/local), install KumoMTA, IPs/pools/tenants, DKIM, domains, traffic shaping,
  deploy with validate + auto-rollback + version history, console, jobs, users, audit log.
