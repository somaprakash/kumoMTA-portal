# How it all works (plain explanation)

This page explains what really happens between your application, KumoPortal, KumoMTA and Gmail/Yahoo. You do not need it to click through the portal, but it makes every error message easy to understand.

## 1. The three programs

| Program | What it is | Where |
|---|---|---|
| **KumoMTA** (`kumod`) | the mail server. It accepts mail, queues it, signs it with DKIM and delivers it to Gmail, Yahoo and others | systemd service `kumomta`, config in `/opt/kumomta/etc/policy/` |
| **KumoPortal** | the web panel. It **writes KumoMTA's config files** for you and runs commands on the server | systemd service `kumoportal`, port 8090, data in `/var/lib/kumoportal` |
| **Your application** | PHPMailer, your bulk sender, a CRM… It **logs in** to KumoMTA and hands over mail | anywhere |

KumoPortal never sends mail itself. It only configures and watches KumoMTA.

## 2. Save vs Deploy

* **Save** stores your settings in the portal's database (SQLite). KumoMTA does not know about them yet.
* **Deploy** turns the settings into six files and installs them:

| File | Contents |
|---|---|
| `init.lua` | the main program: listeners (ports), SMTP logins, routing (which pool a message uses), DKIM signing, logging |
| `sources.toml` | sending IPs (with their EHLO hostname) and pools |
| `queues.toml` | default pool, retry times, one internal route per pool |
| `dkim_data.toml` | which domain is signed with which key and selector |
| `listener_domains.toml` | bounce domains, and "logged-in users may relay" |
| `shaping.toml` | speed limits per destination and per IP (warm-up) |

Before installing anything, the deploy validates the new files in a separate folder. If they are wrong, the live config is not touched. If KumoMTA does not come up after a restart, the old files are put back automatically.

## 3. The journey of one email

```
Your app ──(1) connect :587──> KumoMTA
         ──(2) EHLO ─────────>
         <── 250 STARTTLS ────
         ──(3) STARTTLS ─────>  (connection is now encrypted)
         ──(4) EHLO again ───>
         <── 250 AUTH PLAIN ──  (login is only offered AFTER TLS)
         ──(5) AUTH PLAIN user/password ─> 235 OK
         ──(6) MAIL FROM / RCPT TO ──────> 250 OK  (relay allowed because you logged in)
         ──(7) DATA (the message) ───────> 250 queued
KumoMTA: (8) pick the pool → pick the IP in the pool → DKIM-sign → queue for gmail.com
         (9) connect FROM that IP to gmail-smtp-in.l.google.com:25, EHLO with that IP's hostname
         (10) Gmail answers 250 (Delivered), 4xx (Temp failed → retry later) or 5xx (Bounce)
         (11) the result is written to /var/log/kumomta → shown in Monitor / Live monitor
```

What goes wrong at each step:

| Step | Error you see | Meaning / fix |
|---|---|---|
| 1 | connection refused / timeout | port closed: run `ufw allow 587/tcp`, or KumoMTA is not running (use Force restart) |
| 3 | certificate untrusted | the client checks the certificate: connect with the **hostname**, not the IP, and use Get certificate |
| 5 | AUTH not offered / `550 relaying not permitted` | the client skipped STARTTLS or authentication: set Encryption = STARTTLS and turn auth on |
| 5 | `535 authentication failed` | wrong password: copy it again from Credentials |
| 9 | stays in queue (T column grows) | the destination is slowing you down (warm-up, reputation) or outbound port 25 is blocked by your provider |
| 10 | `421 4.7.x` | rate limited: lower the shaping limits for that IP |
| 10 | `550 5.7.1` / `554` | blocked: check blacklists, SPF/DKIM/DMARC and content |

## 4. Which IP does a message use?

```
Did the client log in?
 ├─ yes → use THAT USER's pool
 │        (if the user has "header override" and the mail has  X-Tenant: <pool>, use that pool instead)
 └─ no  → does the mail have  X-Tenant: <pool name> ?
          ├─ yes → that pool
          └─ no  → the default pool
Inside the pool → KumoMTA picks an IP by weight (weight 3 gets ~3× the traffic of weight 1)
```

With **one user per IP**, each user's pool contains exactly one IP. Your application chooses the sending IP simply by logging in with the right user.

## 5. Why each IP needs its own hostname, A record and PTR

Gmail and Yahoo check that the connecting IP has a PTR (reverse DNS) record, that this name points back to the same IP (forward-confirmed, "FCrDNS"), and that the EHLO name matches. If ten IPs all say `smtp.example.com`, the check fails for nine of them. That is why the portal offers **Assign unique hostnames** (`mta1`, `mta2`, …):

```
203.0.113.10  ──PTR──>  mta1.example.com  ──A──>  203.0.113.10   ✓  and EHLO mta1.example.com
```

## 6. SPF, DKIM and DMARC in one minute

| Record | Question it answers | Set in |
|---|---|---|
| **SPF** (TXT on the domain) | "Which IPs may send for example.com?" List every sending IP | your DNS |
| **DKIM** (TXT on `<selector>._domainkey.<domain>`) | "Is this message really from example.com and unchanged?" KumoMTA signs with the private key, and the receiver checks with the public key in DNS | portal **Domains** (key) + your DNS (public key) |
| **DMARC** (TXT on `_dmarc.<domain>`) | "What should the receiver do if SPF/DKIM fail, and where should reports go?" | your DNS |

The **private key** stays on the server (`/opt/kumomta/etc/dkim/<domain>/<selector>.key`). Only the **public key** goes in DNS. When you move a domain from another MTA, import the same private key, so the DNS record you already have keeps working.

## 7. Queues, retries and bounces

* Every destination domain (and pool, and campaign) has its own **queue**.
* **Temp failed (4xx):** the message waits and is retried (every 20 minutes at first, then less often, for up to 3 days by default).
* **Bounce (5xx):** the message is dropped and logged as failed.
* **PAUSE** holds a queue without losing mail. **DELETE** bounces the queued mail on purpose.

## 8. Where things are stored

| What | Where | In Git? |
|---|---|---|
| Portal settings, users, servers, job history, audit | `/var/lib/kumoportal/*.db` (SQLite) | no |
| Encryption key for viewable SMTP passwords | `/var/lib/kumoportal/secret.key` | **never** |
| KumoMTA config (generated) | `/opt/kumomta/etc/policy/` | no (generated) |
| DKIM private keys | `/opt/kumomta/etc/dkim/` | **never** |
| Queued mail | `/var/spool/kumomta/` | no |
| Delivery logs | `/var/log/kumomta/` (cleaned nightly) | no |
| Portal code | `/opt/kumoportal/` | yes (this repository) |
