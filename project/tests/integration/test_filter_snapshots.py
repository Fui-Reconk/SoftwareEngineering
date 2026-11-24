from uuid import uuid4
from concurrent.futures import ThreadPoolExecutor
from threading import Event

from tests.workflow_support import create_course, login_role, staff


def test_account_filter_snapshot_is_complete_and_admin_only(staff):
    with staff['db'].transaction() as con:
        source = con.execute('SELECT password_hash, created_at FROM identity.account LIMIT 1').fetchone()
        con.executemany(
            'INSERT INTO identity.account (user_id, username, password_hash, role, is_active, created_at, display_name) '
            'VALUES (?, ?, ?, ?, ?, ?, ?)',
            [(uuid4().hex, f'bulk_{i:03}', source['password_hash'], 'teacher', 1, source['created_at'], f'教师{i}')
             for i in range(105)],
        )
    client = staff['client']
    result = client.get('/api/admin/accounts/filter-snapshot')
    assert result.status_code == 200
    page = result.json['data']
    accounts = page['accounts']
    with staff['db'].transaction() as con:
        con.execute("UPDATE identity.account SET username='aaa_late' WHERE username='bulk_000'")
        con.execute(
            'INSERT INTO identity.account (user_id, username, password_hash, role, is_active, created_at, display_name) '
            'VALUES (?, ?, ?, ?, ?, ?, ?)',
            (uuid4().hex, 'new_after_snapshot', source['password_hash'], 'teacher', 1, source['created_at'], '新账号'),
        )
    assert len(accounts) == 107
    assert any(account['username'] == 'bulk_104' for account in accounts)
    assert any(account['username'] == 'bulk_000' for account in accounts)
    assert all(account['username'] != 'new_after_snapshot' for account in accounts)
    assert len({account['user_id'] for account in accounts}) == len(accounts)
    assert all('password_hash' not in account for account in accounts)
    assert client.get('/api/admin/accounts/filter-snapshot?limit=50').status_code == 400
    assert client.get('/api/admin/accounts/filter-snapshot?watermark=4').status_code == 400
    teacher, _ = login_role(staff)
    assert teacher.get('/api/admin/accounts/filter-snapshot').status_code == 403
    assert staff['app'].test_client().get('/api/admin/accounts/filter-snapshot').status_code == 401


def test_account_filter_snapshot_keeps_one_consistent_read_and_releases_it_before_formatting(staff, monkeypatch):
    import taces.business.auth.service as auth_module
    with staff['db'].transaction() as con:
        source = con.execute('SELECT password_hash, created_at FROM identity.account LIMIT 1').fetchone()
        con.executemany(
            'INSERT INTO identity.account (user_id, username, password_hash, role, is_active, created_at, display_name) '
            'VALUES (?, ?, ?, ?, ?, ?, ?)',
            [(uuid4().hex, username, source['password_hash'], 'teacher', 1, source['created_at'], username)
             for username in ('old_name', 'other_name')],
        )
    formatting, resume = Event(), Event()
    original = auth_module.public_account
    def slow_public(row):
        if not formatting.is_set():
            formatting.set()
            assert resume.wait(5)
        return original(row)
    monkeypatch.setattr(auth_module, 'public_account', slow_public)
    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(staff['auth'].account_filter_snapshot, staff['token'], {})
        assert formatting.wait(5)
        try:
            with staff['db'].transaction() as con:
                con.execute("UPDATE identity.account SET username='new_name' WHERE username='old_name'")
                con.execute("UPDATE identity.account SET username='old_name' WHERE username='other_name'")
        finally:
            resume.set()
        names = [account['username'] for account in future.result()['accounts']]
    assert 'old_name' in names and 'other_name' in names and 'new_name' not in names
    assert len(names) == len(set(names))


def test_concurrent_account_snapshot_reads_are_bounded_after_permission_checks(staff):
    import taces.business.auth.service as auth_module
    teacher, _ = login_role(staff)
    with auth_module.ACCOUNT_FILTER_LOCK:
        denied = teacher.get('/api/admin/accounts/filter-snapshot')
        busy = staff['client'].get('/api/admin/accounts/filter-snapshot')
    assert denied.status_code == 403
    assert busy.status_code == 503
    assert busy.json['error']['code'] == 'FILTER_SNAPSHOT_BUSY'
    assert staff['client'].get('/api/admin/accounts/filter-snapshot').status_code == 200


