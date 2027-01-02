"""Trusted side only. No provider runner and no execution of participant code in this process.

Call freeze(base, config, checkpoints, (case, branch)) and escrow the returned
manifest digest BEFORE dispatch. The optional full matrix is a different new pack.
collect(base, manifest, supervisor) returns the independent records digest. Escrow
that separately too. Hashes check integrity, not origin, payment or authorization.

The adapter is part of the trusted computing base. It must use a separate sandbox
or a remote model with only mediated tools, never a local model process with the
collector's UID or credentials. File modes are NOT a sandbox. Only deliver
receipts.prompt(inputs) in order and authorized tool results. Each observation
must come from the executor, tool broker and settlement service, not a reply,
requested policy or inferred tariff. See receipts.project for the closed schema;
preflight.fake is the synthetic wire example, not a provider implementation.
"""
from copy import deepcopy
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from lab import ROOT, plan, put
from receipts import SCHEMA, check, digest, fingerprint, load_pack, project, validate_config
from results import read_artifacts


def seal(folder):
    for p in folder.rglob('*'):
        check(not p.is_symlink() and (p.is_file() or p.is_dir()), 'unexpected file')
        p.chmod(0o500 if p.is_dir() else 0o400)
    folder.chmod(0o500)


def freeze(base, config, checkpoints, focus=None, *, synthetic=False):
    """One new batch. focus=(case, branch) for four arms; None for the full lab matrix."""
    check(not base.resolve().is_relative_to(ROOT), 'use a private path outside the checkout')
    validate_config(config, synthetic)
    base.mkdir(mode=0o700, parents=True, exist_ok=False)
    pack = base / 'pack'
    manifest = plan(pack / 'inputs', checkpoints, config, focus)
    manifest.update(schema=SCHEMA, synthetic=synthetic, focus=focus)
    put(pack / 'manifest.json', manifest)
    seal(pack)
    expected = digest((pack / 'manifest.json').read_bytes())
    load_pack(pack, expected)
    return expected


def collect(base, expected, supervisor):
    """Consume exactly one batch. supervisor is a TRUSTED adapter, never a model or shell command.

    Adapter(job, config, readonly_inputs, fresh_output) -> (exit_code, observations).
    It must mediate tools, terminate all writers and obtain independent usage before returning.
    Only the isolated prompt/tool surface may cross the participant boundary, never these paths.
    A failed or interrupted run burns the batch; no retries of whole jobs.
    """
    pack, run = base / 'pack', base / 'run'
    m = load_pack(pack, expected)
    run.mkdir(mode=0o700, exist_ok=False)
    records, evidence = run / 'records', run / 'evidence'
    records.mkdir()
    evidence.mkdir()
    seen = set()
    for t in m['tasks']:
        job = t['job']
        with TemporaryDirectory() as tmp:
            inputs, output = Path(tmp) / 'inputs', Path(tmp) / 'output'
            shutil.copytree(pack / 'inputs' / job, inputs, symlinks=True)
            output.mkdir(mode=0o700)
            check(not inputs.is_symlink() and fingerprint(inputs) == t['inputHash'], 'input delivery drift')
            code, observed = supervisor(job, deepcopy(m['config']), inputs, output)
            check(type(observed) is dict and 'exitCode' not in observed, 'missing independent record')
            check(not inputs.is_symlink() and fingerprint(inputs) == t['inputHash'], 'input mutation')
            record = dict(observed, exitCode=code)
            receipt = project(record, t, m['config'], pack / 'inputs' / job, seen)
            files = read_artifacts(output)
            # Never move, link or reuse a writable runtime mount as the evidence snapshot.
            check(all(f.stat().st_nlink == 1 for f in files.values()), 'linked output')
            snapshot = {k: f.read_bytes() for k, f in files.items()}
            check({k: digest(v) for k, v in snapshot.items()} == receipt['artifacts'],
                  'missing, deleted or untracked artifact')
            dest = evidence / job
            (dest / 'output').mkdir(parents=True)
            for name, data in snapshot.items():
                with (dest / 'output' / name).open('xb') as f:
                    f.write(data)
            put(records / (job + '.json'), record)
            put(dest / 'receipt.json', receipt)
    load_pack(pack, expected)
    seal(run)
    return fingerprint(records)
