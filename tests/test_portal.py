"""Run with:  python3 -m unittest discover -s tests"""
import os
import sys
import tempfile
import tomllib
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from kumoportal import generator as g  # noqa: E402
from kumoportal import scripts  # noqa: E402
from kumoportal.executor import Executor  # noqa: E402

SAMPLE = {
    "hostname": "mta.example.com",
    "sources": [
        {"name": "ip-1", "source_address": "203.0.113.10", "ehlo_domain": "mta1.example.com"},
        {"name": "ip-2", "source_address": "2001:db8::2", "ehlo_domain": "mta2.example.com"},
        {"name": "ip-3", "source_address": "203.0.113.12", "enabled": False},
    ],
    "pools": [{"name": "warm", "members": [{"source": "ip-1", "weight": 3}, {"source": "ip-2"}, {"source": "ip-3"}]}],
    "tenants": [{"name": "acme", "pool": "warm"}],
    "default_pool": "warm",
    "dkim": [{"domain": "example.com", "selector": "s1"}],
    "listener_domains": [{"domain": "bounce.example.com", "log_oob": True}],
    "shaping": [{"domain": "default", "settings": {"connection_limit": "8"}},
                {"domain": "gmail.com", "source": "ip-1", "settings": {"max_message_rate": "500 / h"}}],
}


class GeneratorTests(unittest.TestCase):
    def setUp(self):
        self.cfg = g.normalize(SAMPLE)
        self.files = g.render_all(self.cfg)

    def toml(self, name):
        return tomllib.loads(self.files[f"{g.POLICY_DIR}/{name}"])

    def test_all_toml_parses(self):
        for path, text in self.files.items():
            if path.endswith(".toml"):
                tomllib.loads(text)

    def test_sources_and_pools(self):
        t = self.toml("sources.toml")
        self.assertEqual(t["source"]["ip-1"]["source_address"], "203.0.113.10")
        self.assertNotIn("ip-3", t["source"])  # disabled
        self.assertEqual(t["pool"]["warm"]["ip-1"]["weight"], 3)
        self.assertNotIn("ip-3", t["pool"]["warm"])

    def test_queues(self):
        t = self.toml("queues.toml")
        self.assertNotIn("acme", t["tenant"])                       # user tenants were removed in 1.4
        self.assertEqual(t["tenant"]["__pool__warm"]["egress_pool"], "warm")
        self.assertEqual(t["queue"]["default"]["egress_pool"], "warm")

    def test_shaping(self):
        t = self.toml("shaping.toml")
        self.assertEqual(t["default"]["connection_limit"], 8)
        self.assertEqual(t["gmail.com"]["sources"]["ip-1"]["max_message_rate"], "500/h")

    def test_dkim(self):
        t = self.toml("dkim_data.toml")
        self.assertEqual(t["domain"]["example.com"]["filename"], "/opt/kumomta/etc/dkim/example.com/s1.key")

    def test_init_lua(self):
        lua = self.files[f"{g.POLICY_DIR}/init.lua"]
        self.assertIn("sources:setup", lua)
        self.assertIn('hostname = "mta.example.com"', lua)
        self.assertIn("shaper.setup_publish()", lua)

    def test_validation_errors(self):
        bad = {"sources": [{"name": "a b", "source_address": "999.1.1.1"}],
               "pools": [{"name": "p", "members": [{"source": "zz", "weight": -1}]}],
               "tenants": [{"name": "t", "pool": "missing"}],
               "shaping": [{"domain": "x.com", "settings": {"max_message_rate": "fast"}}],
               "smtp_listen": ["nope"]}
        with self.assertRaises(g.ConfigError) as cm:
            g.normalize(bad)
        msg = str(cm.exception)
        for needle in ("a b", "999.1.1.1", "unknown source 'zz'", "fast", "nope"):
            self.assertIn(needle, msg)

    def test_injection_is_escaped(self):
        cfg = g.normalize({"custom_init_lua": "", "hostname": "a.example.com"})
        cfg["relay_hosts"] = ['127.0.0.1" } os.execute("x") --']  # bypass normalize on purpose
        self.assertIn('\\"', g.render_init_lua(cfg))


