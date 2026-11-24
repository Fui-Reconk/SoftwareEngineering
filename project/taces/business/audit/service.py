"""Role-controlled audit projection; no evaluation text or staff secrets."""

import csv
from datetime import datetime, time, timedelta, timezone
import hashlib
import hmac
from io import StringIO
import json
import re
import sqlite3
from time import monotonic

from taces.business.auth.policy import require_permission
from taces.business.auth.service import invalid
from taces.business.common import identifier, write_audit
from taces.business.errors import ServiceError
from taces.business.export.service import csv_cell
from taces.business.filter_cursor import cursor_number, cursor_pair
from taces.business.timezone import SHANGHAI, shanghai_stamp


ACTIONS = {"account.create": "创建账号", "account.update": "修改账号", "account.password": "修改密码",
           "auth.login": "登录", "auth.logout": "退出登录", "access.denied": "拒绝访问",
           "course.create": "创建课程", "course.update": "修改课程", "codes.issue": "发行评价码",
           "term.create": "创建学期", "term.delete": "删除学期",
           "statistics.publish": "发布统计", "statistics.read": "读取统计", "statistics.refused": "暂缓发布",
           "privacy.configure": "修改隐私参数", "export.csv": "导出CSV", "export.pdf": "导出PDF",
           "audit.export.csv": "导出审计CSV"}

CSV_FIELDS = ("时间", "操作者", "用户ID", "动作", "对象", "课程编号", "目标账号ID", "统计类型", "消耗 ε")
STATISTICS_ACTIONS = {"发布统计", "读取统计", "暂缓发布", "导出CSV", "导出PDF"}

FILTER_SNAPSHOT_BATCH = 1_000
FILTER_SNAPSHOT_SECONDS = 2.0


def date_bound(value, *, end=False):
    try:
        if any(len(digits) > 6 for digits in re.findall(r"[.,]([0-9]+)", value)):
            raise ValueError
        is_date = re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value) is not None
        if is_date:
            instant = datetime.combine(datetime.fromisoformat(value).date(), time(), SHANGHAI)
            if end:
                instant += timedelta(days=1)
        else:
            instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
            if instant.tzinfo is None or instant.utcoffset() is None:
                raise ValueError
        return instant.astimezone(timezone.utc), is_date and end
    except (ValueError, OverflowError):
        raise invalid("日期须为有效的本地日期或带时区ISO时间。") from None


def page_number(value, minimum, maximum):
    if not re.fullmatch(r"[0-9]{1,10}", value):
        raise invalid("分页参数不合法。")
    result = int(value)
    if not minimum <= result <= maximum:
        raise invalid("分页参数不合法。")
    return result


def epoch_micros(value):
    """Integer comparison avoids SQLite julianday's millisecond rounding."""
    try:
        instant = datetime.fromisoformat(value.replace("Z", "+00:00"))
        if instant.tzinfo is None:
            instant = instant.replace(tzinfo=timezone.utc)
        delta = instant.astimezone(timezone.utc) - datetime(1970, 1, 1, tzinfo=timezone.utc)
        return (delta.days * 86400 + delta.seconds) * 1_000_000 + delta.microseconds
    except (ValueError, OverflowError):
        return None


def export_options(entry):
    """Use the same column values as the audit table's filter controls."""
    actor = f"account:{entry['actorId']}" if entry["actorId"] else f"label:{entry['actor']}"
    change = entry["accountChange"]
    if change:
        target = f"change:{change['from']}\x1f{change['to']}\x1f{entry['targetId'] or ''}"
    elif entry["courseId"]:
        target = f"course:{entry['courseId']}"
    elif entry["targetId"]:
        target = f"account:{entry['targetId']}"
    else:
        target = f"label:{entry['target'] or '-'}"
    cost = f"{entry['epsCost']:.6f}".rstrip("0").rstrip(".")
    return {"actor": actor, "action": entry["action"], "target": target, "cost": cost}


