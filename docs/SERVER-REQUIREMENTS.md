# Server requirements and limitations

## 1. Hardware

KumoMTA's own guidance is: **at least 4 CPU cores, 4 GB RAM and 20 GB of storage** at a minimum. For medium volume it suggests **4 vCPU, 16 GB RAM and fast local storage (up to 1 TB)**. Low-volume setups can run on 1 CPU and 2 GB RAM. ([KumoMTA hardware](https://docs.kumomta.com/userguide/installation/hardware/), [server environment](https://docs.kumomta.com/tutorial/server_environment/))

The portal itself is very light: one Python process with about 50–80 MB of RAM and almost no CPU.

| Size | CPU | RAM | Disk (SSD/NVMe, local) | Rough volume* | Notes |
|---|---|---|---|---|---|
| Test / tiny | 1–2 vCPU | 2–4 GB | 20–40 GB | < 50k mails/day | works, but `kumod` warns "fewer than 4 cores". Fine for warm-up and tests |
| **Small production** | **4 vCPU** | **8 GB** | **80–160 GB** | 100k – 500k/day | the recommended starting point |
| Medium | 4–8 vCPU | 16 GB | 250 GB – 1 TB | 0.5 – 2 M/day | KumoMTA's reference medium setup |
| Large | 8–16+ vCPU | 32 GB+ | 1 TB+ NVMe, spool and logs on separate disks | millions/hour | spread over several MTAs |

\* Real throughput depends far more on **IP reputation and provider limits** (Gmail, Yahoo, Outlook) than on hardware. A new IP can send only a few hundred mails a day at first (see [WARMUP.md](WARMUP.md)).

Disk use:

* **Spool** (`/var/spool/kumomta`): about message size × queued messages. With 1 million queued mails of 50 KB, that is about 50 GB.
* **Logs** (`/var/log/kumomta`): roughly 0.5–1 KB per message per event, compressed. The nightly log cleanup keeps this small.
* Keep at least **20% free disk space**. A full spool stops mail from being accepted.

## 2. Operating system and software

| Item | Supported / required |
|---|---|
| OS | Ubuntu **22.04** or **24.04** LTS (recommended), 20.04, Rocky / Alma / RHEL 8–9, Amazon Linux 2023 |
| Python | 3.8+ (standard library only) |
| Tools | `openssl`, `zstd` (log reading), `ssh` (remote servers), `certbot` (installed automatically for Let's Encrypt) |
| Time | NTP sync on (`timedatectl`), because TLS, DKIM and logs need the correct time |
| Hostname | the server's hostname should be an FQDN with A and PTR records |

## 3. Network and IPs

| Requirement | Why |
|---|---|
| **Outbound TCP 25 open** | delivering to Gmail, Yahoo and others. Many clouds (AWS, GCP, Azure, some VPS providers) block it by default, so ask the provider to open it |
| Inbound 25 | bounces / feedback loops and port-25 clients (optional) |
| Inbound 587 (or 2525) | applications logging in with SMTP users |
| Inbound 8090 | the portal. **Allow only your own IP** |
| Inbound 80 | only while requesting or renewing the Let's Encrypt certificate |
| Each sending IP | **configured on the network interface** (netplan), with its own **hostname**, an **A record** and a **PTR (rDNS)** record that match |
| Clean IPs | check every IP on blacklists (Spamhaus, Barracuda, …) before use |

## 4. Limitations you should know

### KumoMTA / protocol

* **AUTH PLAIN over STARTTLS only.** AUTH LOGIN and CRAM-MD5 are not offered. .NET `System.Net.Mail.SmtpClient` cannot log in (it needs AUTH LOGIN), so use MailKit or PHPMailer instead.
* **No AUTH without TLS.** A client must run STARTTLS first, otherwise you get `550 relaying not permitted`.
* **No implicit TLS on 465.** Use 587 or 2525 with STARTTLS.
* KumoMTA is a **sending** MTA. It does not store mailboxes, so there is no IMAP or POP3.

### KumoPortal

* **One portal user per browser session.** Two admins editing the same server at once overwrite each other's unsaved changes (last save wins).
* Adding an IP in the portal **does not** add it to the network card. Configure it in netplan first.
* The **Monitor** reads the log files of the chosen day. On a very busy day (millions of lines), loading takes longer. The *limit* setting keeps the table small, and the totals always count the whole day.
* Recipient addresses are **always masked** in the UI. The full address exists only in the raw logs on the server.
* Log cleanup keeps **N days** (default 3). Older delivery details are gone, so export or ship the logs elsewhere if you need a longer history.
* The portal is **not built for the public internet**. Keep port 8090 behind a firewall or VPN (see [SECURITY.md](SECURITY.md)).
* Remote servers need **SSH key** access (no SSH passwords) as root or as a user with passwordless sudo.
* SQLite is the portal's database. It is fine for one portal with a handful of admins, but it is not a multi-node setup.

### Deliverability (not a software limit, but the most common one)

* New IPs must be **warmed up** over 4–6 weeks.
* Gmail and Yahoo require **SPF + DKIM + DMARC**, a **one-click unsubscribe** for bulk mail and a **complaint rate below 0.3%**.
* Shared or previously abused IPs may be blocked regardless of your setup.