class ScriptTests(unittest.TestCase):
    def test_deploy_script_quotes_content(self):
        s = scripts.deploy({"/opt/kumomta/etc/policy/init.lua": "x'; rm -rf / #"})
        self.assertNotIn("rm -rf / #", s)  # content travels base64-encoded

    def test_ssh_argv(self):
        with tempfile.TemporaryDirectory() as d:
            argv = Executor({"mode": "ssh", "host": "10.0.0.5", "port": 2222, "username": "ops", "use_sudo": True}, d).argv()
            self.assertEqual(argv[0], "ssh")
            self.assertIn("2222", argv)
            self.assertIn("ops@10.0.0.5", argv)
            self.assertIn("sudo -n bash", argv[-1])

    def test_local_run(self):
        with tempfile.TemporaryDirectory() as d:
            code, out = Executor({"mode": "local"}, d).run("echo hi; exit 7")
            self.assertEqual((code, out.strip()), (7, "hi"))


class SmtpUserTests(unittest.TestCase):
    BASE = {"hostname": "mta.example.com",
            "sources": [{"name": "ip-1", "source_address": "203.0.113.10"}, {"name": "ip-2", "source_address": "203.0.113.11"}],
            "pools": [{"name": "main", "members": [{"source": "ip-1"}]}, {"name": "bulk", "members": [{"source": "ip-2"}]}],
            "smtp_auth": {"enabled": True, "listen": ["0.0.0.0:587"]}}

    def cfg(self, users):
        import copy
        c = copy.deepcopy(self.BASE)
        c["smtp_users"] = users
        return c

    def test_hash_and_render(self):
        import hashlib
        c = g.normalize(self.cfg([{"username": "client-a", "password": "Secret12345", "pool": "main"}]))
        u = c["smtp_users"][0]
        self.assertNotIn("password", u)
        self.assertEqual(hashlib.sha256((u["salt"] + "Secret12345").encode()).hexdigest(), u["hash"])
        lua = g.render_init_lua(c)
        self.assertIn("smtp_server_auth_plain", lua)
        self.assertIn('listen = "0.0.0.0:587"', lua)
        self.assertNotIn("{  }", lua)  # empty tables become maps in KumoMTA and fail validation
        self.assertIn('relay_hosts = { "0.0.0.0/32" }', lua)
        self.assertNotIn("Secret12345", lua)
        q = tomllib.loads(g.render_queues(c))
        self.assertEqual(q["tenant"]["__pool__main"]["egress_pool"], "main")

    def test_public_config_hides_hash_and_merge_keeps_it(self):
        stored = g.normalize(self.cfg([{"username": "client-a", "password": "Secret12345", "pool": "main"}]))
        pub = g.public_config(stored)
        self.assertNotIn("hash", pub["smtp_users"][0])
        self.assertTrue(pub["smtp_users"][0]["has_password"])
        # rename without changing password keeps the hash
        pub["smtp_users"][0]["orig_username"] = "client-a"
        pub["smtp_users"][0]["username"] = "client-z"
        again = g.normalize(g.merge_secrets(pub, stored))
        self.assertEqual(again["smtp_users"][0]["hash"], stored["smtp_users"][0]["hash"])

    def test_errors(self):
        with self.assertRaises(g.ConfigError) as cm:
            g.normalize(self.cfg([{"username": "bad user", "password": "short", "pool": "nope"},
                                  {"username": "x", "pool": "main"}]))
        msg = str(cm.exception)
        for needle in ("bad user", "at least 8", "existing pool", "'x': set a password"):
            self.assertIn(needle, msg)

    def test_auth_port_cannot_be_relay_port(self):
        c = self.cfg([])
        c["smtp_auth"]["listen"] = ["0.0.0.0:25"]
        with self.assertRaises(g.ConfigError):
            g.normalize(c)

    def test_disabled_means_no_auth_code(self):
        c = self.cfg([{"username": "a", "password": "Secret12345", "pool": "main"}])
        c["smtp_auth"]["enabled"] = False
        lua = g.render_init_lua(g.normalize(c))
        self.assertNotIn("smtp_server_auth_plain", lua)
        self.assertNotIn("0.0.0.0:587", lua)

    def test_init_lua_permissions(self):
        s = scripts.deploy({"/opt/kumomta/etc/policy/init.lua": "x", "/opt/kumomta/etc/policy/sources.toml": "y"})
        self.assertIn("install -m 0640", s)