def test_audit_filter_snapshot_applies_existing_filters_and_auditor_permission(staff, monkeypatch):
    import taces.business.audit.service as audit_module
    monkeypatch.setattr(audit_module, 'FILTER_SNAPSHOT_BATCH', 40)
    create_course(staff, 'c1')
    create_course(staff, 'c2')
    with staff['db'].transaction() as con:
        con.executemany(
            'INSERT INTO main.audit_log (log_id, actor, action, course_id, ts) VALUES (?, ?, ?, ?, ?)',
            [(uuid4().hex, staff['teacher']['user_id'], 'statistics.read', 'c1', '2026-11-02T10:00:00Z')
             for _ in range(105)]
            + [(uuid4().hex, staff['teacher']['user_id'], 'statistics.read', 'c2', '2026-11-02T10:00:00Z')],
        )
    auditor, _ = login_role(staff, 'auditor', 'auditor')
    params = {'course': 'c1', 'from': '2026-11-02', 'to': '2026-11-02'}
    result = auditor.get('/api/admin/audit/filter-snapshot', query_string=params)
    assert result.status_code == 200
    page = result.json['data']
    assert 'courses' not in page
    entries = page['entries'][:]
    watermark = page['watermark']
    with staff['db'].transaction() as con:
        con.execute('INSERT INTO main.audit_log (log_id, actor, action, course_id, ts) VALUES (?, ?, ?, ?, ?)',
                    (uuid4().hex, staff['teacher']['user_id'], 'statistics.publish', 'c1', '2026-11-02T10:00:00Z'))
    while page['next'] is not None:
        page = auditor.get('/api/admin/audit/filter-snapshot', query_string={
            **params, 'watermark': watermark, 'before': page['next'],
        }).json['data']
        assert page['watermark'] == watermark
        entries.extend(page['entries'])
    assert len(entries) == 105
    assert all(entry['action'] == '读取统计' and entry['sortMicros'].isdigit() for entry in entries)
    assert auditor.get('/api/admin/audit/filter-snapshot?limit=50').status_code == 400
    teacher, _ = login_role(staff)
    assert teacher.get('/api/admin/audit/filter-snapshot').status_code == 403


def test_audit_snapshot_scans_all_windows_even_when_some_have_no_matches(staff, monkeypatch):
    import taces.business.audit.service as audit_module
    create_course(staff, 'c1')
    create_course(staff, 'c2')
    with staff['db'].transaction() as con:
        con.executemany(
            'INSERT INTO main.audit_log (log_id, actor, action, course_id) VALUES (?, ?, ?, ?)',
            [(uuid4().hex, staff['teacher']['user_id'], 'statistics.read', 'c1')]
            + [(uuid4().hex, staff['teacher']['user_id'], 'statistics.read', 'c2') for _ in range(5)],
        )
    monkeypatch.setattr(audit_module, 'FILTER_SNAPSHOT_BATCH', 2)
    result = staff['client'].get('/api/admin/audit/filter-snapshot?course=c1')
    page = result.json['data']
    assert page['entries'] == [] and page['next'] is not None
    found, watermark = [], page['watermark']
    while page['next'] is not None:
        page = staff['client'].get('/api/admin/audit/filter-snapshot', query_string={
            'course': 'c1', 'watermark': watermark, 'before': page['next'],
        }).json['data']
        found.extend(page['entries'])
    assert sum(entry['action'] == '读取统计' for entry in found) == 1


def test_audit_filter_snapshot_stops_expensive_reads_and_releases_the_database(staff, monkeypatch):
    import taces.business.audit.service as audit_module
    create_course(staff, 'c1')
    with staff['db'].transaction() as con:
        con.executemany(
            'INSERT INTO main.audit_log (log_id, actor, action, course_id) VALUES (?, ?, ?, ?)',
            [(uuid4().hex, staff['teacher']['user_id'], 'statistics.read', 'c1') for _ in range(200)],
        )
    monkeypatch.setattr(audit_module, 'FILTER_SNAPSHOT_SECONDS', -1)
    result = staff['client'].get('/api/admin/audit/filter-snapshot?course=c1')
    assert result.status_code == 503
    assert result.json['error']['code'] == 'FILTER_SNAPSHOT_TIMEOUT'
    with staff['db'].transaction() as con:
        con.execute('INSERT INTO main.audit_log (log_id, actor, action) VALUES (?, ?, ?)',
                    (uuid4().hex, staff['admin']['user_id'], 'auth.login'))


def test_audit_snapshot_cursors_support_sparse_large_rowids_and_microseconds(staff, monkeypatch):
    import taces.business.audit.service as audit_module
    monkeypatch.setattr(audit_module, 'FILTER_SNAPSHOT_BATCH', 2)
    large = 2**53 + 7
    with staff['db'].transaction() as con:
        con.executemany(
            'INSERT INTO main.audit_log (rowid, log_id, actor, action, ts) VALUES (?, ?, ?, ?, ?)',
            [(large, uuid4().hex, staff['admin']['user_id'], 'auth.login', '2026-11-02T10:00:00.000002Z'),
             (large + 1, uuid4().hex, staff['admin']['user_id'], 'auth.login', '2026-11-02T10:00:00.000001Z'),
             (-7, uuid4().hex, staff['admin']['user_id'], 'auth.login', '2026-11-02T10:00:00.000001Z')],
        )
    client = staff['client']
    page = client.get('/api/admin/audit/filter-snapshot').json['data']
    watermark, entries = page['watermark'], page['entries'][:]
    while page['next'] is not None:
        page = client.get('/api/admin/audit/filter-snapshot', query_string={
            'watermark': watermark, 'before': page['next'],
        }).json['data']
        entries.extend(page['entries'])
    ids = [entry['sortRowid'] for entry in entries]
    assert len(ids) == len(set(ids))
    assert {str(large), str(large + 1), '-7'} <= set(ids)
    times = {entry['sortRowid']: int(entry['sortMicros']) for entry in entries}
    assert times[str(large)] == times[str(large + 1)] + 1
    assert client.get('/api/admin/audit/filter-snapshot?watermark=5').status_code == 400
    assert client.get('/api/admin/audit/filter-snapshot?watermark=5&before=6').status_code == 400
    assert client.get('/api/admin/audit/filter-snapshot?watermark=99999999999999999999&before=1').status_code == 400


