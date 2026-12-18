"""A local, cross-process device lease ledger. Use a private, local state directory.

All acquisition checks run under the same SQLite writer lock. An expired or
unclean lease remains charged against the pool until explicit generation-bound
recovery. No command output, endpoint, credential, or raw token is persisted.
"""
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
import time


def _valid(ok):
    if not ok:
        raise ValueError('invalid pool parameters')


def _slot(name):
    _valid(isinstance(name,str) and re.fullmatch('[a-z0-9_-]{1,32}',name))


def _seconds(value):
    _valid(type(value) is int and 1 <= value <= 2**31-1)
    return value * 1_000_000_000


def _token_hash(token):
    if isinstance(token,str) and re.fullmatch('[0-9a-f]{64}',token):
        return hashlib.sha256(token.encode('ascii')).digest()
    return None


class Ledger:
    def __init__(self, path: Path, capacity: int):
        _valid(type(capacity) is int and 1 <= capacity <= 4)
        self.path = Path(path).absolute()
        self.capacity = capacity
        try:
            os.close(os.open(self.path,os.O_WRONLY | os.O_CREAT | os.O_EXCL,0o600))
        except FileExistsError:
            pass
        info = self.path.lstat()
        _valid(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        if os.name == 'posix':
            _valid(info.st_uid == os.getuid() and not info.st_mode & 0o077)
        with self._write(init=True) as (db,_):
            self._epoch = db.execute('SELECT epoch FROM pool WHERE id=1').fetchone()[0]

    @contextmanager
    def _write(self, init=False):
        db = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        try:
            db.execute('PRAGMA synchronous=FULL')
            db.execute('BEGIN IMMEDIATE')
            if init:
                db.execute("""CREATE TABLE IF NOT EXISTS pool (
                    id INTEGER PRIMARY KEY CHECK(id=1),
                    capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 4),
                    epoch INTEGER NOT NULL, sequence INTEGER NOT NULL)""")
                db.execute('INSERT OR IGNORE INTO pool VALUES(1,?,0,0)',(self.capacity,))
                db.execute("""CREATE TABLE IF NOT EXISTS slots (
                    slot TEXT PRIMARY KEY, fingerprint TEXT NOT NULL,
                    state TEXT NOT NULL DEFAULT 'idle' CHECK(state IN ('idle','leased','quarantined')),
                    generation INTEGER NOT NULL DEFAULT 0,
                    expires INTEGER NOT NULL DEFAULT 0,
                    job TEXT NOT NULL DEFAULT '', secret BLOB)""")
            # Read the clock *after* lock acquisition, including time spent waiting.
            now = time.time_ns()
            db.execute("""UPDATE slots SET state='quarantined', expires=0, secret=NULL
                          WHERE state='leased' AND expires<=?""",(now,))
            yield db, now
            db.commit()
        finally:
            db.close()  # an exception rolls the entire transaction back

    def configure(self, slots: dict[str,str]):
        _valid(isinstance(slots,dict))
        config = {}
        for name,fingerprint in slots.items():
            _slot(name)
            _valid(isinstance(fingerprint,str) and re.fullmatch('[0-9a-fA-F]{64}',fingerprint))
            config[name] = fingerprint.lower()
        with self._write() as (db,_):
            old = dict(db.execute('SELECT slot, fingerprint FROM slots'))
            capacity,epoch = db.execute('SELECT capacity,epoch FROM pool WHERE id=1').fetchone()
            if old != config or capacity != self.capacity:
                if db.execute("SELECT 1 FROM slots WHERE state!='idle' LIMIT 1").fetchone():
                    raise RuntimeError('cannot reconfigure occupied or quarantined pool')
                db.execute('DELETE FROM slots')
                db.executemany('INSERT INTO slots(slot,fingerprint) VALUES(?,?)',config.items())
                epoch += 1
                # Never reset the global sequence; removed/re-added slots cannot
                # accidentally accept an earlier operator's recovery decision.
                db.execute('UPDATE pool SET capacity=?,epoch=? WHERE id=1',(self.capacity,epoch))
        self._epoch = epoch

    def claim(self, slot: str, job: str, ttl: int) -> str | None:
        _slot(slot)
        _valid(isinstance(job,str) and re.fullmatch('[A-Za-z0-9_.:-]{1,64}',job))
        duration = _seconds(ttl)
        with self._write() as (db,now):
            capacity,epoch,sequence = db.execute(
                'SELECT capacity,epoch,sequence FROM pool WHERE id=1').fetchone()
            if epoch!=self._epoch or capacity!=self.capacity:
                return None
            occupied = db.execute("SELECT count(*) FROM slots WHERE state!='idle'").fetchone()[0]
            if occupied >= capacity:
                return None
            token = secrets.token_hex(32)
            row = db.execute("""UPDATE slots SET state='leased',job=?,generation=?,expires=?,secret=?
                                WHERE slot=? AND state='idle'""",
                             (job,sequence+1,now+duration,_token_hash(token),slot))
            if row.rowcount != 1:
                return None
            db.execute('UPDATE pool SET sequence=sequence+1 WHERE id=1')
            return token

    def renew(self, slot: str, token: str, ttl: int) -> bool:
        _slot(slot)
        duration = _seconds(ttl)
        with self._write() as (db,now):
            return db.execute("""UPDATE slots SET expires=?
                                 WHERE slot=? AND state='leased' AND secret=?""",
                              (now+duration,slot,_token_hash(token))).rowcount==1

    def release(self, slot: str, token: str, clean: bool) -> bool:
        _slot(slot)
        _valid(type(clean) is bool)
        state = 'idle' if clean else 'quarantined'
        with self._write() as (db,_):
            return db.execute("""UPDATE slots SET state=?, expires=0, secret=NULL,
                                 job=CASE WHEN ? THEN '' ELSE job END
                                 WHERE slot=? AND state='leased' AND secret=?""",
                              (state,clean,slot,_token_hash(token))).rowcount==1

    def recover(self, slot: str, generation: int) -> bool:
        _slot(slot)
        if type(generation) is not int or not 1<=generation<2**63:
            return False
        with self._write() as (db,_):
            return db.execute("""UPDATE slots SET state='idle',job=''
                                 WHERE slot=? AND state='quarantined' AND generation=?""",
                              (slot,generation)).rowcount==1

    def status(self) -> list[dict]:
        with self._write() as (db,_):
            rows = db.execute('SELECT slot,state,generation,expires,job FROM slots ORDER BY slot')
            return [dict(slot=name,state=state,generation=generation,
                         expiresAt=expires/1_000_000_000 if expires else 0,job=job)
                    for name,state,generation,expires,job in rows]