class V12Tests(unittest.TestCase):
    def test_ehlo_mode_defaults_and_rdns_fields(self):
        c = g.normalize({"sources": [
            {"name": "a", "source_address": "203.0.113.1"},
            {"name": "b", "source_address": "203.0.113.2", "ehlo_domain": "mta2.example.com", "ptr": "x.example.com.", "fcrdns": 1}]})
        self.assertEqual(c["sources"][0]["ehlo_mode"], "auto")
        self.assertEqual(c["sources"][1]["ehlo_mode"], "manual")
        self.assertEqual(c["sources"][1]["ptr"], "x.example.com")
        self.assertTrue(c["sources"][1]["fcrdns"])
        with self.assertRaises(g.ConfigError):
            g.normalize({"sources": [{"name": "a", "source_address": "203.0.113.1", "ehlo_mode": "magic"}]})

    def test_pool_tenants_without_smtp_users(self):
        c = g.normalize({"sources": [{"name": "a", "source_address": "203.0.113.1"}],
                         "pools": [{"name": "pool-a", "members": [{"source": "a"}]}]})
        q = tomllib.loads(g.render_queues(c))
        self.assertEqual(q["tenant"]["__pool__pool-a"]["egress_pool"], "pool-a")

    def test_queue_actions(self):
        self.assertIn("suspend --domain yahoo.com", scripts.queue_action({}, "pause", "domain", "yahoo.com"))
        self.assertIn("suspend --everything", scripts.queue_action({}, "pause", "domain", "*"))
        self.assertIn("bounce --tenant acme", scripts.queue_action({}, "delete", "tenant", "acme"))
        self.assertIn("bounce --everything", scripts.queue_action({}, "delete_all"))
        self.assertIn("api/admin/suspend/v1", scripts.queue_action({}, "resume", "domain", "gmail.com"))
        # targets are shell-quoted
        self.assertIn("'a;b'", scripts.queue_action({}, "pause", "domain", "a;b"))

    def test_test_message_has_message_id(self):
        import json, re, shlex
        sc = scripts.test_send("127.0.0.1:8000", "a@example.com", "b@example.org", "__pool__p1", route_label="pool p1")
        payload = json.loads(shlex.split(re.search(r"-d (.+)$", sc, re.M).group(1))[0])
        content = payload["content"]
        for h in ("Message-ID: <", "Date: ", "MIME-Version: 1.0", "X-Tenant: __pool__p1"):
            self.assertIn(h, content)

    def test_spf_cover(self):
        from kumoportal.app import spf_covers
        r = spf_covers("v=spf1 ip4:203.0.113.0/24 include:x ~all", ["203.0.113.9", "198.51.100.1"])
        self.assertEqual(r, {"203.0.113.9": True, "198.51.100.1": False})


class NoEmptyLuaListTests(unittest.TestCase):
    def test_no_empty_tables_anywhere(self):
        c = g.normalize({"relay_hosts": [], "http_trusted_hosts": [],
                         "sources": [{"name": "a", "source_address": "203.0.113.1"}],
                         "pools": [{"name": "p", "members": [{"source": "a"}]}],
                         "smtp_auth": {"enabled": True, "listen": ["203.0.113.12:587"]},
                         "smtp_users": [{"username": "u1", "password": "Secret12345", "pool": "p"}]})
        lua = g.render_init_lua(c)
        self.assertNotIn("{  }", lua)
        self.assertIn('listen = "203.0.113.12:587"', lua)


