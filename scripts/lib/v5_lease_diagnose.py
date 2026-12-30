"""Host operator snapshot. No remote bridge, subscription changes or settlement authority."""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import sqlite3
import stat
import sys

HOLDS = {
    "host-budget": "宿主资源预算", "test-batch": "开发测试批次", "test-mutex": "测试互斥",
    "build-disk": "构建磁盘", "strict-journal": "严格账务检查", "draining": "排空",
    "strict-binding": "等待远端绑定安全释放",
    "master-inflight": "等待主服务上不可迁移的请求结束",
    "unverified": "容量未确认", "unknown": "其他原因",
}


def pointer_status(root):
    # The pointer describes a candidate, never what any particular container serves.
    directory = root / "platform" / "turn-generations"
    pointer = directory / "current.json"
    try:
        info = pointer.lstat()
        if (directory.parent.is_symlink() or directory.is_symlink() or
                not stat.S_ISREG(info.st_mode) or info.st_size > 1024):
            return "unknown"
        value = json.loads(pointer.read_bytes())
        if isinstance(value, dict):
            if value.get("disabled") is True:
                return "disabled"
            if (value.get("disabled", False) is False and value.get("imageReady") is True
                    and re.fullmatch(r"rel-[0-9a-f]{12}", value.get("release", ""))):
                return "advertised"
    except (OSError, ValueError, TypeError, RecursionError):
        pass
    return "unknown"


