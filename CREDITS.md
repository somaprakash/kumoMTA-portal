# Credits

KumoPortal builds on the work and ideas of these projects. Thank you to their authors.

## Core

* **[KumoMTA](https://kumomta.com/)** ([docs](https://docs.kumomta.com/), [GitHub](https://github.com/KumoCorp/kumomta)), by KumoCorp: the MTA this portal controls. It uses KumoMTA's installation guide, the `policy-extras` helpers (sources, queue, dkim_sign, listener_domains, shaping), the Traffic Shaping Automation (TSA) daemon, `kcli`, the HTTP admin API (inject, suspend, bounce) and the JSON log format.
* **[Let's Encrypt](https://letsencrypt.org/)** and **[Certbot](https://certbot.eff.org/)** (EFF): free TLS certificates and automatic renewal.

## Ideas and UI inspiration

* **[ritikEvolutra/kumo-mta-automation](https://github.com/ritikEvolutra/kumo-mta-automation)**: interface style and automation ideas for KumoMTA setup.
* **PowerMTA** (a trademark of its owner): the concepts and wording that admins already know. These include virtual-mta / pools, `<smtp-user>`, `<domain>` shaping blocks, the management console views (*show status*, *show topq*), the accounting-log style dashboard and the ribbon queue actions (pause, resume, delete, restart). KumoPortal is not affiliated with PowerMTA and contains none of its code.
* **ESP control panels** (SMTP.com, Mailercloud, SparkPost/Bird-style dashboards): the "view, copy, test and reset credentials in the panel" experience for SMTP users.
* **PHPMailer** ([GitHub](https://github.com/PHPMailer/PHPMailer)): the client used for the credential snippets and SMTP test examples.
* Community IP warm-up practice, as published in mailbox provider guidelines (Google Postmaster / sender guidelines, Microsoft SNDS, Yahoo Sender Hub). It shaped the schedule in [docs/WARMUP.md](docs/WARMUP.md).

## Contributors

* **somaprakash**: project owner, requirements, real-world testing.

If we used an idea of yours and missed you here, please open an issue and we will add you.
