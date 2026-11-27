"""Run: python3 tools/test_slot_rotation.py"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import slot_rotation as sr  # noqa: E402

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CONF = open(os.path.join(REPO, "deploy/nginx/nginx-proxy-dev-slots.conf")).read()
A, B, C = "10.0.1.11", "10.0.1.12", "10.0.1.13"


class SlotRotationTests(unittest.TestCase):
    def test_parse_real_conf(self):
        self.assertEqual(sr.parse_slots(CONF), [A, B])

    def test_idle_is_everything_else_in_configured_order(self):
        self.assertEqual(sr.idle_boxes([A, B], [A, B, C]), [C])
        self.assertEqual(sr.idle_boxes([C, B], [A, B, C]), [A])

    def test_swap_keeps_position_and_length(self):
        slots = sr.replace_slot([A, B], 0, C)
        self.assertEqual(slots, [C, B])
        out = sr.render(CONF, slots)
        self.assertEqual(sr.parse_slots(out), [C, B])

    def test_render_preserves_everything_else(self):
        out = sr.render(CONF, [C, B])
        self.assertIn("hash $doc_id;", out)
        # only the two upstream bodies may differ
        strip = lambda s: "\n".join(
            ln for ln in s.splitlines() if "server 10.0.1." not in ln and "# slot" not in ln)
        self.assertEqual(strip(out), strip(CONF))
        self.assertEqual(out.count("hash $doc_id;"), CONF.count("hash $doc_id;"))

    def test_render_is_idempotent(self):
        once = sr.render(CONF, [C, B])
        self.assertEqual(sr.render(once, [C, B]), once)

    def test_refuses_bad_input(self):
        with self.assertRaises(sr.SlotConfigError):
            sr.replace_slot([A, B], 0, B)
        with self.assertRaises(sr.SlotConfigError):
            sr.replace_slot([A, B], 2, C)
        with self.assertRaises(sr.SlotConfigError):
            sr.render(CONF, [])
        with self.assertRaises(sr.SlotConfigError):
            sr.parse_slots("server { listen 80; }")

    def test_mismatched_upstreams_are_refused(self):
        broken = CONF.replace("server 10.0.1.12:80;   # slot 2\n}\n\nserver",
                              "server 10.0.1.13:80;   # slot 2\n}\n\nserver", 1)
        self.assertNotEqual(broken, CONF)
        with self.assertRaises(sr.SlotConfigError):
            sr.parse_slots(broken)

    def test_certbot_style_conf_still_parses(self):
        certbotted = CONF + "\nserver {\n    listen 443 ssl;\n    ssl_certificate /x;\n}\n"
        out = sr.render(certbotted, [C, B])
        self.assertTrue(out.endswith("ssl_certificate /x;\n}\n"))
        self.assertEqual(sr.parse_slots(out), [C, B])


if __name__ == "__main__":
    unittest.main()