class ListenerConflictTests(unittest.TestCase):
    def test_wildcard_plus_specific_same_port(self):
        with self.assertRaises(g.ConfigError) as cm:
            g.normalize({"smtp_listen": ["0.0.0.0:25", "203.0.113.12:25"]})
        self.assertIn("already listens on ALL IPs", str(cm.exception))

    def test_auth_listener_conflicts_with_relay_wildcard(self):
        with self.assertRaises(g.ConfigError):
            g.normalize({"smtp_listen": ["0.0.0.0:2525"], "smtp_auth": {"enabled": True, "listen": ["203.0.113.12:2525"]}})

    def test_specific_ips_same_port_ok(self):
        c = g.normalize({"smtp_listen": ["203.0.113.10:25", "203.0.113.12:25"]})
        self.assertEqual(len(c["smtp_listen"]), 2)

    def test_default_plus_587_ok(self):
        g.normalize({"smtp_listen": ["0.0.0.0:25"], "smtp_auth": {"enabled": True, "listen": ["203.0.113.12:587"]}})


class CredentialStorageTests(unittest.TestCase):
    def test_secretbox_roundtrip_and_tamper(self):
        from kumoportal.secretbox import SecretBox
        with tempfile.TemporaryDirectory() as d:
            box = SecretBox(d)
            tok = box.encrypt("YeK876DdzNgCQGcy42")
            self.assertNotIn("YeK876", tok)
            self.assertEqual(box.decrypt(tok), "YeK876DdzNgCQGcy42")
            bad = tok[:-4] + ("AAAA" if not tok.endswith("AAAA") else "BBBB")
            self.assertIsNone(box.decrypt(bad))
            self.assertIsNone(SecretBox(tempfile.mkdtemp()).decrypt(tok))  # other key

    def test_encrypted_copy_survives_save_but_never_reaches_browser(self):
        base = {"sources": [{"name": "a", "source_address": "203.0.113.1"}],
                "pools": [{"name": "p", "members": [{"source": "a"}]}],
                "smtp_auth": {"enabled": True, "listen": ["0.0.0.0:587"]}}
        stored = g.normalize(dict(base, smtp_users=[{"username": "u1", "password": "Secret12345", "pool": "p", "pw_enc": "v1:X"}]))
        self.assertEqual(stored["smtp_users"][0]["pw_enc"], "v1:X")
        pub = g.public_config(stored)
        self.assertNotIn("pw_enc", pub["smtp_users"][0])
        self.assertTrue(pub["smtp_users"][0]["pw_stored"])
        pub["smtp_users"][0]["pw_enc"] = "v1:EVIL"   # browser cannot inject a value
        again = g.normalize(g.merge_secrets(pub, stored))
        self.assertEqual(again["smtp_users"][0]["pw_enc"], "v1:X")
        self.assertNotIn("pw_enc", g.render_init_lua(again))


class AuthRelayTests(unittest.TestCase):
    def test_authenticated_users_may_relay(self):
        c = g.normalize({"sources": [{"name": "a", "source_address": "203.0.113.1"}],
                         "pools": [{"name": "p", "members": [{"source": "a"}]}],
                         "listener_domains": [{"domain": "bounce.example.com", "log_oob": True}],
                         "smtp_auth": {"enabled": True, "listen": ["0.0.0.0:587"]},
                         "smtp_users": [{"username": "ip-203-0-113-11", "password": "Secret12345", "pool": "p"},
                                        {"username": "off-user", "password": "Secret12345", "pool": "p", "enabled": False}]})
        t = tomllib.loads(g.render_listener_domains(c))
        self.assertEqual(t["*"]["relay_from_authz"], ["ip-203-0-113-11"])
        self.assertTrue(t["bounce.example.com"]["log_oob"])

    def test_no_wildcard_when_auth_disabled(self):
        c = g.normalize({"smtp_auth": {"enabled": False}})
        self.assertNotIn('["*"]', g.render_listener_domains(c))


