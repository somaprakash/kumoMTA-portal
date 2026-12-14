# Version history: what changed, why, and how to use it

This page explains every KumoPortal version in plain words: the **problem** it solved, **what changed** and **how to use** the new parts. The short technical list is in [CHANGELOG.md](../CHANGELOG.md). In Git, each version is a commit with a tag (`v1.1.0` … `v1.4.4`), so you can see the exact code of any version:

```bash
git tag                      # list all versions
git show v1.3.0 --stat       # what changed in 1.3.0
git diff v1.4.0 v1.4.4       # everything that changed between two versions
git checkout v1.2.1          # look at (or run) an old version
```

| Version | Date | Theme |
|---|---|---|
| 1.0.0 – 1.0.2 | Dec 2026 (first week) | First release: servers, IPs, pools, DKIM, shaping, safe deploy |
| 1.1.0 | 5 Dec 2026 | SMTP users (username/password login, like PowerMTA `<smtp-user>`) |
| 1.2.0 | 5 Dec 2026 | PowerMTA-style Monitor, one user per IP, auto rDNS, DNS check |
| 1.2.1 | 6 Dec 2026 | Deploy fixes: listener conflicts, pre-flight checks, restart recovery |
| 1.3.0 | 6 Dec 2026 | ESP-style credentials (view / copy / test / reset), login relay fix |
| 1.4.0 | 7 Dec 2026 | Tenants removed, Live monitor, log cleanup cron, unique hostnames |
| 1.4.1 | 7 Dec 2026 | KUMO Force restart, Config check |
| 1.4.2 | 7 Dec 2026 | Ports & IPs card with "Test all ports" |
| 1.4.3 | 7 Dec 2026 | PMTA-style queue tables, Domains page, EHLO/rDNS hidden from stats |
| 1.4.4 | 7 Dec 2026 | Import an existing DKIM key, Security check, full documentation |
| 1.4.5 | 15 Dec 2026 | Public read-only log link (`/live_logView`) without login |

---

## 1.0.0: first release

**The goal:** manage KumoMTA from a browser the way PowerMTA admins are used to, instead of hand-editing Lua and TOML files.

**What it does:**

* **Servers:** add a KumoMTA server, either the machine the portal runs on (*local*) or another one over SSH, and test the connection.
* **Install KumoMTA** from the official repository with one click.
* **IPs** (PowerMTA *virtual-mta*), **Pools** (*virtual-mta-pool*), **DKIM** keys, **Bounce domains**, **Traffic shaping** (PowerMTA `<domain>` limits).
* **Deploy:** the portal turns your settings into `init.lua` + 5 TOML files. It validates them with `kumod --validate`, backs up the old files, restarts, and **rolls back automatically** if KumoMTA does not come up. Every deploy is kept as a version you can roll back to.
* **Console**, **Job history**, portal **users** (admin / viewer) and an **audit log**.

**1.0.1:** saving and deleting are sent as POST with `X-HTTP-Method-Override`. Some proxies block PUT/DELETE, and this kept the portal working behind them.

**1.0.2:** fixed the error `HTTP 501 Unsupported method ('{}GET')`. The server did not always read the whole request body, so leftover bytes corrupted the next request on the same connection. The server now always reads the full body.

## 1.1.0: SMTP users

**The problem:** applications such as PHPMailer need a **username and password** to send through the server, the way PowerMTA `<smtp-user>` works. KumoMTA has no such screen.

**What changed:**

* New **SMTP Users** tab. Each user has a password and is tied to an IP **pool**, so the login decides which IP the mail leaves from.
* KumoMTA checks the login with **AUTH PLAIN after STARTTLS**. Passwords are stored as **salted SHA-256 hashes**, and `init.lua` is installed with mode 0640, so other users on the server cannot read it.
* A **Test a login** button checks a user from the server itself. The password is not saved in the job history.
* **Get certificate:** a Let's Encrypt TLS certificate with one click, renewed automatically.
* A PHPMailer example in the UI.

**How to use:** SMTP Users → enable SMTP AUTH → add a user, choose a pool → Save → Deploy. Then set your application to port 587, STARTTLS, AUTH PLAIN.

## 1.2.0: PowerMTA-style Monitor and one user per IP

