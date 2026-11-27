"""
Flow test for DeployHelper._run_slot_rotation with SSH stubbed out.
Run: python3 tools/test_rotation_flow.py
Checks ORDER (drain before swap, gate held across both) and FAILURE behaviour (a failed
drain must not swap the proxy and must release the gate).
"""
import importlib.util
import os
import sys
import types
import unittest

for m in ("tkinter", "tkinter.ttk", "tkinter.messagebox", "tkinter.simpledialog", "paramiko"):
    sys.modules[m] = types.ModuleType(m)
sys.modules["tkinter"].ttk = sys.modules["tkinter.ttk"]
sys.modules["tkinter"].messagebox = sys.modules["tkinter.messagebox"]
sys.modules["tkinter"].simpledialog = sys.modules["tkinter.simpledialog"]
sys.modules["tkinter"].Tk = object

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("dh", os.path.join(HERE, "deploy-helper.py"))
dh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dh)

CONF = open(os.path.join(os.path.dirname(HERE), "deploy/nginx/nginx-proxy-dev-slots.conf")).read()
A, B, C = "10.0.1.11", "10.0.1.12", "10.0.1.13"


class Fake(dh.DeployHelper):
    def __init__(self, conf=CONF, drain_ok=True, swap_ok=True, upgrade_ok=True):
        self.running = True
        self.events = []
        self.conf = conf
        self.drain_ok = drain_ok
        self.swap_ok = swap_ok
        self.upgrade_ok = upgrade_ok
        self.status = None

    # --- stubs ---
    def _log(self, *a, **k): pass
    def _log_header(self, *a, **k): pass
    def _log_cmd(self, *a, **k): pass
    def _set_running(self, *a, **k): pass
    def _set_status(self, text, color="gray"): self.status = text
    def _upgrade_commands(self, *a, **k): return ["x"]

    def _exec(self, env, cmd, stream=False):
        if cmd.startswith("cat "):
            return 0, self.conf, ""
        return 0, "", ""

    def _upgrade_box(self, env, topology, environment, compose_file, no_cache):
        self.events.append(("upgrade", env["label"]))
        return self.upgrade_ok

    def _migrate_box(self, env, compose_file, sleep=2):
        self.events.append(("migrate", env["label"]))
        return True

    def _drain_box(self, runner_env, target_ip, compose_file, timeout_s=120):
        self.events.append(("drain", target_ip, runner_env["label"]))
        return self.drain_ok

    def _set_gate(self, proxy_env, on):
        self.events.append(("gate", on))
        return True

    def _install_slots(self, proxy_env, nginx_conf, new_conf, backup):
        self.events.append(("swap", dh.slot_rotation.parse_slots(new_conf)))
        if self.swap_ok:
            self.conf = new_conf
        return self.swap_ok


class RotationFlow(unittest.TestCase):
    def run_rot(self, **kw):
        f = Fake(**kw)
        f._run_slot_rotation("dev")
        return f

    def test_full_rotation_order(self):
        f = self.run_rot()
        self.assertEqual(f.status, "Done")
        ev = f.events
        # spare upgraded and migrated before anything touches a slot
        self.assertEqual(ev[0], ("upgrade", "Dev App C"))
        self.assertEqual(ev[1], ("migrate", "Dev App C"))
        # slot 1: gate on, drain (twice), swap, gate off, upgrade old box
        self.assertEqual(ev[2:8], [("gate", True), ("drain", A, "Dev App C"), ("drain", A, "Dev App C"),
                                   ("swap", [C, B]), ("gate", False), ("upgrade", "Dev App A")])
        # slot 2 uses the box freed by slot 1
        self.assertEqual(ev[8:14], [("gate", True), ("drain", B, "Dev App A"), ("drain", B, "Dev App A"),
                                    ("swap", [C, A]), ("gate", False), ("upgrade", "Dev App B")])
        self.assertEqual(len(ev), 14)

    def test_every_swap_keeps_slot_count_and_unrotated_slots(self):
        f = self.run_rot()
        swaps = [e[1] for e in f.events if e[0] == "swap"]
        self.assertEqual([len(s) for s in swaps], [2, 2])
        self.assertEqual(swaps[0][1], B)  # slot 2 untouched while slot 1 swaps

    def test_gate_is_never_left_on(self):
        f = self.run_rot()
        gates = [e[1] for e in f.events if e[0] == "gate"]
        self.assertEqual(gates, [True, False, True, False])

    def test_drain_failure_does_not_swap_and_releases_gate(self):
        f = self.run_rot(drain_ok=False)
        self.assertFalse(any(e[0] == "swap" for e in f.events))
        self.assertEqual([e[1] for e in f.events if e[0] == "gate"], [True, False])
        self.assertEqual(f.status, "Failed - drain")
        # the old box must not have been upgraded (it still serves the slot)
        self.assertNotIn(("upgrade", "Dev App A"), f.events)

    def test_swap_rejected_releases_gate_and_stops(self):
        f = self.run_rot(swap_ok=False)
        self.assertEqual([e[1] for e in f.events if e[0] == "gate"], [True, False])
        self.assertEqual(f.status, "Failed - swap")
        self.assertNotIn(("upgrade", "Dev App A"), f.events)

    def test_idle_upgrade_failure_touches_nothing(self):
        f = self.run_rot(upgrade_ok=False)
        self.assertEqual(f.events, [("upgrade", "Dev App C")])
        self.assertEqual(f.status, "Failed - idle upgrade error")

    def test_old_config_without_gate_is_refused(self):
        f = self.run_rot(conf=CONF.replace("eo-editor-gate", "x"))
        self.assertEqual(f.events, [])
        self.assertEqual(f.status, "Failed - proxy config out of date")

    def test_no_idle_box_is_refused(self):
        three = CONF.replace("server 10.0.1.12:80;   # slot 2", "server 10.0.1.12:80;   # slot 2\n    server 10.0.1.13:80;   # slot 3")
        f = self.run_rot(conf=three)
        self.assertEqual(f.events, [])
        self.assertEqual(f.status, "Failed - no idle box")


if __name__ == "__main__":
    unittest.main()