def recent_trains(db, now):
    # Exact 72 h by planning time, one vote per train (not one per PR).
    # A retained ride is not a failed release or a rollback.
    rows = db.execute("""
        SELECT t.status, unixepoch(t.finished_at)-unixepoch(t.created_at),
               EXISTS(SELECT 1 FROM event e WHERE e.subject_id=t.id AND e.event='train-capacity-deferred')
        FROM train t WHERE t.resource='deploy:selfhost'
          AND unixepoch(t.created_at) BETWEEN ? AND ?""", (now - 72 * 3600, now)).fetchall()
    elapsed = sorted(seconds for state, seconds, _ in rows
                     if state == 'committed' and seconds is not None and seconds >= 0)
    return {"total": len(rows), "committed": sum(state == "committed" for state, _, _ in rows),
            "failed": sum(state == "failed" and not held for state, _, held in rows),
            "deferred": sum(state == "failed" and held for state, _, held in rows),
            "timed": len(elapsed),
            "p50Sec": elapsed[(len(elapsed)-1)//2] if elapsed else None,
            "p90Sec": elapsed[(len(elapsed)*9-1)//10] if elapsed else None}


def pr_latency(db, now):
    # One observation per promoted verification intent, including outstanding
    # callbacks. Never equate a train finish, ticket fallback or expired
    # notification with delivery to the original session.
    rows = db.execute("""
      SELECT unixepoch(p.created_at), unixepoch(l.updated_at),
             CASE WHEN json_valid(l.result_json) THEN
               CASE WHEN json_extract(l.result_json,'$.prResolution.prNumber')=p.want_pr
                     AND json_extract(l.result_json,'$.prResolution.mergeCommitSha')=l.want_sha
                    THEN unixepoch(json_extract(l.result_json,'$.prResolution.mergedAt')) END
             END,
             CASE WHEN count(o.id)=1 AND min(o.status)='delivered'
                  THEN unixepoch(min(o.delivered_at)) END
        FROM pr_lease p JOIN lease l ON l.id=p.promoted_lease_id AND l.id=p.id
        JOIN release_subscription_v1 s ON s.lease_id=l.id AND s.uid=l.owner_uid
           AND s.session_key=l.callback_session_key AND s.on_success='verify'
        LEFT JOIN outbox o ON o.lease_id=l.id AND o.kind='satisfied'
           AND o.id<>'lease:'||l.id||':runtime-verify'
           AND o.target_kind='session' AND o.target=s.session_key
       WHERE p.resource='deploy:selfhost' AND l.resource=p.resource
         AND p.status='promoted' AND l.status='satisfied' AND p.promoted_sha=l.want_sha
         AND unixepoch(p.created_at) BETWEEN ? AND ?
       GROUP BY p.id""", (now - 86400, now)).fetchall()
    before, after, service, delivery = [], [], [], []
    for start, end, merge, sent in rows:
        if end is None or not start <= end <= now:
            continue
        service.append(end - start)
        if sent is not None and end <= sent <= now:
            delivery.append(sent - start)
        # Missing/mismatched merge evidence leaves that split unmeasured.
        if merge is not None and start <= merge <= end:
            before.append(merge - start)
            after.append(end - merge)

    def p50(values):
        return sorted(values)[(len(values)-1)//2] if values else None

    return {"total": len(rows), "timed": len(service), "splitTimed": len(before),
            "registerToMergeP50Sec": p50(before), "mergeToSatisfiedP50Sec": p50(after),
            "registerToSatisfiedP50Sec": p50(service), "deliveredTimed": len(delivery),
            "registerToDeliveryP50Sec": p50(delivery), "within300Sec": sum(t <= 300 for t in delivery)}


def snapshot(path):
    # Keep this host-only command local to the owner of the private lease ledger.
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
        raise PermissionError
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=0.5)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("BEGIN")

        def one(sql):
            return db.execute(sql, {"resource": "deploy:selfhost"}).fetchone()

        now, stamp = one("SELECT unixepoch(), strftime('%Y-%m-%dT%H:%M:%SZ','now')")

        recent = recent_trains(db, now)
        latency = pr_latency(db, now)

        def age(start):
            return now - start if start is not None and start <= now else None

        prs, pr_since, red = one("""
          SELECT count(*),min(unixepoch(created_at)),count(*) FILTER(WHERE last_error LIKE 'ci-failed:%')
          FROM pr_lease WHERE resource=:resource AND status='waiting'""")
        # Promoted rides inherit PR intent created_at. Use the promotion event, not
        # time spent on CI. Outstanding rides also include those in the open train.
        count, since, hold, held = one("""
          WITH queue AS (
            SELECT id,coalesce((SELECT unixepoch(e.created_at) FROM event e
              WHERE e.subject_id=l.id AND e.event='pr-promoted' ORDER BY seq DESC LIMIT 1),
              unixepoch(l.created_at)) AS ready
            FROM lease l WHERE resource=:resource AND mode='ride' AND status='registered'
          ), oldest AS (SELECT id,ready FROM queue ORDER BY ready,id LIMIT 1)
          SELECT (SELECT count(*) FROM queue),(SELECT ready FROM oldest),
             e.detail,unixepoch(e.created_at)
          FROM (SELECT 1) LEFT JOIN event e ON e.subject_id=(SELECT id FROM oldest)
            AND e.event='capacity-held' ORDER BY e.seq DESC LIMIT 1""")
        train = one("""
          SELECT status,unixepoch(created_at),
              EXISTS(SELECT 1 FROM event WHERE subject_id=t.id AND event='train-capacity-deferred')
          FROM train t WHERE resource=:resource ORDER BY seq DESC LIMIT 1""")
        phase = "none"
        if train:
            if train[0] == "failed" and train[2]:
                phase = "deferred"
            else:
                phase = train[0] if train[0] in (
                    "planned", "building", "cutover", "committed", "failed", "recovery_required"
                ) else "unknown"
        committed, = one("""
          SELECT max(unixepoch(finished_at)) FROM train WHERE resource=:resource AND status='committed'""")
        pending, busy, handoff, capacity, transition, unavailable, oldest = one("""
          SELECT count(*),count(*) FILTER(WHERE o.last_error='in_flight'),
                 count(*) FILTER(WHERE o.last_error='runtime_handoff'),
                 count(*) FILTER(WHERE o.last_error='verify_capacity'),
                 count(*) FILTER(WHERE o.last_error GLOB 'verify_transition:[0-9]*'),
                 count(*) FILTER(WHERE o.last_error='no_transport'),min(unixepoch(o.created_at))
          FROM outbox o JOIN lease l ON l.id=o.lease_id
          WHERE l.resource=:resource AND o.kind='satisfied' AND o.status='pending'
                AND o.target_kind='session'""")
    return {
        "schema": 1, "observedAt": stamp, "trains72h": recent, "verifyRides24h": latency,
        "waitingPr": {"count": prs, "oldestSec": age(pr_since), "ciFailed": red},
        "outstandingRides": {"count": count, "oldestSec": age(since),
                             "oldestLastHold": (hold if hold in HOLDS else "unknown") if hold else None,
                             "holdRecordedAgoSec": age(held)},
        "latestTrain": {"status": phase, "createdAgoSec": age(train[1]) if train else None},
        "lastMasterCommitAgoSec": age(committed),
        "turnPointer": pointer_status(path.parent), "activation": "unverified",
        "successCallbacks": {"pending": pending, "inFlight": busy, "runtimeHandoff": handoff,
                             "verifyCapacity": capacity, "verifyTransition": transition, "noTransport": unavailable, "oldestSec": age(oldest)},
        "acceptance": "unverified",
    }


def duration(seconds):
    if seconds is None:
        return "—"
    m, s = divmod(seconds, 60)
    return f"{m}分{s:02d}秒"


def display(data):
    pr, rides, train = data["waitingPr"], data["outstandingRides"], data["latestTrain"]
    cb, pointer = data["successCallbacks"], data["turnPointer"]
    print(f"个人版发布快照 {data['observedAt']} · 仅供诊断")
    print(f"等合入 {pr['count']}（CI 报错 {pr['ciFailed']}），最久 {duration(pr['oldestSec'])}")
    print(f"未结算搭车 {rides['count']}（含在途），就绪后最久 {duration(rides['oldestSec'])}")
    if rides["oldestLastHold"]:
        print(f"  最早一单上次阻挡：{HOLDS[rides['oldestLastHold']]}，"
              f"记录距今 {duration(rides['holdRecordedAgoSec'])}，非当前探测")
    print(f"最近班次 {train['status']}，创建距今 {duration(train['createdAgoSec'])}；"
          f"上次主服务切流提交距今 {duration(data['lastMasterCommitAgoSec'])}")
    recent = data["trains72h"]
    print(f"近72小时发车 {recent['total']} 班，提交 {recent['committed']}，"
          f"失败 {recent['failed']}，延期 {recent['deferred']}；成功班次耗时"
          f"（{recent['timed']} 班）P50 {duration(recent['p50Sec'])} / P90 {duration(recent['p90Sec'])}")
    times = data["verifyRides24h"]
    if times["total"]:
        print(f"近24小时登记且主服务已上线的验收票 {times['total']} 张："
              f"登记→上线 P50 {duration(times['registerToSatisfiedP50Sec'])}（可计时 {times['timed']} 张）；"
              f"登记→合入 / 合入→上线 P50 {duration(times['registerToMergeP50Sec'])} / "
              f"{duration(times['mergeToSatisfiedP50Sec'])}（可拆分 {times['splitTimed']} 张）")
        print(f"  原会话回调可计时 {times['deliveredTimed']} 张，登记→送达 P50 "
              f"{duration(times['registerToDeliveryP50Sec'])}；已证实 5 分钟内送达 {times['within300Sec']} 张")
    meaning = {"disabled": "已禁用", "advertised": "已发布候选", "unknown": "无法确认"}
    print(f"回合指针 {pointer}（{meaning[pointer]}），容器是否生效仍需核对")
    print(f"待投递的上线回调 {cb['pending']}（in_flight {cb['inFlight']}，"
          f"等待运行时交接 {cb['runtimeHandoff']}，等待验收名额 {cb['verifyCapacity']}，等待下一班 {cb['verifyTransition']}，连接未就绪 {cb['noTransport']}），"
          f"最久 {duration(cb['oldestSec'])}；投递不代表验收完成")
    if (cb["oldestSec"] or 0) >= 300:
        print("  上线回调已等待至少 5 分钟，请核对实际回合版本和在途会话")


if __name__ == "__main__":
    if sys.argv[1:] not in ([], ["--json"]):
        print("用法：oc-lease diagnose [--json]", file=sys.stderr)
        sys.exit(2)
    try:
        data = snapshot(Path(os.environ["OC_V5_LEASE_DB"]).absolute())
    except (OSError, ValueError, KeyError, sqlite3.Error):
        print("宿主租约账本不可读或版本不兼容；未确认发布状态", file=sys.stderr)
        sys.exit(2)
    if sys.argv[1:]:
        print(json.dumps(data, separators=(",", ":")))
    else:
        display(data)