**The problem:** there was no way to see what happened to each email, and creating one login for each of many IPs was slow.

**What changed:**

* **Monitor tab**, built like the PowerMTA console:
  * **Dashboard:** the accounting log, read from KumoMTA's logs. It shows time, IP, from, to, result and the remote server's reply, with provider filters (Gmail, Yahoo, Outlook, AOL, Comcast), search and recipient masking.
  * Ribbon buttons **PAUSE / RESUME / DELETE / ALL QUEUE DELETE / RESTART / SHOW TOP QUEUES**.
  * **Mails per IP** and per domain: delivered, deferred, failed and delivery rate.
* **⚡ One user per IP:** for every IP, creates a pool that contains only that IP, plus a login locked to it. Credentials export as CSV, MySQL and PHPMailer.
* **Auto rDNS:** each IP's EHLO can follow its PTR (reverse DNS) record automatically.
* **DNS check** for sending domains: SPF (which IPs are listed), DKIM (published and matches the key) and DMARC.
* **Proper test messages** with Message-ID, Date and MIME headers. You choose which IP sends the test.

## 1.2.1: deploy fixes

**The problem:** after enabling SMTP AUTH on port 587, KumoMTA refused the config, or it validated but then failed to start ("address already in use" / "start request repeated too quickly").

**What changed:**

* `relay_hosts = { }` is fixed. Lua reads an empty table as a *map*, so KumoMTA rejected the 587 listener. The portal now writes a placeholder `0.0.0.0/32` that never matches a real client.
* **Save refuses conflicting listeners.** For example, `0.0.0.0:25` together with `203.0.113.12:25` fails to start in KumoMTA, so the portal now explains the conflict instead of saving it.
* **Pre-flight checks** before a deploy:
  * every sending IP is on the server;
  * every listen IP is on the server;
  * the port is not used by another program.

  If anything fails, nothing is changed.
* **Restart recovery:** the deploy runs `reset-failed`, shows the real KumoMTA error lines, and if the new policy will not start, it starts the previous one again.
* The installer **always restarts** the portal service and prints the running version. The UI warns when the page and the service versions differ.
* **Test a login** connects to the configured listen IP instead of always using 127.0.0.1.

## 1.3.0: ESP-style credentials and the relay fix

**The problem:** a password was shown only once. If you missed it, you had to reset the user. Testing a login also did not show whether the mail was actually delivered.

**What changed:**

* Passwords are now kept **encrypted** in the portal, with the key in `/var/lib/kumoportal/secret.key`. You can **Show / Copy** them later, like SMTP.com, Mailercloud or SenderBird. KumoMTA itself still only receives salted hashes.
* A **Credentials** card shows host, port, encryption, username and password, with PHPMailer and `.env` snippets.
* **Test** logs in, sends a test mail and shows the delivery result together with the provider's reply.
* **Reset** a single user, or reset every hidden password at once, with a *Deploy now* banner.
* **Login + relay fix:** in KumoMTA, a successful AUTH did not allow relaying by itself, which gave `550 5.7.1 relaying not permitted` even with the right password. The portal now writes `relay_from_authz` for the SMTP users, so logged-in users may relay and nobody else can.

## 1.4.0: simpler routing, Live monitor, log cleanup, unique hostnames

**The problems:**

* Tenants confused people and duplicated pools.
* There was no simple live view per IP.
* Logs filled the disk.
* Every IP had the same hostname.
* Config changes sometimes failed when applied twice in a row.

**What changed:**

* **Tenants removed.** A message now picks its pool in this order:
  1. the **SMTP user's** pool;
  2. the header `X-Tenant: <pool name>`;
  3. the **default pool**.

  Old tenant entries are dropped automatically on save.
* **Live monitor page** (sidebar): relayed / delayed / failed counts per IP, auto refresh every 15, 30 or 60 seconds, and a date picker that works in your timezone.
* **Safer deploys:**
  * a lock, so only one deploy runs at a time;
  * new files are validated in a **staging folder**, so the live config is untouched if they are invalid;
  * **restart only when listeners change** (otherwise KumoMTA reloads by itself);
  * the deploy waits until KumoMTA is really listening;
  * automatic rollback.

  Restart mode can be Auto, Always or Never.
