from __future__ import annotations

import hashlib
import importlib.util
import json
import time
from pathlib import Path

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
    assert targeted.validate_request('build', 'v1.2.16', '1.2.16', release('v1.2.15')) == '1.2.16'
    with pytest.raises(ValueError, match='源码'):
        targeted.validate_request('build', 'v1.2.16', '1.2.15', release('v1.2.15'))
    with pytest.raises(ValueError, match='latest'):
        targeted.validate_request('build', 'v1.2.16', '1.2.16', release('v1.2.14'))


@pytest.mark.parametrize('mode,tag', [('publish', 'v1.2.16'), ('build', '1.2.16'),
                                      ('build', 'v1.2.16;exit'), ('online', '../v1.2.16')])
def test_untrusted_mode_or_tag_cannot_select_a_command(targeted, mode, tag):
    with pytest.raises(ValueError):
        targeted.validate_request(mode, tag, '1.2.16', release('v1.2.15'))


def test_online_accepts_only_complete_published_current_version(targeted):
    assert targeted.validate_request('online', 'v1.2.16', '1.2.16', release('v1.2.16')) == '1.2.16'
    for bad in ({**release('v1.2.16'), 'draft': True},
                {**release('v1.2.16'), 'prerelease': True},
                {**release('v1.2.16'), 'assets': []}, release('v1.2.15')):
        with pytest.raises(ValueError):
            targeted.validate_request('online', 'v1.2.16', '1.2.16', bad)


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
    manifest = {'version': '1.2.16', 'files': {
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
    (returned / 'artifact-manifest.json').write_text('{"version":"1.2.16","files":{}}')
    with pytest.raises(ValueError, match='清单'):
        targeted.verify_returned_artifact(returned, {'version': '1.2.16', 'files': {'sourcehash.json': 'a'*64}})


@pytest.fixture
def artifact_return(targeted, tmp_path, monkeypatch):
    batch = tmp_path / 'batch'
    targeted.register_batch(batch, '1.2.16')
    (batch / 'verification').mkdir()
    (batch / 'verification/inputs.json').write_text('{"version":"1.2.16"}')
    (batch / 'artifact').mkdir()
    manifest = {'version': '1.2.16', 'files': {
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
