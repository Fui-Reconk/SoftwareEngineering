from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from taces.business.courses.service import CourseService
from taces.business.errors import ServiceError
from tests.integration.test_statistics import seed_responses
from tests.integration.test_exports import csv_values
from tests.workflow_support import staff, course_body, create_course, login_role


def test_term_list_counts_courses_and_includes_legacy_labels(staff):
    create_course(staff, 'c1', term='2026秋')
    create_course(staff, 'c2', term='2026秋')
    create_course(staff, 'c3', term='2025春')
    with staff['db'].transaction() as con:
        con.execute("UPDATE main.course SET term='旧学期' WHERE course_id='c3'")
    staff['client'].post('/api/admin/terms', json={'year': 2027, 'season': '春'}, headers=staff['headers'])
    data = staff['client'].get('/api/admin/terms').json['data']
    assert data['terms'] == ['2027春', '2026秋', '2025春']
    assert data['course_counts'] == {'2027春': 0, '2026秋': 2, '2025春': 0}
    assert data['legacy_terms'] == [{'term': '旧学期', 'course_count': 1}]


def test_delete_only_unused_term_and_record_audit(staff):
    create_course(staff, term='2026秋')
    client, headers = staff['client'], staff['headers']
    client.post('/api/admin/terms', json={'year': 2027, 'season': '春'}, headers=headers)
    used = client.delete('/api/admin/terms/2026秋', headers=headers)
    assert used.status_code == 409 and used.json['error']['code'] == 'TERM_IN_USE'
    assert client.get('/api/admin/courses').json['data']['courses'][0]['term'] == '2026秋'
    removed = client.delete('/api/admin/terms/2027春', headers=headers)
    assert removed.status_code == 200 and removed.json['data'] == {'deleted': '2027春'}
    assert client.get('/api/admin/terms').json['data']['terms'] == ['2026秋']
    audit = client.get('/api/admin/audit').json['data']['entries']
    assert sum(entry['action'] == '删除学期' and entry['target'] == '2027春' for entry in audit) == 1
    assert client.delete('/api/admin/terms/2027春', headers=headers).status_code == 404
    assert client.delete('/api/admin/terms/旧学期', headers=headers).status_code == 400


def test_term_deletion_requires_admin_and_csrf(staff):
    client, headers = staff['client'], staff['headers']
    client.post('/api/admin/terms', json={'year': 2027, 'season': '春'}, headers=headers)
    assert client.delete('/api/admin/terms/2027春').status_code == 403
    assert staff['app'].test_client().delete('/api/admin/terms/2027春').status_code == 401
    for role in ('teacher', 'auditor'):
        other, other_headers = login_role(staff, role, role)
        assert other.delete('/api/admin/terms/2027春', headers=other_headers).status_code == 403
    assert client.get('/api/admin/terms').json['data']['terms'] == ['2027春']


def test_deleting_an_unused_term_preserves_previous_published_snapshots(staff):
    create_course(staff, term='2026秋')
    seed_responses(staff)
    teacher, _ = login_role(staff)
    snapshot = teacher.get('/api/courses/c1/statistics').json['data']
    assert snapshot['term'] == '2026秋'
    assert staff['client'].patch('/api/admin/courses/c1', json={'term': '2027春'},
                                 headers=staff['headers']).status_code == 200
    assert staff['client'].delete('/api/admin/terms/2026秋', headers=staff['headers']).status_code == 200
    exported = csv_values(teacher.get('/api/courses/c1/export?format=csv&publication=' + snapshot['publicationId']))
    assert exported['term'] == '2026秋' and exported['publicationId'] == snapshot['publicationId']


def test_term_deletion_is_rolled_back_when_audit_fails(staff, monkeypatch):
    import sqlite3
    import taces.business.courses.service as module
    staff['client'].post('/api/admin/terms', json={'year': 2027, 'season': '春'}, headers=staff['headers'])
    def fail(*args, **kwargs):
        raise sqlite3.OperationalError('injected audit failure')
    monkeypatch.setattr(module, 'write_audit', fail)
    assert staff['client'].delete('/api/admin/terms/2027春', headers=staff['headers']).status_code == 503
    assert staff['client'].get('/api/admin/terms').json['data']['terms'] == ['2027春']


def test_concurrent_course_creation_and_term_deletion_never_orphans_course(staff):
    staff['client'].post('/api/admin/terms', json={'year': 2026, 'season': '秋'}, headers=staff['headers'])
    barrier = Barrier(2)
    def create():
        barrier.wait(timeout=5)
        return CourseService(staff['db'], staff['auth']).create(staff['token'], course_body(staff))
    def delete():
        barrier.wait(timeout=5)
        try:
            return CourseService(staff['db'], staff['auth']).delete_term(staff['token'], '2026秋')
        except ServiceError as error:
            assert error.status == 409 and error.code == 'TERM_IN_USE'
            return None
    with ThreadPoolExecutor(max_workers=2) as pool:
        future_create, future_delete = pool.submit(create), pool.submit(delete)
        assert future_create.result()['term'] == '2026秋'
        future_delete.result()
    with staff['db'].read_current() as con:
        assert con.execute("SELECT count(*) FROM main.course WHERE term='2026秋'").fetchone()[0] == 1
        assert con.execute("SELECT count(*) FROM main.academic_term WHERE term='2026秋'").fetchone()[0] == 1
