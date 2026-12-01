"""
Prod flavour of the slot-rotation flow tests (SSH stubbed out).
Run: python3 tools/test_rotation_prod.py
Same order/failure checks as test_rotation_flow.py, against the PROD topology and the real
prod slots config, plus the prod-only guards (host unset, Blue-Green refuses slots config,
proxy update refuses to overwrite slots config).
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_rotation_flow as base  # noqa: E402  (also stubs tkinter/paramiko)

dh = base.dh
sr = dh.slot_rotation
REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONF = open(os.path.join(REPO, "deploy/nginx/nginx-proxy-prod-slots.conf")).read()
A, B, C = "10.0.0.11", "10.0.0.12", "10.0.0.13"


class ProdFake(base.Fake):
    def __init__(self, **kw):
        super().__init__(conf=kw.pop("conf", CONF), **kw)

    def _log(self, text, tag=None):
        self.logged = getattr(self, "logged", "") + text


def run_rotation(host_c="203.0.113.7", **kw):
    old = dh.ENVIRONMENTS["prod-app-c"]["host"]
    dh.ENVIRONMENTS["prod-app-c"]["host"] = host_c
    try:
        f = ProdFake(**kw)
        f._run_slot_rotation("prod")
        return f
    finally:
        dh.ENVIRONMENTS["prod-app-c"]["host"] = old


class ProdRotation(unittest.TestCase):
    def test_config_parses_to_prod_slots(self):
        self.assertEqual(sr.parse_slots(CONF), [A, B])

    def test_render_keeps_everything_but_the_server_lines(self):
        out = sr.render(CONF, [C, B])
        strip = lambda s: "\n".join(ln for ln in s.splitlines() if "server 10.0.0." not in ln)
        self.assertEqual(strip(out), strip(CONF))
        self.assertEqual(sr.parse_slots(out), [C, B])
        for must in ("geo $geo_blocked", "eurobureau.eu", "eo-editor-gate", "return 301 https://eurobureau.eu"):
            self.assertIn(must, out)
        self.assertNotIn("X-EO-Slot-Upstream", out)

    def test_full_rotation_order_on_prod(self):
        f = run_rotation()
        self.assertEqual(f.status, "Done")
        ev = f.events
        self.assertEqual(ev[0], ("upgrade", "Prod App C"))
        self.assertEqual(ev[1], ("migrate", "Prod App C"))
        self.assertEqual(ev[2:8], [("gate", True), ("drain", A, "Prod App C"), ("drain", A, "Prod App C"),
                                   ("swap", [C, B]), ("gate", False), ("upgrade", "Prod App A")])
        self.assertEqual(ev[8:14], [("gate", True), ("drain", B, "Prod App A"), ("drain", B, "Prod App A"),
                                    ("swap", [C, A]), ("gate", False), ("upgrade", "Prod App B")])

    def test_refuses_while_third_box_has_no_public_ip(self):
        f = run_rotation(host_c="")
        self.assertEqual(f.events, [])
        self.assertEqual(f.status, "Failed - host not set")

    def test_drain_failure_does_not_swap(self):
        f = run_rotation(drain_ok=False)
        self.assertFalse(any(e[0] == "swap" for e in f.events))
        self.assertEqual([e[1] for e in f.events if e[0] == "gate"], [True, False])

    def test_refuses_the_dev_install_message_names_prod_files(self):
        f = run_rotation(conf=CONF.replace("eo-editor-gate", "x"))
        self.assertIn("nginx-proxy-prod-slots.conf", f.logged)
        self.assertIn("install-prod-slots-proxy.sh", f.logged)

    def test_prod_peer_urls(self):
        topo = dh.MULTI_SERVER["prod"]
        got = dh.DeployHelper._peer_urls(topo, "prod-app-a")
        self.assertEqual(got, "http://documentserver:8000,http://10.0.0.12,http://10.0.0.13")


class Guards(unittest.TestCase):
    def test_bluegreen_refuses_when_proxy_uses_slots(self):
        class BG(ProdFake):
            def _get_ssh_client(self, env):
                outer = self

                class C:
                    def exec_command(self, cmd):
                        class O:
                            def read(_s):
                                return CONF.encode()
                        return None, O(), None

                    def close(self):
                        pass
                return C()

        f = BG()
        f._run_bluegreen_deploy("prod")
        self.assertEqual(f.status, "Failed - proxy uses slots")
        self.assertIn("Use 'Rotate slots'", f.logged)

    def test_prod_hosts_complete_apart_from_the_unset_third_box(self):
        for key in ("prod-proxy", "prod-app-a", "prod-app-b", "prod-db"):
            self.assertTrue(dh.ENVIRONMENTS[key]["host"], key)
        for action in ("Rotate slots (Prod)", "Rotate slots no cache (Prod)"):
            self.assertEqual(dh.ACTIONS[action]["environment"], "prod")
            self.assertEqual(dh.ACTIONS[action]["special"], "slot_rotation")


if __name__ == "__main__":
    unittest.main()