def test_audit_snapshot_join_uses_the_rowid_window(staff):
    with staff['db'].read_current() as con:
        plan = con.execute(
            "EXPLAIN QUERY PLAN SELECT l.rowid,a.username,c.name,t.username FROM main.audit_log l NOT INDEXED "
            "LEFT JOIN identity.account a ON a.user_id=l.actor LEFT JOIN main.course c ON c.course_id=l.course_id "
            "LEFT JOIN identity.account t ON t.user_id=CASE WHEN instr(l.action,':')>0 "
            "THEN substr(l.action,instr(l.action,':')+1) ELSE '' END "
            "WHERE l.rowid<=? AND l.rowid>=? AND l.course_id=? ORDER BY l.rowid DESC", (100, 1, 'c1'),
        ).fetchall()
    assert any('SEARCH l USING INTEGER PRIMARY KEY' in row['detail'] for row in plan)


def test_auditor_resolves_only_labels_witnessed_by_audit_rows(staff):
    create_course(staff, 'c1')
    auditor, headers = login_role(staff, 'auditor', 'auditor')
    teacher, teacher_headers = login_role(staff)
    with staff['db'].transaction() as con:
        con.execute('INSERT INTO main.audit_log (log_id, actor, action, course_id) VALUES (?, ?, ?, ?)',
                    (uuid4().hex, staff['teacher']['user_id'], 'statistics.read', 'c1'))
    page = auditor.get('/api/admin/audit/filter-snapshot').json['data']
    actor_id = staff['teacher']['user_id']
    witness = next(entry['sortRowid'] for entry in page['entries'] if entry['actorId'] == actor_id and entry['courseId'] == 'c1')
    body = {'rowids': [witness]}
    with staff['db'].transaction() as con:
        con.execute("UPDATE identity.account SET username='renamed_teacher' WHERE user_id=?", (actor_id,))
        con.execute("UPDATE main.course SET name='新课程名' WHERE course_id='c1'")
    response = auditor.post('/api/admin/audit/filter-labels', json=body, headers=headers)
    assert response.status_code == 200
    data = response.json['data']
    assert data['accounts'] == {actor_id: 'renamed_teacher'} and data['courses'] == {'c1': '新课程名'}
    assert len(data['revision']) == 64
    with staff['db'].transaction() as con:
        con.execute("UPDATE identity.account SET username='renamed_again' WHERE user_id=?", (actor_id,))
    changed = auditor.post('/api/admin/audit/filter-labels', json=body, headers=headers).json['data']
    assert changed['revision'] != data['revision'] and changed['accounts'][actor_id] == 'renamed_again'
    assert auditor.post('/api/admin/audit/filter-labels', json=body).status_code == 403
    assert auditor.post('/api/admin/audit/filter-labels', json={'rowids': ['999999999']}, headers=headers).status_code == 400
    assert auditor.post('/api/admin/audit/filter-labels', json={'accounts': [staff['admin']['user_id']]}, headers=headers).status_code == 400
    admin_response = staff['client'].post('/api/admin/audit/filter-labels', json=body, headers=staff['headers'])
    assert admin_response.status_code == 200 and admin_response.json['data']['revision'] != changed['revision']
    assert teacher.post('/api/admin/audit/filter-labels', json=body, headers=teacher_headers).status_code == 403


def test_label_witness_batches_respect_limits_and_special_course_ids(staff):
    create_course(staff, '__proto__', name='特殊课程')
    client, headers = staff['client'], staff['headers']
    page = client.get('/api/admin/audit/filter-snapshot').json['data']
    witness = next(entry['sortRowid'] for entry in page['entries'] if entry['courseId'] == '__proto__')
    result = client.post('/api/admin/audit/filter-labels', json={'rowids': [witness]}, headers=headers)
    assert result.status_code == 200 and result.json['data']['courses']['__proto__'] == '特殊课程'
    assert client.post('/api/admin/audit/filter-labels', json={'rowids': [witness] * 201}, headers=headers).status_code == 400
    long_ids = [str(2**63 - 1 - index) for index in range(200)]
    assert client.post('/api/admin/audit/filter-labels', json={'rowids': long_ids}, headers=headers).status_code == 400
