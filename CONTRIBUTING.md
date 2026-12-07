# Contributing to KumoPortal

Thanks for helping. The full guide is in [docs/DEVELOPER-GUIDE.md](docs/DEVELOPER-GUIDE.md). The short version:

1. **Branch** from `main`: `feature/<name>` or `fix/<name>`. Never push straight to `main`.
2. **Keep it small:** change only what the fix or feature needs, and don't rewrite working code.
3. **Standard library only.** No pip packages, CDNs or build steps.
4. **Bump the version** in both `kumoportal/app.py` (`VERSION`) and `kumoportal/static/app.js` (`UI_VERSION`), and add a `CHANGELOG.md` entry.
5. **Test:** `python3 -m unittest discover -s tests -q` must print `OK`. For UI changes, click through the screen and check the browser console.
6. **No real data:** use `203.0.113.x`, `example.com` and demo passwords in code, tests, docs and screenshots. Never commit `/var/lib/kumoportal` files, `.db`, `secret.key` or certificates.
7. **Open a Pull Request** that says what changed and how you tested it, with a screenshot for UI changes. One approval is needed before you merge.