class AuditService:
    def __init__(self, database, auth):
        self.database = database
        self.auth = auth

    def list(self, token, filters, *, snapshot=False, unpaginated=False):
        with self.auth._operation(token, "audit.read") as (con, actor):
            require_permission(actor, "audit:read")
            paged = not snapshot and not unpaginated
            allowed = {"from", "to", "course"}
            if snapshot:
                allowed.update(("watermark", "before"))
            elif paged:
                allowed.update(("limit", "offset"))
            if filters.keys() - allowed:
                raise invalid()
            watermark, before = cursor_pair(filters) if snapshot else (None, None)
            start = date_bound(filters["from"])[0] if filters.get("from") else None
            end, exclusive = date_bound(filters["to"], end=True) if filters.get("to") else (None, False)
            if start and end and (start > end or (exclusive and start == end)):
                raise invalid("起始日期不能晚于结束日期。")
            conditions, values = [], []
            con.create_function("audit_micros", 1, epoch_micros, deterministic=True)
            if start:
                conditions.append("audit_micros(l.ts)>=?")
                values.append(epoch_micros(start.isoformat()))
            if end:
                conditions.append("audit_micros(l.ts)" + ("<" if exclusive else "<=") + "?")
                values.append(epoch_micros(end.isoformat()))
            if filters.get("course"):
                conditions.append("l.course_id=?")
                values.append(identifier(filters["course"]))
            if snapshot:
                deadline = monotonic() + FILTER_SNAPSHOT_SECONDS
                con.set_progress_handler(lambda: int(monotonic() > deadline), 1000)
            try:
                next_cursor = None
                if snapshot:
                    if watermark is None:
                        watermark = con.execute("SELECT MAX(rowid) FROM main.audit_log").fetchone()[0]
                    ids = [] if watermark is None else con.execute(
                        "SELECT rowid FROM main.audit_log WHERE rowid<=?" +
                        (" AND rowid<?" if before is not None else "") +
                        " ORDER BY rowid DESC LIMIT ?",
                        (watermark, before, FILTER_SNAPSHOT_BATCH + 1) if before is not None
                        else (watermark, FILTER_SNAPSHOT_BATCH + 1),
                    ).fetchall()
                    scanned = ids[:FILTER_SNAPSHOT_BATCH]
                    if len(ids) > FILTER_SNAPSHOT_BATCH:
                        next_cursor = str(scanned[-1][0])
                    if scanned:
                        conditions.extend(("l.rowid<=?", "l.rowid>=?"))
                        values.extend((scanned[0][0], scanned[-1][0]))
                where = " WHERE " + " AND ".join(conditions) if conditions else ""
                source = "main.audit_log l NOT INDEXED" if snapshot else "main.audit_log l"
                query = ("SELECT l.rowid AS audit_rowid,l.*,a.username,c.name,t.username AS target_username FROM " + source +
                    " LEFT JOIN identity.account a ON a.user_id=l.actor "
                    "LEFT JOIN main.course c ON c.course_id=l.course_id "
                    "LEFT JOIN identity.account t ON t.user_id=CASE WHEN instr(l.action,':')>0 "
                    "THEN substr(l.action,instr(l.action,':')+1) ELSE '' END" + where +
                    (" ORDER BY l.rowid DESC" if snapshot else " ORDER BY audit_micros(l.ts) DESC,l.rowid DESC"))
                if paged:
                    limit = page_number(filters.get("limit", "50"), 1, 100)
                    offset = page_number(filters.get("offset", "0"), 0, 2**31 - 1)
                    query += " LIMIT ? OFFSET ?"
                    values.extend((limit + 1, offset))
                rows = [] if snapshot and not scanned else con.execute(query, values).fetchall()
                courses = [dict(row) for row in con.execute("SELECT course_id,name FROM main.course ORDER BY course_id")] if paged else []
            except sqlite3.OperationalError as error:
                if snapshot and "interrupted" in str(error).lower():
                    raise ServiceError(503, "FILTER_SNAPSHOT_TIMEOUT", "读取留痕耗时过长，请先按日期或课程缩小范围后再筛选。") from None
                raise
            finally:
                if snapshot:
                    con.set_progress_handler(None, 0)
        # Release each short read transaction before formatting the rows.
        entries = []
        for row in (rows[:limit] if paged else rows):
            action, _, target = row["action"].partition(":")
            account_target = target if action in {"account.create", "account.update", "account.password"} else ""
            term_target = target if action in {"term.create", "term.delete"} and re.fullmatch(r"(?!0000)[0-9]{4}[春秋]", target) else ""
            account_change = None
            if action == "account.update" and row["stat_type"]:
                try:
                    candidate = json.loads(row["stat_type"])
                    if (isinstance(candidate, dict) and set(candidate) == {"from", "to"}
                            and all(isinstance(value, str) and re.fullmatch(r"[a-z0-9_.-]{3,64}", value)
                                    for value in candidate.values())):
                        account_change = candidate
                except (TypeError, ValueError):
                    pass
            entry = {"at": shanghai_stamp(row["ts"]),
                "actor": row["username"] or ("系统" if row["actor"] == "system:bootstrap" else "历史账号"),
                "actorId": row["actor"] if re.fullmatch(r"[a-f0-9]{32}", row["actor"]) else None,
                "action": ACTIONS.get(action, "历史操作"), "target": row["name"] or term_target or (row["target_username"] if row["target_username"] is not None else "系统"),
                "targetId": account_target if re.fullmatch(r"[a-f0-9]{32}", account_target) else None,
                "courseId": row["course_id"],
                "accountChange": account_change,
                "epsCost": row["eps_cost_micros"] / 1_000_000}
            if snapshot:
                entry.update(sortMicros=str(epoch_micros(row["ts"])), sortRowid=str(row["audit_rowid"]))
            entries.append(entry)
        if snapshot:
            return {"entries": entries, "next": next_cursor, "watermark": str(watermark or 0)}
        if unpaginated:
            return {"entries": entries}
        return {"entries": entries, "next": offset + limit if len(rows) > limit else None, "courses": courses}

    def export_csv(self, token, body):
        filters = {key: value for key, value in body.items() if key != "columns"}
        columns = body.get("columns", {})
        if (any(not isinstance(value, str) for value in filters.values())
                or not isinstance(columns, dict) or columns.keys() - {"actor", "action", "target", "cost"}
                or any(not isinstance(values, list) or any(not isinstance(value, str) for value in values)
                       for values in columns.values())):
            raise invalid()
        selected = {key: set(values) for key, values in columns.items() if values}
        entries = self.list(token, filters, unpaginated=True)["entries"]
        buffer = StringIO(newline="")
        writer = csv.writer(buffer)
        writer.writerow(CSV_FIELDS)
        for entry in entries:
            options = export_options(entry)
            if any(options[key] not in values for key, values in selected.items()):
                continue
            change = entry["accountChange"]
            target = f"{change['from']} → {change['to']}" if change else entry["target"] or "-"
            writer.writerow(map(csv_cell, (
                entry["at"], entry["actor"], entry["actorId"], entry["action"], target,
                entry["courseId"], entry["targetId"],
                "课程聚合快照" if entry["action"] in STATISTICS_ACTIONS else "",
                options["cost"],
            )))
        content = buffer.getvalue().encode("utf-8-sig")
        with self.auth._operation(token, "audit.export.csv", write=True) as (con, actor):
            require_permission(actor, "audit:read")
            write_audit(con, actor["user_id"], "audit.export.csv", course_id=filters.get("course") or None)
        return content, f"审计留痕_{datetime.now(SHANGHAI):%Y%m%d_%H%M%S}.csv"

    def filter_labels(self, token, body):
        if not isinstance(body, dict) or set(body) != {"rowids"} or not isinstance(body["rowids"], list):
            raise invalid()
        if not 1 <= len(body["rowids"]) <= 200:
            raise invalid("筛选名称请求须包含 1–200 条留痕。")
        rowids = {cursor_number(value) for value in body["rowids"]}
        with self.auth._operation(token, "audit.read") as (con, actor):
            require_permission(actor, "audit:read")
            revision_key = hashlib.sha256(("taces-audit-revision-key:" + actor["password_hash"]).encode("utf-8")).digest()
            deadline = monotonic() + FILTER_SNAPSHOT_SECONDS
            con.set_progress_handler(lambda: int(monotonic() > deadline), 1000)
            try:
                placeholders = ','.join('?' for _ in rowids)
                witnesses = con.execute(
                    f"SELECT rowid AS audit_rowid,actor,action,course_id FROM main.audit_log WHERE rowid IN ({placeholders})",
                    tuple(rowids),
                ).fetchall()
                if len(witnesses) != len(rowids):
                    raise invalid("部分留痕不存在，请重新加载筛选数据。")
                all_accounts = con.execute("SELECT user_id,username FROM identity.account ORDER BY user_id").fetchall()
                all_courses = con.execute("SELECT course_id,name FROM main.course ORDER BY course_id").fetchall()
            except sqlite3.OperationalError as error:
                if "interrupted" in str(error).lower():
                    raise ServiceError(503, "FILTER_SNAPSHOT_TIMEOUT", "读取筛选名称耗时过长，请缩小日期或课程范围后重试。") from None
                raise
            finally:
                con.set_progress_handler(None, 0)
        accounts = {row["user_id"]: row["username"] for row in all_accounts}
        courses = {row["course_id"]: row["name"] for row in all_courses}
        witnessed_accounts, witnessed_courses = set(), set()
        for row in witnesses:
            if re.fullmatch(r"[a-f0-9]{32}", row["actor"]):
                witnessed_accounts.add(row["actor"])
            action, _, target = row["action"].partition(":")
            if action in {"account.create", "account.update", "account.password"} and re.fullmatch(r"[a-f0-9]{32}", target):
                witnessed_accounts.add(target)
            if row["course_id"]:
                witnessed_courses.add(row["course_id"])
        digest = hmac.new(revision_key, b"taces-audit-labels-v1:" + token.encode("ascii"), hashlib.sha256)
        for group, rows in ((b"accounts", all_accounts), (b"courses", all_courses)):
            digest.update(group)
            for row in rows:
                for value in row:
                    encoded = value.encode("utf-8")
                    digest.update(len(encoded).to_bytes(4, "big"))
                    digest.update(encoded)
        return {"accounts": {value: accounts.get(value) for value in witnessed_accounts},
                "courses": {value: courses.get(value) for value in witnessed_courses}, "revision": digest.hexdigest()}
