import csv
from io import StringIO

from tests.workflow_support import create_course, login_role, staff


URL = "/api/admin/audit/export"


def test_auditor_exports_all_matching_rows_and_records_the_download(staff):
    teacher_id = staff["teacher"]["user_id"]
    create_course(staff, name="=数据结构")
    create_course(staff, "c2")
    auditor, headers = login_role(staff, "auditor", "auditor")
    with staff["db"].transaction() as con:
        con.executemany(
            "INSERT INTO main.audit_log (log_id,actor,action,course_id,eps_cost_micros,ts) VALUES (?,?,?,?,?,?)",
            [
                (f"csv-{i}", teacher_id, "statistics.publish" if i % 2 else "statistics.read", "c1",
                 100000 if i % 2 else 0, f"2001-01-01T16:{i % 60:02}:00.{i:06}Z")
                for i in range(63)
            ] + [
                ("wrong-day", teacher_id, "statistics.publish", "c1", 100000, "2001-01-01T15:59:59Z"),
                ("wrong-course", teacher_id, "statistics.publish", "c2", 100000, "2001-01-01T16:00:00Z"),
                ("wrong-actor", staff["admin"]["user_id"], "statistics.read", "c1", 0, "2001-01-01T16:00:00Z"),
                ("wrong-action", teacher_id, "export.csv", "c1", 0, "2001-01-01T16:00:00Z"),
            ],
        )
    response = auditor.post(URL, headers=headers, json={
        "from": "2001-01-02", "to": "2001-01-02", "course": "c1",
        "columns": {"actor": [f"account:{teacher_id}"], "action": ["发布统计", "读取统计"],
                    "target": ["course:c1"], "cost": ["0", "0.1"]},
    })
    assert response.status_code == 200
    assert response.mimetype == "text/csv"
    assert "attachment;" in response.headers["Content-Disposition"]
    assert response.data.startswith(b"\xef\xbb\xbf")
    records = list(csv.DictReader(StringIO(response.data.decode("utf-8-sig"))))
    assert len(records) == 63
    assert records[0]["时间"] == "2001-01-02T00:59:00.000059+08:00"
    assert {row["动作"] for row in records} == {"读取统计", "发布统计"}
    assert {row["课程编号"] for row in records} == {"c1"}
    assert {row["对象"] for row in records} == {"'=数据结构"}
    assert {row["统计类型"] for row in records} == {"课程聚合快照"}
    assert {row["消耗 ε"] for row in records} == {"0", "0.1"}
    latest = auditor.get("/api/admin/audit?course=c1&limit=1").json["data"]["entries"][0]
    assert latest["action"] == "导出审计CSV"
    assert latest["actor"] == "auditor" and latest["epsCost"] == 0


def test_only_audit_roles_can_export_and_rejected_exports_do_not_log_success(staff):
    teacher, headers = login_role(staff)
    assert teacher.post(URL, json={}, headers=headers).status_code == 403
    assert staff["app"].test_client().post(URL, json={}).status_code == 401
    assert staff["client"].post(URL, json={}).status_code == 403
    assert staff["client"].post(URL, json={"limit": 50}, headers=staff["headers"]).status_code == 400
    with staff["db"].read_current() as con:
        assert not con.execute("SELECT 1 FROM main.audit_log WHERE action='audit.export.csv'").fetchone()
    response = staff["client"].post(URL, json={}, headers=staff["headers"])
    assert response.status_code == 200
    assert all(row["动作"] != "导出审计CSV"
               for row in csv.DictReader(StringIO(response.data.decode("utf-8-sig"))))


def test_audit_export_accepts_more_selected_actors_than_a_regular_json_request(staff):
    actors = [f"{i:032x}" for i in range(400)]
    with staff["db"].transaction() as con:
        con.executemany(
            "INSERT INTO main.audit_log (log_id,actor,action) VALUES (?,?,'auth.login')",
            [(f"bulk-{actor}", actor) for actor in actors],
        )
    response = staff["client"].post(
        URL, headers=staff["headers"], json={"columns": {"actor": [f"account:{actor}" for actor in actors]}},
    )
    assert response.status_code == 200
    assert {row["用户ID"] for row in csv.DictReader(StringIO(response.data.decode("utf-8-sig")))} == set(actors)
