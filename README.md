# KumoPortal: a PowerMTA-style control panel for KumoMTA

KumoPortal is a self-hosted web panel for [KumoMTA](https://docs.kumomta.com/). From the browser you can:

* manage sending IPs, IP pools and one SMTP login per IP;
* add sending domains with DKIM keys;
* set traffic shaping and IP warm-up limits;
* watch deliveries per IP and per domain, and run queue actions the PowerMTA way;
* deploy every change safely, with validation and automatic rollback.

The portal writes KumoMTA's policy files for you and runs the commands on the server, either on the same machine or over SSH.

![Overview](docs/screenshots/04-overview.png)

> All screenshots in this repository use demo data: the documentation IP range `203.0.113.0/24` and `example.com`. No real server, IP or customer data is included.

## Documentation

| Document | For whom | What is inside |
|---|---|---|
| [docs/USER-GUIDE.md](docs/USER-GUIDE.md) | Admins / operators | Install, every screen explained step by step, with screenshots |
| [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) | Everyone | The journey of one email, routing, DNS (SPF/DKIM/DMARC), where things are stored |
| [docs/WARMUP.md](docs/WARMUP.md) | Admins | How to warm up new IPs with the portal, with a 30-day schedule |
| [docs/SERVER-REQUIREMENTS.md](docs/SERVER-REQUIREMENTS.md) | Admins | CPU / RAM / disk sizes, OS, network, and every known limitation |
| [docs/SECURITY.md](docs/SECURITY.md) | Admins | OpenSSH CVEs, SSH hardening, firewall, portal safety, security check |
| [docs/SERVER-FILES-AND-CRON.md](docs/SERVER-FILES-AND-CRON.md) | Admins | Every cron job, service, file and folder the portal creates on the server |
| [docs/DEVELOPER-GUIDE.md](docs/DEVELOPER-GUIDE.md) | Developers | Architecture, code map, how to add a feature, tests, Git workflow and releases |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Developers | Short rules for branches, commits, pull requests and versions |
| [live_logView/README.md](live_logView/README.md) | Admins | Stand-alone PHP + Tailwind live delivery log (`/live_logView/mainIp=…`) with PowerMTA error categories, no login |
| [CREDITS.md](CREDITS.md) | Everyone | Projects and ideas this portal builds on |
| [docs/KumoPortal-Guide.pdf](docs/KumoPortal-Guide.pdf) | Everyone | All of the above as one PDF |
| [docs/VERSION-HISTORY.md](docs/VERSION-HISTORY.md) | Everyone | Every version explained: problem, change, how to use (Git tags `v1.1.0` … `v1.4.4`) |
| [CHANGELOG.md](CHANGELOG.md) | Everyone | Short technical list of changes |

## Features (v1.4.5)

| Area | What you get |
|---|---|
| IPs | Discover the IPs on the server, Auto or Manual EHLO, rDNS/FCrDNS check, **Assign unique hostnames** (`mta1`, `mta2`…) |
| Pools | Weighted IP pools and a default pool. Mail picks its pool from the SMTP user, then the `X-Tenant: <pool>` header, then the default pool |
| SMTP users | **One user per IP** wizard. Passwords are stored encrypted, so you can view, copy, test and reset them. Credentials export as CSV, MySQL or PHPMailer |
| Ports & IPs | Shows which port accepts what (25 / 587 / 2525…), the TLS certificate and the firewall state. **Test all ports** logs in as every user on every port |
| Domains | Domains you have added and the mail sent from each, DKIM key generation or **import of an existing private key**, SPF/DKIM/DMARC check, and a warning for domains sending without DKIM |
| Monitor | PMTA-style accounting log with recipients masked, queue tables (D/T/C/Q explained), pause / resume / delete / restart, and stats per IP and per domain |
| Live monitor | Per-IP relayed / delayed / failed counts with auto refresh, plus a **public read-only link** (`/live_logView?key=…`) that needs no login |
| Safety | Staged validation, restart only when needed, auto rollback, deploy lock, **KUMO Force restart**, **Config check** |
| Housekeeping | Nightly log cleanup cron (default: keep 3 days), Let's Encrypt certificate with auto-renew, **Security check** (OpenSSH CVEs, firewall, open relay) |

## Quick install (on the KumoMTA server)

```bash
git clone https://github.com/<owner>/kumoMTA-portal.git kumoportal
cd kumoportal && sudo LOCAL_SUDO=1 ./deploy/install.sh
# open https://<server-ip>:8090  -  first login: admin / password printed by the installer
```

Update to the latest version:

```bash
cd kumoportal && git pull && sudo LOCAL_SUDO=1 ./deploy/install.sh   # then Ctrl+Shift+R in the browser
```

Requirements: Python 3.8+ (standard library only, no pip), `openssl`, `ssh`. To manage KumoMTA on the same machine, install with `LOCAL_SUDO=1`.

## PowerMTA → KumoMTA mapping

| PowerMTA | KumoPortal | Generated file |
|---|---|---|
| `<virtual-mta>` + `smtp-source-host` | **IPs** tab | `sources.toml` |
| `<virtual-mta-pool>` | **Pools** tab | `sources.toml`, `queues.toml` |
| `x-virtual-mta` header | `X-Tenant: <pool name>` header | `init.lua` |
| `<smtp-user>` | **SMTP Users** tab | `init.lua` (hashed) |
| `<domain>` rate / connection limits | **Traffic shaping** tab | `shaping.toml` |
| `<domain-key>` | **Domains** tab | `dkim_data.toml` + key files |
| `<smtp-listener>`, relay rules | **Listeners & settings** | `init.lua`, `listener_domains.toml` |
| `pmta show topq`, `pmta show status` | **Monitor → Monitoring** | n/a |

## License

See [LICENSE](LICENSE). KumoMTA is a separate project by its own authors. PowerMTA is a trademark of its owner. The names are used here only to describe compatibility (see [CREDITS.md](CREDITS.md)).
