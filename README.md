# KumoPortal — PHP version (2.0.0)

A PowerMTA-style web control panel for [KumoMTA](https://kumomta.com), rebuilt with **PHP, HTML, CSS and JavaScript only** (no Python, no Rust, no separate port).

* Opens at **`http(s)://<your-server>/kumoportal/`**. Apache serves it on 80/443, so no `:8090` is needed.
* The no-login live log is served by the same Apache + PHP at **`http(s)://<your-server>/live_logView/`** and **`/live_logView/mainIp=IP1,IP2,…`**.
* Every screen from the 1.4.x portal is here: servers, IPs, pools, SMTP users, domains / DKIM, bounce domains, traffic shaping, listeners and settings, deploy with diff and rollback, console, jobs, live monitor, the PMTA-style live delivery log with a public link, KUMO force restart, config check, port check, Let's Encrypt, and log retention.
* **New in 2.0: the IP tunnel tab.** Put IPs in the box, choose the network device (e.g. `ens3`), then click **Tunnel** (add) or **Detunnel** (remove).

> All IPs and domains in this repository are documentation examples (`203.0.113.x`, `198.51.100.x`, `example.com`).

## Install (Ubuntu 22.04 / 24.04, Debian 12, Rocky Linux / AlmaLinux 8 and 9)

```bash
git clone -b php-ported-version https://github.com/somaprakash/kumoMTA-portal.git
cd kumoMTA-portal
sudo bash install.sh
```

The installer **detects the OS** and does the following:

| | Ubuntu / Debian | Rocky / AlmaLinux 8–9 |
|---|---|---|
| Web server | `apache2` + mod_php | `httpd` + `php-fpm` (PHP module stream switched to 8.3/8.2/8.1) |
| Web user | `www-data` | `apache` |
| Firewall | ufw (if active) | firewalld (if active) |
| Extra | | SELinux labels for `/opt/kumoportal`, `/var/lib/kumoportal`, `/var/log/kumomta` |

1. Installs Apache, PHP 8.1+, `zstd`, `acl`, cron, `openssh` and `openssl`.
2. Copies the app to `/opt/kumoportal`. Only `/opt/kumoportal/public` is reachable from the web.
3. Uses the data folder `/var/lib/kumoportal`, owned by `www-data`. This is the **same database the 1.x Python portal used**, so your servers, users, SMTP passwords and versions carry over. The old `kumoportal` Python service is stopped and disabled.
4. Starts `kumoportal-worker.service`. This is a small PHP program running as root that executes the portal's jobs (deploy, restarts, IP tunnel, and so on).
5. Enables the Apache config `/etc/apache2/conf-available/kumoportal.conf`, with `Alias /kumoportal` and `Alias /live_logView`.
6. Gives Apache (`www-data`) read-only access to `/var/log/kumomta` and `sources.toml` with `setfacl`, so live_logView can read the logs. Run `install.sh` again if KumoMTA is installed later.

It prints the first admin password and the portal's SSH public key at the end.

* 7. Installs the **maintenance cron jobs** (see below).

Forgot the admin password? Run `sudo bash install.sh --reset-admin-password`.
* Upgrade: `git pull && sudo bash install.sh`.

## How it works

```
browser ──HTTPS──> Apache + PHP (www-data)  /opt/kumoportal/public/index.php
                     │  SQLite  /var/lib/kumoportal/portal.db
                     │  writes job scripts to /var/lib/kumoportal/agent/queue/<id>.sh
                     ▼
               kumoportal-worker (root, PHP CLI)  runs the job, streams output to agent/out/<id>.log
                     │
                     ├─ local server: runs the commands here
                     └─ remote server: ssh root@server (key /var/lib/kumoportal/ssh/id_ed25519)
```

* The worker only accepts job files owned by the web user, and job ids must be numbers.
* PHP never runs as root inside Apache.
* System commands (`systemctl`, `ip`, `openssl`, `certbot`, `kumod`) are still run as shell commands. The portal generates those small scripts. They are shown in each job.
* Helpers that run on the KumoMTA server (log reader, SMTP tests, suspension resume) are PHP files. The install step on a server adds `php-cli` and `zstd`.

| Path | What |
|---|---|
| `public/` | the web root: `index.php` (API + routing), `index.html`, `app.js`, `style.css`, `live.html`, `live.js` |
| `src/` | `Api.php` routes, `Generator.php` KumoMTA policy files, `Scripts.php` server scripts, `Jobs.php`, `Store.php` (SQLite), `SecretBox.php`, `Net.php` (DNS), `Diff.php` |
| `remote/` | PHP helpers shipped to the KumoMTA server inside jobs |
| `worker/` | the root worker and its systemd unit |
| `bin/kumoportal.php` | `init`, `reset-admin <password>` |
| `tests/run.php` | self-test: `php tests/run.php` |
| `live_logView/` | the separate no-login log viewer (`/live_logView/mainIp=IP1,IP2`) |

## IP tunnel / detunnel

Go to **Server → IP tunnel**.

* **IPs box:** one per line, or separated by commas or spaces.
  * Ranges such as `203.0.113.10-20` work.
  * `/prefix` is optional. The default is `/32` (IPv4) or `/128` (IPv6).
  * Up to 256 IPs at a time.
* **Network device:** the list comes from the server (`ip link`). The device that holds the main IP is selected first.
* **Tunnel:** runs `ip addr add <ip> dev <device>` for each IP. IPs that are already present are skipped.
* **Detunnel:** runs `ip addr del` for each IP.
  * The server's **main IP and the SSH IP are always refused**, so you cannot cut yourself off.
  * You get a warning if an IP is still a KumoMTA sending IP. Untick it in the IPs tab and Deploy.
* **After a reboot:** tunnelled IPs are written to `/etc/kumoportal/tunnel-ips.conf` (`<device> <ip>/<prefix>` per line). The `kumoportal-ips.service` boot service puts them back before KumoMTA starts. Netplan is never edited.
* The device table shows each IP with tags: `main`, `ssh`, `sending`, `kept`. Click an IP to put it in the box.

Your hosting provider must route the IPs to the server. Then use **IPs → Discover IPs**, tick them, and **Deploy**.

## Firewall (one click)

Go to **Server → Firewall**. The tab shows whether ufw or firewalld is active, the current rules, and the ports this server needs:

* SSH: detected on the server, always opened first, so you can't lock yourself out.
* The SMTP listener ports from your config (25, 587, …).
* 80 and 443 for the portal and Let's Encrypt.

Untick anything you don't want, add extra ports if needed (`2525, 53/udp`), and click **Set up firewall**. All rules are added at once, other incoming traffic is blocked, and the firewall is turned on (ufw is installed if missing; firewalld is used if it is already running). The KumoMTA API on port 8000 and TSA on port 8008 stay closed to the outside.

## Automatic fixes on Deploy

* **TLS key not readable:** if SMTP Users still points at `/etc/letsencrypt/live/<domain>/…`, Deploy does three things:
  * copies the certificate to `/opt/kumomta/etc/tls/<domain>.crt/.key`, owned by kumod;
  * switches the paths in the portal;
  * adds a renewal hook so the copy stays fresh.
* **Wide relay range:** a `relay_hosts` entry such as `x.x.x.0/24` shows a WARNING in Deploy and Config check. Every machine in that range could relay through the server, so use single IPs (/32).

## Maintenance cron jobs (installed automatically)

`install.sh` puts three scripts in `/usr/local/sbin` and the schedule in `/etc/cron.d/kumoportal-maintenance`. Everything is logged to `/var/log/kp-maintenance.log`.

| Script | When | What it does |
|---|---|---|
| `kp-watchdog.sh` | every 2 min | <ul><li>Starts Apache/httpd, php-fpm, kumomta, TSA or the worker if one is down.</li><li>Restarts Apache if it stops answering (no answer or 5xx).</li><li>Re-opens 80/443 if the firewall is on but they are closed.</li></ul> |
| `kp-logclean.sh` | hourly | Deletes logs older than 48 h: KumoMTA delivery logs, rotated Apache and system logs, and the journal. The live log file is never touched. |
| `kp-safe-restart.sh` | daily 22:40 server time (04:10 IST if the server is UTC) | <ul><li>Restarts KumoMTA **only if its config validates**. Queued mail stays in the spool.</li><li>Reloads Apache and php-fpm gracefully, and restarts the worker.</li></ul> |

The watchdog and the safe restart skip their work while a portal Deploy is running. Change the times in `/etc/cron.d/kumoportal-maintenance`.

## Public live log link

**Live monitor → Public link** creates `https://<server>/kumoportal/live_logView?key=…`. This is a read-only page with no login, PowerMTA-style categories and masked recipients. Regenerate or disable it at any time.

## Notes

* **HTTPS for the portal:** install a certificate for Apache, e.g. `certbot --apache -d portal.example.com`.
* **Let's Encrypt for SMTP (button in SMTP Users):** briefly stops Apache while certbot runs in standalone mode, then starts it again. Certificates are copied to `/opt/kumomta/etc/tls/` so `kumod` can read them.
* **Requirements:** Ubuntu 22.04+/Debian 12 or Rocky/Alma/RHEL 8–9, PHP ≥ 8.1 with `pdo_sqlite`, `openssl`, `mbstring`. The installer handles this.

## Fixes applied

See **[docs/FIXES.md](docs/FIXES.md)** for each problem found on a live server (TLS key permission, open relay range, port 80 for Let's Encrypt, portal port, firewall) and how the portal fixes it now.

## Credits

See [CREDITS.md](CREDITS.md). Warm-up guide: [docs/WARMUP.md](docs/WARMUP.md).
