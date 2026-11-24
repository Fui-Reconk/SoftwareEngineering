from tests.integration.test_statistics import seed_responses
from tests.workflow_support import create_course, login_role, staff


URL = "/api/admin/budgets"


def test_admin_and_auditor_see_each_courses_current_budget(staff):
    admin = staff["client"]
    assert admin.get(URL).json["data"] == {"budgets": []}
    create_course(staff, name="数据结构")
    create_course(staff, "c2", name="软件工程", term="2026春")
    seed_responses(staff)
    teacher, _ = login_role(staff)
    auditor, _ = login_role(staff, "auditor", "auditor")

    assert admin.patch("/api/admin/config", json={"epsilon": .123456}, headers=staff["headers"]).status_code == 200
    assert teacher.get("/api/courses/c1/statistics").json["data"]["charged"] is True
    assert admin.patch("/api/admin/config", json={"epsilonTotal": .5}, headers=staff["headers"]).status_code == 200
    expected = {"budgets": [
        {"course_id": "c1", "name": "数据结构", "term": "2026秋", "total": .5, "used": .123456, "remaining": .376544},
        {"course_id": "c2", "name": "软件工程", "term": "2026春", "total": .5, "used": 0, "remaining": .5},
    ]}
    assert admin.get(URL).json["data"] == expected
    assert auditor.get(URL).json["data"] == expected
    assert teacher.get(URL).status_code == 403
    assert staff["app"].test_client().get(URL).status_code == 401


def test_course_without_a_ledger_is_listed_without_inventing_a_balance(staff):
    with staff["db"].transaction() as con:
        con.execute("INSERT INTO main.course VALUES ('legacy','历史课程',?,'旧学期')",
                    (staff["teacher"]["user_id"],))
    assert staff["client"].get(URL).json["data"] == {"budgets": [
        {"course_id": "legacy", "name": "历史课程", "term": "旧学期",
         "total": None, "used": None, "remaining": None},
    ]}
    with staff["db"].read_current() as con:
        assert con.execute("SELECT COUNT(*) FROM main.budget_ledger").fetchone()[0] == 0