class PoolHeaderRoutingTests(unittest.TestCase):
    def test_pool_header_works_without_login(self):
        c = g.normalize({"sources": [{"name": "a", "source_address": "203.0.113.1"}],
                         "pools": [{"name": "bulk", "members": [{"source": "a"}]}],
                         "tenants": [{"name": "old", "pool": "bulk"}]})
        self.assertEqual(c["tenants"], [])
        lua = g.render_init_lua(c)
        self.assertIn('["bulk"] = "__pool__bulk"', lua)
        self.assertIn("elseif wanted then", lua)
        self.assertNotIn("smtp_server_auth_plain", lua)
        self.assertNotIn("{  }", lua.replace("local SMTP_USERS = {}", ""))

    def test_policy_dir_for_staged_validation(self):
        c = g.normalize({})
        lua = g.render_init_lua(c, policy_dir="/opt/kumomta/etc/policy-staging/x")
        self.assertIn("/opt/kumomta/etc/policy-staging/x/sources.toml", lua)
        self.assertNotIn('"/opt/kumomta/etc/policy/sources.toml"', lua)


class OpsScriptTests(unittest.TestCase):
    def _syntax(self, script):
        import subprocess
        r = subprocess.run(["bash", "-n"], input=script, text=True, capture_output=True)
        self.assertEqual(r.returncode, 0, r.stderr)

    def test_force_restart(self):
        from kumoportal import scripts
        sc = scripts.force_restart(["0.0.0.0:25", "0.0.0.0:587"])
        self._syntax(sc)
        for k in ("SIGKILL", "reset-failed", "policy-backups", "FORCE_RESTART_OK", "--no-block"):
            self.assertIn(k, sc)

    def test_config_check(self):
        from kumoportal import scripts
        sc = scripts.config_check({"/opt/kumomta/etc/policy/init.lua": "ab"}, ["0.0.0.0:25"], ["10.0.0.5"],
                                  [("DKIM a|b.com", "/k/a.key")])
        self._syntax(sc)
        self.assertIn("DKIM a b.com|/k/a.key", sc)
        self.assertIn("CONFIG_OK", sc)
        self._syntax(scripts.config_check({}, [], [], []))

    def test_port_check(self):
        from kumoportal import scripts
        sc = scripts.port_check([{"user": "u", "ip": "1.2.3.4", "port": 25, "pw": "secretpw"}], [25], "a@b.com")
        self._syntax(sc)
        self.assertNotIn("secretpw", sc)  # passwords travel base64 inside the args, never as plain text
        self.assertIn("PORT_CHECK_DONE", sc)

    def test_dkim_import(self):
        from kumoportal import scripts
        sc = scripts.dkim_import("example.com", "s1", "-----BEGIN PRIVATE KEY-----\nMIIsecret\n-----END PRIVATE KEY-----")
        self._syntax(sc)
        self.assertNotIn("MIIsecret", sc)  # the key travels base64-encoded, never as plain text
        self.assertIn("DKIM_PUB=", sc)


class PublicLinkTests(unittest.TestCase):
    def test_public_links_table(self):
        import tempfile
        from kumoportal.store import Store
        d = tempfile.mkdtemp()
        st = Store(os.path.join(d, "t.db"))
        st.x("INSERT INTO public_links (server_id, token, created, created_by) VALUES (1, 'abc', 0, 'admin')")
        self.assertEqual(st.q("SELECT server_id FROM public_links WHERE token='abc'")[0]["server_id"], 1)


if __name__ == "__main__":
    unittest.main()
