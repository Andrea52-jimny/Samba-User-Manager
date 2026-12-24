"""Test senza privilegi: interpretano output di esempio, non toccano il sistema."""
import os
import tempfile
import unittest

os.environ.setdefault("SMB_DB_PATH", os.path.join(tempfile.mkdtemp(), "test.db"))

from app import insights  # noqa: E402

ACL = """# file: /mnt/dati/Foto
# owner: 0
# group: 1000
user::rwx
user:1001:rwx\t#effective:r-x
user:1002:-wx
user:4294967295:rwx
group::rwx
mask::r-x
other::---
default:user::rwx
default:user:1003:rwx
"""


class AclTest(unittest.TestCase):
    def setUp(self):
        self.acl = insights.parse_getfacl(ACL)

    def bits(self, uid, gids=()):
        return "".join(sorted(insights.effective_bits(self.acl, uid, set(gids))))

    def test_mask_limits_named_users_and_groups(self):
        self.assertEqual(self.bits(1001), "rx")
        self.assertEqual(self.bits(1002), "x")
        self.assertEqual(self.bits(1005, [1000]), "rx")

    def test_owner_is_not_limited_by_mask(self):
        self.assertEqual(self.bits(0), "rwx")

    def test_default_entries_do_not_grant_access(self):
        self.assertNotIn(1003, self.acl["users"])
        self.assertEqual(self.bits(1003), "")

    def test_unmapped_uid_is_recognised(self):
        self.assertIn(insights.UNMAPPED_ID, self.acl["users"])

    def test_no_access_without_execute(self):
        self.assertEqual(insights._access({"r", "w"}), {"read": False, "write": False})


class SmbstatusTest(unittest.TestCase):
    def test_json(self):
        text = """{"sessions": {"7": {"session_id": "7", "username": "anna", "remote_machine": "192.0.2.10",
            "session_dialect": "SMB3_11", "encryption": {"degree": "none"}}},
            "tcons": {"1": {"service": "IPC$", "session_id": "7"},
                      "2": {"service": "Dati", "session_id": "7", "connected_at": "2026-01-01T10:00:00+00:00"}}}"""
        [session] = insights.parse_smbstatus_json(text)
        self.assertEqual((session["username"], session["shares"], session["encrypted"]), ("anna", ["Dati"], False))

    def test_text_fallback(self):
        text = "Samba version 4.15\nPID Username Group Machine\n-----\n42 anna smbgroup 192.0.2.10 (ipv4:x) SMB3_11\n"
        self.assertEqual(insights.parse_smbstatus_text(text)[0]["machine"], "192.0.2.10")


if __name__ == "__main__":
    unittest.main()
