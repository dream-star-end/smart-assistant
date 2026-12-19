"""New offline recovery namespace. No operator, application, or external IO."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

import drain_proof as proof
import outbox_proof
from restore_lab import restore
from snapshot import Refused, digest
from test_target import BLOB, SHA, synthetic_pg


class Drain(unittest.TestCase):
    def test_scope_failures(self):
        content = "5"*64
        counts = dict.fromkeys(proof.RULES, 0)
        evidence = {"contentSha256":content,"drain":proof.report(content,counts)}
        proof.validate(evidence, require_clear=True)
        for field, value in (("clear",1),("contentSha256","8"*64),("policySha256","6"*64),
                             ("domain","old"),("blockers",{}),("blockers",dict(counts,effects=False)),
                             ("blockers",dict(counts,newCategory=0)),("blockers",dict(counts,controls=-1)),
                             ("blockers",dict(counts,dispatches=1))):
            with self.subTest(field=field), self.assertRaises(Refused):
                proof.validate(dict(evidence,drain=dict(evidence["drain"],**{field:value})))
        with self.assertRaises(Refused):
            proof.validate({"contentSha256":content}, require_clear=True)
        for name in counts:
            changed = proof.report(content,dict(counts, **{name:1}))
            proof.validate(dict(evidence,drain=changed))
            with self.assertRaisesRegex(Refused, "work_not_drained"):
                proof.validate(dict(evidence,drain=changed), require_clear=True)

    def test_busy_restore_inspectable_not_admissible(self):
        with tempfile.TemporaryDirectory(prefix="drain-") as tmp:
            root = Path(tmp)
            source = root/"frozen"
            folder = source/"host"/outbox_proof.NAME
            folder.mkdir(parents=True)
            (source/"handoff").mkdir()
            cas = source/"objects"/SHA[:2]
            cas.mkdir(parents=True)
            (cas/SHA).write_bytes(BLOB)
            context = {"edition":"selfhost","checkpoint":"offline-test-1"}
            archive, baseline = synthetic_pg(root, extra_sql="""
              INSERT INTO turn_dispatches(status,resolution) VALUES ('accepted','private-message');
              INSERT INTO prompt_queue_items VALUES ('delivery_unknown');
              INSERT INTO request_finalize_journal VALUES ('finalizing');
              INSERT INTO turn_recovery_jobs VALUES ('leased');
              INSERT INTO ocp_effect_intents(status) VALUES ('UNKNOWN');
            """)
            (source/"db.dump").write_bytes(archive)
            result = restore(source, root, [2,5], baseline, outbox=outbox_proof.inspect(source,context))
            self.assertEqual(result["contentSha256"], baseline["contentSha256"])
            self.assertTrue(result["outbox"]["clear"])
            proof.validate(result)
            expected = dict.fromkeys(proof.RULES,0)
            expected.update(dispatches=1,queueItems=1,finalizers=1,recoveries=1,effects=1)
            self.assertEqual(result["drain"]["blockers"], expected)
            self.assertNotIn("private-message", json.dumps(result))
            self.assertNotIn("delivery_unknown", json.dumps(result))
            with self.assertRaisesRegex(Refused, "work_not_drained"):
                proof.validate(result, require_clear=True)
            fake = copy.deepcopy(result)
            fake["drain"]["clear"] = True
            with self.assertRaises(Refused):
                proof.validate(fake)
            self.assertEqual(digest((source/"db.dump").read_bytes()), digest(archive))


if __name__ == "__main__":
    unittest.main()
