# IP warm-up with KumoPortal

A new IP has no sending reputation. If it suddenly sends thousands of mails, Gmail, Yahoo and Outlook defer (`421`) or block it. **Warm-up** means raising the volume slowly over about 4–6 weeks, so that mailbox providers learn the IP sends wanted mail.

This page shows **how to do it in the portal** and gives a **day-by-day schedule**.

---

## 1. Before day 1 (all must be green)

| Check | Where in the portal |
|---|---|
| The IP has its **own hostname**, with an A record and a PTR (rDNS) record pointing at each other | IPs → *Assign unique hostnames* + DNS records dialog; IPs → *Detect rDNS & save* shows FCrDNS ✓ |
| **SPF** lists the IP, **DKIM** is published, **DMARC** exists | Domains → *Check DNS* (all three green) |
| TLS certificate is valid (Let's Encrypt) | Overview → Ports & IPs → TLS column |
| One SMTP user **locked to this IP**, so you control exactly what goes through it | SMTP Users → ⚡ One user per IP |
| Gmail **Postmaster Tools** and Microsoft **SNDS** are set up for the domain or IP | outside the portal |
| Your list is clean: recently engaged, double opt-in, no purchased lists | outside the portal |

## 2. How the portal limits an IP

Warm-up is done with **per-IP traffic shaping rules** (PowerMTA `<domain>` + `<virtual-mta>` limits):

1. Open **Traffic shaping → + Add rule**.
2. **Destination:** `gmail.com`, then add rules for `yahoo.com`, `outlook.com`, `hotmail.com` and `default`.
3. **Source IP:** choose the **new IP**. The limit then applies to that IP only, and your warm IPs keep their normal speed.
4. Set the limits:
   * **Message rate**: for example `50/h` or `500/d`;
   * **Max connections**: `1–2` while warming up;
   * **Msgs per connection**: `10–20`.
5. **Save → Deploy.** Shaping changes are picked up **without a restart**.
6. Change the numbers every few days, following the schedule below.

KumoMTA's built-in community shaping rules and the **TSA daemon** (on by default) automatically slow down an IP when a provider answers with `421` or "too many connections". Your rules are a ceiling on top of that.

Example rules for a new IP `203.0.113.13` in week 1:

| Destination | Source IP | Message rate | Max connections | Msgs per connection |
|---|---|---|---|---|
| default | 203.0.113.13 | `100/h` | 2 | 20 |
| gmail.com | 203.0.113.13 | `40/h` | 1 | 10 |
| yahoo.com | 203.0.113.13 | `30/h` | 1 | 10 |
| outlook.com | 203.0.113.13 | `30/h` | 1 | 10 |
| hotmail.com | 203.0.113.13 | `30/h` | 1 | 10 |

## 3. 30-day schedule (per IP, all providers together)

Send your **most engaged** recipients first (people who opened or clicked in the last 30 days), then widen the audience.

| Day | Mails per day (this IP) | Suggested `default` rate | Gmail / Yahoo / Outlook rate | Audience |
|---|---|---|---|---|
| 1–2 | 50 – 100 | `20/h` | `10/h` each | openers, last 30 days |
| 3–4 | 200 – 300 | `40/h` | `20/h` | openers, last 30 days |
| 5–6 | 500 – 700 | `80/h` | `40/h` | openers, last 60 days |
| 7–9 | 1,000 – 2,000 | `200/h` | `80/h` | openers, last 60 days |
| 10–12 | 3,000 – 5,000 | `500/h` | `200/h` | openers, last 90 days |
| 13–15 | 7,000 – 10,000 | `1000/h` | `400/h` | active, last 90 days |
| 16–19 | 15,000 – 20,000 | `2000/h` | `800/h` | active, last 90 days |
| 20–23 | 30,000 – 40,000 | `4000/h` | `1500/h` | active, last 120 days |
| 24–27 | 50,000 – 75,000 | `6000/h` | `2500/h` | full engaged list |
| 28–30 | 100,000+ | remove the per-IP rule | KumoMTA defaults + TSA | full list |

Rules of thumb:

* **Increase only if the last 2 days were healthy** (see the next section). Otherwise stay at the current step or go back one.
* Spread sending across the day. Steady hourly limits are better than one big blast.
* Keep volume **consistent**. A 3-day pause loses part of the reputation you built.
* Warm **one or two IPs at a time**. Keep sending your bulk mail through warm IPs in the meantime by using pools.

## 4. What to watch every day (in the portal)

| Where | Healthy | Stop and slow down when |
|---|---|---|
| **Live monitor** → per-IP rate | Delivered ≥ 95% | Delivered < 90% |
| **Monitor → IP & Domain stats** | Deferred < 5% | Deferred > 10% for a provider |
| **Monitor → Monitoring** → T column (temp failed) | small numbers | T keeps growing for one site |
| **Monitor → Dashboard**, search `421` / `550` | rare | `421 4.7.0` (Gmail rate limit), `554 5.7.1` (blocked), `TSS04` (Yahoo) |
| Bounce rate (failed / total) | < 2% | > 3%: clean the list |
| Complaints (Postmaster / SNDS) | < 0.1% | > 0.3%: stop and fix content and list |

When something goes wrong:

1. **Halve** that IP's rate for the provider in Traffic shaping, then **Save → Deploy**.
2. If mail keeps being refused, **PAUSE** that domain queue in Monitor for a few hours.
3. Check content, list source, SPF/DKIM/DMARC alignment and links (no URL shorteners, no blacklisted domains).
4. Resume at the previous step of the schedule.

## 5. After warm-up

* Remove (or raise) the per-IP rules, so the IP uses the KumoMTA defaults plus TSA.
* Add the IP to your main pool (**Pools**). Give it a lower weight at first (for example 1 against 3 for older IPs), and raise it over a week.
* Keep watching the Live monitor. Reputation needs regular, wanted mail to stay high.
