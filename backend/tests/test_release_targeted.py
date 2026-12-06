from __future__ import annotations

import hashlib
import importlib.util
import json
import sqlite3
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / '.github' / 'scripts'


@pytest.fixture
def targeted(monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPTS))
    spec = importlib.util.spec_from_file_location('release_targeted', SCRIPTS / 'release_targeted.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def release(tag):
    return {'tag_name': tag, 'draft': False, 'prerelease': False, 'assets': [
        {'name': name, 'state': 'uploaded', 'size': 1} for name in (
            'SunYu_ERP-windows-x64.zip', 'update.exe',
            'update-manifest-singlefile.json', 'SHA256SUMS.txt')]}


def test_build_requires_source_version_and_current_verified_baseline(targeted):
    assert targeted.validate_request('build', 'v1.2.18', '1.2.18', release('v1.2.17')) == '1.2.18'
    with pytest.raises(ValueError, match='源码'):
        targeted.validate_request('build', 'v1.2.18', '1.2.17', release('v1.2.17'))
    with pytest.raises(ValueError, match='latest'):
        targeted.validate_request('build', 'v1.2.18', '1.2.18', release('v1.2.14'))


@pytest.mark.parametrize('mode,tag', [('publish', 'v1.2.18'), ('build', '1.2.18'),
                                      ('build', 'v1.2.18;exit'), ('online', '../v1.2.18')])
def test_untrusted_mode_or_tag_cannot_select_a_command(targeted, mode, tag):
    with pytest.raises(ValueError):
        targeted.validate_request(mode, tag, '1.2.18', release('v1.2.17'))


def test_online_accepts_only_complete_published_current_version(targeted):
    assert targeted.validate_request('online', 'v1.2.18', '1.2.18', release('v1.2.18')) == '1.2.18'
    for bad in ({**release('v1.2.18'), 'draft': True},
                {**release('v1.2.18'), 'prerelease': True},
                {**release('v1.2.18'), 'assets': []}, release('v1.2.17')):
        with pytest.raises(ValueError):
            targeted.validate_request('online', 'v1.2.18', '1.2.18', bad)


def test_baseline_checksum_is_mandatory(targeted, tmp_path, monkeypatch):
    archive = tmp_path / 'baseline.zip'
    archive.write_bytes(b'known baseline')
    monkeypatch.setattr(targeted, 'BASELINE_SHA256', hashlib.sha256(b'known baseline').hexdigest())
    targeted.verify_baseline(archive)
    archive.write_bytes(b'changed baseline')
    with pytest.raises(ValueError, match='SHA256'):
        targeted.verify_baseline(archive)


def test_github_json_uses_utf8_for_chinese_release_notes(targeted, monkeypatch):
    def output(command, **options):
        assert options.get('encoding') == 'utf-8'
        return '{"body":"中文正式版与升级说明"}'

    monkeypatch.setattr(targeted.subprocess, 'check_output', output)
    assert targeted.gh_json('repos/example/releases/latest')['body'] == '中文正式版与升级说明'


def test_downloaded_artifact_must_match_original_inventory(targeted, tmp_path):
    returned = tmp_path / 'returned'
    returned.mkdir()
    (returned / 'sourcehash.json').write_bytes(b'abc')
    manifest = {'version': '1.2.18', 'files': {
        'sourcehash.json': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}}
    (returned / 'artifact-manifest.json').write_text(json.dumps(manifest))
    targeted.verify_returned_artifact(returned, manifest)
    (returned / 'sourcehash.json').write_bytes(b'changed')
    with pytest.raises(ValueError, match='SHA256'):
        targeted.verify_returned_artifact(returned, manifest)
    (returned / 'sourcehash.json').write_bytes(b'abc')
    (returned / 'unexpected.txt').write_text('extra')
    with pytest.raises(ValueError, match='文件集合'):
        targeted.verify_returned_artifact(returned, manifest)


def test_downloaded_manifest_cannot_rewrite_expected_hashes(targeted, tmp_path):
    returned = tmp_path / 'returned'
    returned.mkdir()
    (returned / 'artifact-manifest.json').write_text('{"version":"1.2.18","files":{}}')
    with pytest.raises(ValueError, match='清单'):
        targeted.verify_returned_artifact(returned, {'version': '1.2.18', 'files': {'sourcehash.json': 'a'*64}})


@pytest.fixture
def artifact_return(targeted, tmp_path, monkeypatch):
    batch = tmp_path / 'batch'
    targeted.register_batch(batch, '1.2.18')
    (batch / 'verification').mkdir()
    (batch / 'verification/inputs.json').write_text('{"version":"1.2.18"}')
    (batch / 'artifact').mkdir()
    manifest = {'version': '1.2.18', 'files': {
        'sourcehash.json': 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'}}
    (batch / 'artifact/artifact-manifest.json').write_text(json.dumps(manifest))
    elapsed = [0.0]
    monkeypatch.setattr(time, 'monotonic', lambda: elapsed[0])
    monkeypatch.setattr(time, 'sleep', lambda seconds: elapsed.__setitem__(0, elapsed[0] + seconds))
    monkeypatch.setenv('GITHUB_REPOSITORY', 'example/repo')
    return batch, manifest, elapsed


def test_artifact_index_delay_retries_then_verifies_original_hashes(targeted, artifact_return, monkeypatch):
    batch, manifest, elapsed = artifact_return
    calls = []

    def download(command, **options):
        calls.append(command)
        if len(calls) < 3:
            raise targeted.subprocess.CalledProcessError(
                1, command, stderr='no valid artifacts found to download\n')
        returned = batch / 'returned'
        returned.mkdir()
        (returned / 'artifact-manifest.json').write_text(json.dumps(manifest))
        (returned / 'sourcehash.json').write_bytes(b'abc')
        return targeted.subprocess.CompletedProcess(command, 0, stdout='', stderr='')

    monkeypatch.setattr(targeted.subprocess, 'run', download)
    targeted.verify_return(batch, 'candidate', '123')
    assert len(calls) == 3 and calls[0] == calls[1] == calls[2]
    assert 0 < elapsed[0] <= 30
    receipt = json.loads((batch / 'verification/artifact-receipt.json').read_text())
    assert receipt['status'] == 'passed' and receipt['files'] == manifest['files']


@pytest.mark.parametrize('message', ['HTTP 403: Forbidden',
                                     'no valid artifacts found to download\npermission denied'])
def test_other_artifact_errors_fail_without_retry(targeted, artifact_return, monkeypatch, message):
    batch, _, elapsed = artifact_return
    calls = []

    def download(command, **options):
        calls.append(command)
        raise targeted.subprocess.CalledProcessError(1, command, stderr=message)

    monkeypatch.setattr(targeted.subprocess, 'run', download)
    with pytest.raises(targeted.subprocess.CalledProcessError):
        targeted.verify_return(batch, 'candidate', '123')
    assert len(calls) == 1 and elapsed[0] == 0
    assert not (batch / 'verification/artifact-receipt.json').exists()


def test_artifact_index_retry_stops_within_30_seconds(targeted, artifact_return, monkeypatch):
    batch, _, elapsed = artifact_return
    calls = []

    def download(command, **options):
        calls.append(command)
        raise targeted.subprocess.CalledProcessError(
            1, command, stderr='no valid artifacts found to download')

    monkeypatch.setattr(targeted.subprocess, 'run', download)
    with pytest.raises(targeted.subprocess.CalledProcessError):
        targeted.verify_return(batch, 'candidate', '123')
    assert len(calls) > 1 and 0 < elapsed[0] <= 30
    assert not (batch / 'verification/artifact-receipt.json').exists()


@pytest.fixture
def feature_verifier():
    spec = importlib.util.spec_from_file_location('verify_feature_release', SCRIPTS / 'verify_feature_release.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def existing_feature_database(feature_verifier, tmp_path):
    database = tmp_path / 'baseline.sqlite'
    with sqlite3.connect(database) as connection:
        connection.executescript("""
            CREATE TABLE crew_assignments (id INTEGER PRIMARY KEY, rate_cents INTEGER);
            INSERT INTO crew_assignments VALUES (1, 30000);
            CREATE TABLE labor_entries (id INTEGER PRIMARY KEY, cost_cents INTEGER);
            INSERT INTO labor_entries VALUES (1, 15000);
            CREATE TABLE procurement_lines (id INTEGER PRIMARY KEY, confirmation_status TEXT, unit_cost_cents INTEGER);
            INSERT INTO procurement_lines VALUES (1, 'confirmed', 1000), (2, 'draft', 2135);
            CREATE TABLE accounts (id INTEGER PRIMARY KEY);
            INSERT INTO accounts VALUES (1);
            CREATE TABLE operation_events (id INTEGER PRIMARY KEY);
            INSERT INTO operation_events VALUES (1);
            CREATE TABLE procurement_line_order_references (id INTEGER PRIMARY KEY);
            INSERT INTO procurement_line_order_references VALUES (1);
            CREATE TABLE schema_migrations (version TEXT PRIMARY KEY);
            INSERT INTO schema_migrations VALUES ('030_labor_work_types'), ('031_payroll');
            CREATE TABLE payroll_payments (id INTEGER PRIMARY KEY, amount_cents INTEGER);
            INSERT INTO payroll_payments VALUES (1, 45000), (2, 50000);
            CREATE TABLE payroll_payment_projects (id INTEGER PRIMARY KEY);
            INSERT INTO payroll_payment_projects VALUES (1);
            CREATE TABLE payroll_payment_allocations (id INTEGER PRIMARY KEY, amount_cents INTEGER);
            INSERT INTO payroll_payment_allocations VALUES (1, 20000), (2, 30000);
        """)
    return database, feature_verifier.snapshot(database)


def test_no_migration_preserves_existing_payroll_and_draft_imports(feature_verifier, existing_feature_database):
    database, before = existing_feature_database
    compared = feature_verifier.migrated(before, feature_verifier.snapshot(database))
    assert compared['payroll_payments']['rows'] == 2
    assert compared['procurement_lines']['rows'] == 2


@pytest.mark.parametrize('change', [
    "UPDATE procurement_lines SET confirmation_status='confirmed' WHERE id=2",
    "UPDATE labor_entries SET cost_cents=0 WHERE id=1",
    "UPDATE payroll_payments SET amount_cents=0 WHERE id=2",
])
def test_no_migration_still_rejects_changed_old_business_rows(feature_verifier, existing_feature_database, change):
    database, before = existing_feature_database
    with sqlite3.connect(database) as connection:
        connection.execute(change)
    with pytest.raises(AssertionError):
        feature_verifier.migrated(before, feature_verifier.snapshot(database))


@pytest.mark.parametrize('logs,expected', [
    ('正在从蓝奏检查正式版本\n当前已是最新版本', 'parsed'),
    ('正在从蓝奏检查正式版本\n蓝奏检查失败，回退 GitHub：网络不可达', 'fallback'),
    ('当前已是最新版本', 'unknown'),
])
def test_current_updater_mirror_result_uses_only_its_own_check_logs(feature_verifier, logs, expected):
    assert feature_verifier.mirror_check_result(logs) == expected


def test_v1218_packaged_feature_checks_use_real_isolated_routes(feature_verifier, tmp_path, monkeypatch):
    from fastapi.testclient import TestClient

    from backend.app.main import create_app
    from backend.tests.features.test_business_access import NoScheduler

    config = tmp_path / 'config.json'
    config.write_text(json.dumps({'data_dir': str(tmp_path / 'DATA'), 'backup_enabled': False,
                                 'session_secret': 'synthetic-release-verification-secret-32'}))
    app = create_app(config_path=config, scheduler_factory=NoScheduler)
    with TestClient(app, base_url='http://127.0.0.1', client=('127.0.0.1', 12345)) as owner:
        feature_verifier.write(owner, 'POST', '/api/auth/bootstrap', {
            'username': 'owner', 'display_name': '合成主账号', 'password': 'SyntheticOwner123'})
        company = feature_verifier.write(owner, 'POST', '/api/companies', {
            'name': '成品合成供应商', **dict.fromkeys(('taxpayer_id', 'registered_address',
                'registered_phone', 'bank_name', 'bank_account', 'notes'))}, 201)
        monkeypatch.setattr(feature_verifier.httpx, 'Client', lambda **kwargs: TestClient(
            app, base_url=str(kwargs['base_url']), client=('127.0.0.1', 12346)))
        h = SimpleNamespace(client=owner, workflow_company=company, report={}, output=tmp_path,
                            checked=lambda message: None)
        state = feature_verifier.procurement_inventory_features(h)
        assert h.report['procurement_inventory']['batch_idempotency']
        assert h.report['procurement_inventory']['failed_batch_atomic']
        assert h.report['procurement_inventory']['net_value_cents'] == 800
        assert {path: feature_verifier.get(owner, path) for path in state} == state