* **Log cleanup cron:** keeps N days of logs (default 3) and deletes policy backups older than 30 days.
* **Unique hostname per IP:** the *Assign unique hostnames…* dialog (`mta1`, `mta2`, …) shows the DNS records to create. The credentials export then uses each IP's own host.
* **Recipient masking is always on**, done on the server side.

## 1.4.1: when KumoMTA is stuck

* **KUMO Force restart** (sidebar), for when `systemctl restart` hangs or the service shows *failed*:
  1. stops a hung deploy;
  2. cancels stuck systemd jobs;
  3. kills kumod (queued mail is safe in the spool);
  4. clears the failure counter;
  5. validates the policy, and if it is broken, restores the newest backup that works;
  6. starts KumoMTA and waits until it is listening.
* **Config check** (sidebar, read-only) checks that:
  * the policy files are present and identical to the portal;
  * the DKIM keys and TLS certificate exist;
  * the IPs are on the interface;
  * every port is listening;
  * the policy validates.

## 1.4.2: Ports & IPs

* An **Overview** card shows each port and the address it listens on, who may send through it, the TLS certificate and the firewall state.
* **Test all ports:** from the server, logs in as every SMTP user on every port (STARTTLS → AUTH → MAIL/RCPT → reset, **no email sent**) and shows an **IP × port matrix** with ✓ or the step that failed. It also warns if any IP relays **without** a login (open relay).

## 1.4.3: PMTA-style queues, Domains page, privacy

* Ports **25 and 587 always appear** in Ports & IPs, with an *Enable port* button when they are off.
* **Monitoring:** `kcli queue-summary` is shown as two tables instead of raw text.
  * *Ready queues / connections* with columns **D**elivered, **T**emp failed, **C**onnections and **Q**ueued, plus totals.
  * *Scheduled queues*: recipient domain, pool, campaign and number of messages.
  * A legend gives the full names, and *Raw output* shows the original text.
* **Privacy:** EHLO and rDNS names were removed from IP & Domain stats and from the Live monitor, so screenshots do not reveal your hostnames.
* **Domains page** (sidebar):
  * how many domains are added;
  * mail sent per domain on a chosen day;
  * which domains send **without** DKIM;
  * the *Add a new domain* form right below.

## 1.4.4: existing DKIM keys, security check, documentation

* **Import existing key…** (Domains): paste the DKIM **private key** of a domain that already sends from somewhere else (PowerMTA, another server, an ESP).
  * The portal checks the key with openssl and detects RSA or Ed25519.
  * It installs the key as `/opt/kumomta/etc/dkim/<domain>/<selector>.key` (owner kumod, mode 600) and backs up any different old key.
  * It shows the matching DNS record. The key is **never stored** in the portal database or the job history.
* **Security check** (Console, or `sudo bash /opt/kumoportal/kumoportal/remote/security-check.sh`):
  * pending security updates;
  * OpenSSH version against the known CVEs (CVE-2024-6387 *regreSSHion*, CVE-2025-26465/26466);
  * SSH password and root login settings, fail2ban and firewall;
  * services that listen publicly (KumoMTA API 8000, MySQL);
  * open-relay settings;
  * DKIM key and portal file permissions.
* **Documentation:** a detailed user guide, a how-it-works explanation, server requirements and limits, security hardening, cron jobs, IP warm-up, a developer guide, version history, credits and one combined PDF.
* **Git history** now has one commit and one tag per version.

## 1.4.5: public log link without login

**The problem:** some people need to watch the delivery log (a client, a team member), but they should not get a portal login, and a link like `https://server:8090/#/live/1` always asks for one.

**What changed:**

* **Live monitor → 🔗 Public link → Create public link** makes a secret link: `https://<portal>/live_logView?key=<random 32 characters>`.
* The page shows only:
  * totals (received / relayed / delayed / failed / rate);
  * the **per-IP** table;
  * the **latest deliveries**, with recipients masked.

  It also has auto refresh, a date picker and a provider filter.
* It shows **nothing else**: no settings, passwords, source names, hostnames, queue actions or other servers. It cannot change anything.
* **Regenerate** gives a new key, and the old link stops working at once. **Switch off** disables it.
* However many people watch, the server reads the logs at most once every 20 seconds.
* Behind Apache or nginx on port 443, the link has no port (see the user guide, section 14).
