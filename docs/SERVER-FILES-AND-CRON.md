# What KumoPortal installs on the server

This page lists every cron job, scheduled timer, service, file and folder that KumoPortal creates or uses, so an admin always knows what is running on the box.

## Which cron jobs to run (short answer)

| # | Cron / timer | Needed? | How it gets there |
|---|---|---|---|
| 1 | **Log cleanup** (`/etc/cron.d/kumoportal-log-cleanup`) | **Required.** Without it, `/var/log/kumomta` grows until the disk is full | Portal → Listeners & settings → **Log cleanup → Apply on server** (or paste the file below) |
| 2 | **Certificate renewal** (`certbot.timer`) | Required if you use Let's Encrypt | installed automatically by **Get certificate**. Do **not** add a second certbot cron |
| 3 | **Security updates** (`apt-daily-upgrade.timer`, unattended-upgrades) | **Strongly recommended** | `apt install unattended-upgrades && dpkg-reconfigure -plow unattended-upgrades` |
| 4 | **Daily backup** of portal data and keys | **Recommended** | paste `/etc/cron.d/kumoportal-extra` below |
| 5 | **Weekly security check** report | Recommended | same file below |

Nothing else is needed. KumoMTA retries, TSA shaping and the portal's own job cleanup (30 days) run by themselves.

### Copy-paste: `/etc/cron.d/kumoportal-extra` (items 4 and 5)

```cron
# KumoPortal extras: daily backup (kept 14 days) + weekly security report
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
# 02:40 every day: back up portal data, policy, DKIM keys and TLS certificates
40 2 * * * root mkdir -p /root/kumo-backups && tar -czf /root/kumo-backups/kumo-$(date +\%F).tar.gz /var/lib/kumoportal /opt/kumomta/etc/policy /opt/kumomta/etc/dkim /opt/kumomta/etc/tls 2>/dev/null; find /root/kumo-backups -name 'kumo-*.tar.gz' -mtime +14 -delete
# 06:10 every Monday: security check, report in /var/log/kumoportal-security.log
10 6 * * 1 root bash /opt/kumoportal/kumoportal/remote/security-check.sh > /var/log/kumoportal-security.log 2>&1
```

```bash
sudo nano /etc/cron.d/kumoportal-extra      # paste the block above
sudo chmod 644 /etc/cron.d/kumoportal-extra
ls /etc/cron.d/                              # kumoportal-log-cleanup  kumoportal-extra  (+ system files)
```

In cron files, `%` must be written as `\%`, as shown above. Copy the backups **off the server** too (another server or cloud storage), because a backup on the same disk does not survive a dead disk.

## Cron jobs and timers (details)

| # | What | Where | Schedule | Created by |
|---|---|---|---|---|
| 1 | Delete old KumoMTA delivery logs | `/etc/cron.d/kumoportal-log-cleanup` | daily 03:17 | **Listeners & settings → Log cleanup → Apply on server** |
| 2 | Delete old policy backups (older than 30 days) | same file, same line | daily 03:17 | same |
| 3 | Renew the Let's Encrypt certificate | `certbot.timer` (systemd), installed by the certbot package | twice a day (certbot only renews when < 30 days left) | **SMTP Users → Get certificate** |
| 4 | Copy the renewed certificate to KumoMTA and restart it | `/etc/letsencrypt/renewal-hooks/deploy/kumomta.sh` | runs only after a successful renewal | same |

The portal never edits `root`'s personal crontab (`crontab -e`). Everything goes in `/etc/cron.d/` or systemd, so it is easy to find and remove.

### 1–2. Log cleanup: `/etc/cron.d/kumoportal-log-cleanup`

Contents with the default of **3 days**:

```cron
# Managed by KumoPortal: keep 3 day(s) of KumoMTA delivery logs. Runs daily at 03:17.
SHELL=/bin/bash
PATH=/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root find /var/log/kumomta -type f -mtime +2 -delete >/dev/null 2>&1; find /opt/kumomta/etc/policy-backups -mindepth 1 -maxdepth 1 -mtime +30 -exec rm -rf {} + >/dev/null 2>&1
```

* `-mtime +2` deletes files older than 3 days. For *N* days the portal writes `+(N-1)`.
* Setting the days to `0` in the portal deletes this file. Logging itself keeps working.
* **Manual install without the portal:** save the block above as `/etc/cron.d/kumoportal-log-cleanup` with `chmod 644`.
* Check: `cat /etc/cron.d/kumoportal-log-cleanup` and `grep CRON /var/log/syslog | tail`.

### 3–4. Certificate renewal

```bash
systemctl list-timers certbot.timer           # when the next renewal check runs
certbot renew --dry-run                        # test renewal
cat /etc/letsencrypt/renewal-hooks/deploy/kumomta.sh
```

The hook copies `fullchain.pem` and `privkey.pem` into KumoMTA's TLS folder, makes them readable only by `kumod`, and restarts `kumomta`.

## Services

| Service | Purpose | Port(s) |
|---|---|---|
| `kumoportal` | the web panel (`/etc/systemd/system/kumoportal.service`) | 8090 (HTTPS) |
| `kumomta` | the MTA (installed from the official KumoMTA repo) | 25, 587, …, and 8000 (HTTP API, localhost only) |
| `kumo-tsa-daemon` | traffic shaping automation (optional) | 8008 (localhost) |

## Files and folders

| Path | What | Notes |
|---|---|---|
| `/opt/kumoportal/` | portal code | replaced on every install or update |
| `/var/lib/kumoportal/` | portal data: SQLite DB, `secret.key`, SSH key, TLS cert, first admin password | **back this up**. It is never in Git |
| `/etc/sudoers.d/kumoportal` | lets the portal run bash as root (only with `LOCAL_SUDO=1`) | remove it to revoke local control |
| `/opt/kumomta/etc/policy/` | generated `init.lua` + 5 TOML files | overwritten by every deploy |
| `/opt/kumomta/etc/policy-backups/` | the policy before each deploy | last 20 kept; the cron removes ones older than 30 days |
| `/opt/kumomta/etc/policy-staging/` | temporary validation folder | removed automatically |
| `/opt/kumomta/etc/policy-broken-<time>/` | a broken policy saved by *Force restart* | safe to delete after review |
| `/opt/kumomta/etc/dkim/<domain>/<selector>.key` | DKIM private keys | owner `kumod`, mode 600 |
| `/opt/kumomta/etc/tls/` | TLS certificate and key used by the SMTP listeners | |
| `/var/log/kumomta/` | delivery logs (zstd JSON, one file per segment) | cleaned by cron #1 |
| `/var/spool/kumomta/` | queued messages | **never delete while mail is queued** |
| `/run/kumoportal-deploy.lock` | deploy lock | released automatically |

## Backup in one command

```bash
tar -czf kumoportal-backup-$(date +%F).tar.gz /var/lib/kumoportal /opt/kumomta/etc/policy /opt/kumomta/etc/dkim /opt/kumomta/etc/tls
```
