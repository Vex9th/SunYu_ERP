"""手动专项 Windows 流程：严格输入、登记批次、核验回传；不创建或修改发布。"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import runpy
import shutil
import subprocess
import sys
import time
from pathlib import Path

from package_singlefile import ASSETS
from publish_lanzou import prepare as verify_package
from release_cleanup import MARKER, checked_batch, register_batch

PROJECT = Path(__file__).resolve().parents[2]
BASELINE_TAG = 'v1.2.17'
BASELINE_SHA256 = 'c1cdd2a881048c28d575c11399a0cd2986fcfd81c96bafcb9302dd12f0e85c84'
TAG = re.compile(r'v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)')


def digest(path: Path) -> str:
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'输入不是普通文件：{path}')
    with path.open('rb') as stream:
        return hashlib.file_digest(stream, 'sha256').hexdigest()


def write_json(path: Path, value: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8') as output:
        json.dump(value, output, ensure_ascii=False, indent=2)
        output.write('\n')


def validate_request(mode: str, tag: str, source_version: str, latest: dict) -> str:
    if mode not in {'build', 'online'} or not TAG.fullmatch(tag):
        raise ValueError('只允许 build/online 模式和 vMAJOR.MINOR.PATCH 版本')
    if tag != f'v{source_version}':
        raise ValueError('输入版本必须与源码 backend/app/version.py 一致')
    expected_latest = BASELINE_TAG if mode == 'build' else tag
    if (latest.get('tag_name') != expected_latest or latest.get('draft') is not False
            or latest.get('prerelease') is not False):
        raise ValueError(f'GitHub latest 必须是已正式发布的 {expected_latest}')
    uploaded = {asset['name'] for asset in latest.get('assets', [])
                if asset.get('state') == 'uploaded' and asset.get('size', 0) > 0}
    if not set(ASSETS) <= uploaded:
        raise ValueError('GitHub latest 的四个正式附件不完整')
    return source_version


def verify_baseline(path: Path) -> None:
    if digest(path) != BASELINE_SHA256:
        raise ValueError(f'{BASELINE_TAG} 基线 SHA256 与固定值不一致')


def gh_json(path: str) -> dict:
    return json.loads(subprocess.check_output(['gh', 'api', path], encoding='utf-8', timeout=60))


def git(*args: str) -> str:
    return subprocess.check_output(['git', *args], cwd=PROJECT, encoding='utf-8', timeout=60).strip()


def source_snapshot(batch: Path) -> dict:
    if git('status', '--porcelain', '--untracked-files=no'):
        raise ValueError('源码存在未提交修改，不能构建候选包')
    commit = git('rev-parse', 'HEAD')
    if commit != os.environ['GITHUB_SHA']:
        raise ValueError('检出提交与本次 GitHub Actions 提交不一致')
    tracked = subprocess.check_output(['git', 'ls-files', '-z'], cwd=PROJECT, timeout=60)
    files = {}
    source = batch / 'source'
    source.mkdir()
    for name in tracked.decode('utf-8').split('\0'):
        if not name:
            continue
        relative = Path(name)
        original = PROJECT / relative
        if relative.is_absolute() or '..' in relative.parts or original.resolve() != original.absolute():
            raise ValueError(f'源码包含链接或越界路径：{name}')
        files[name] = digest(original)
        destination = source / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(original, destination)
    content = json.dumps(files, sort_keys=True, separators=(',', ':')).encode('utf-8')
    result = {'commit': commit, 'tree_sha256': hashlib.sha256(content).hexdigest(), 'files': files}
    write_json(batch / 'verification' / 'sourcehash.json', result)
    return result


def download_release(repo: str, tag: str, directory: Path, names: tuple[str, ...]) -> None:
    directory.mkdir()
    command = ['gh', 'release', 'download', tag, '--repo', repo, '--dir', str(directory)]
    for name in names:
        command += ['--pattern', name]
    subprocess.run(command, check=True, timeout=300)


def prepare_batch(args: argparse.Namespace) -> None:
    version = runpy.run_path(str(PROJECT / 'backend/app/version.py'))['VERSION']
    # 先验证不可信 dispatch 字段，再发起网络请求或创建目录。
    if args.mode not in {'build', 'online'} or not TAG.fullmatch(args.version):
        raise ValueError('无效的手动流程输入')
    if args.version != f'v{version}':
        raise ValueError('输入版本必须与源码一致')
    repo = os.environ['GITHUB_REPOSITORY']
    latest = gh_json(f'repos/{repo}/releases/latest')
    validate_request(args.mode, args.version, version, latest)
    if not re.fullmatch(r'[A-Za-z0-9_-]+', args.batch_id):
        raise ValueError('批次名称只允许字母、数字、下划线与连字符')
    if args.mode == 'online' and git('rev-parse', f'refs/tags/{args.version}^{{commit}}') != git('rev-parse', 'HEAD'):
        raise ValueError('正式版本标签与当前源码提交不一致')
    parent = PROJECT / 'dist' / 'releases'
    parent.mkdir(parents=True, exist_ok=True)
    batch = parent / args.batch_id
    register_batch(batch, version)
    (batch / 'verification').mkdir()
    for name in ('build', 'worktemp', 'candidate', 'validation'):
        (batch / name).mkdir()
    source = source_snapshot(batch)
    native = batch / ('candidate/native' if args.mode == 'build' else 'validation/online')
    state = {'mode': args.mode, 'version': version, 'source_commit': source['commit'],
             'baseline_tag': BASELINE_TAG, 'baseline_sha256': BASELINE_SHA256,
             'latest_tag': latest['tag_name'], 'native_output': str(native)}
    write_json(batch / 'verification' / 'inputs.json', state)
    environment = {'SUNYU_VERSION': version, 'TARGETED_BATCH': str(batch),
                   'TARGETED_SOURCE': str(batch / 'source'), 'TARGETED_NATIVE': str(native),
                   'TARGETED_ASSETS': str(batch / 'release')}
    with Path(os.environ['GITHUB_ENV']).open('a', encoding='utf-8') as output:
        output.writelines(f'{key}={value}\n' for key, value in environment.items())
    download_release(repo, BASELINE_TAG, batch / 'baseline', (ASSETS[0],))
    verify_baseline(batch / 'baseline' / ASSETS[0])
    if args.mode == 'online':
        download_release(repo, args.version, batch / 'release', ASSETS)
    print(f'已登记 {args.mode} 批次 {batch}，源码 {source["commit"]}')


def read_state(batch: Path) -> dict:
    state = json.loads((batch / 'verification/inputs.json').read_text('utf-8'))
    checked_batch(batch, state['version'])
    return state


def collect_artifact(batch: Path) -> None:
    state = read_state(batch)
    assets = batch / 'release'
    metadata, _ = verify_package(assets)
    if metadata['version'] != state['version']:
        raise ValueError('候选包版本与登记版本不一致')
    if digest(assets / 'update.exe') != metadata['files']['update.exe']:
        raise ValueError('独立更新器与归档中的更新器不一致')
    expected_sums = ''.join(f'{digest(assets / name)}  {name}\n' for name in sorted(ASSETS[:-1]))
    if (assets / 'SHA256SUMS.txt').read_text('ascii') != expected_sums:
        raise ValueError('SHA256SUMS 与实际附件不一致')
    native = Path(state['native_output'])
    report = json.loads((native / 'verification-result.json').read_text('utf-8'))
    if (report.get('status') != 'passed' or report.get('version') != state['version']
            or type(report.get('owned_active_processes')) is not int
            or report['owned_active_processes'] != 0
            or report.get('archive_sha256') != metadata['archive']['sha256']):
        raise ValueError('原生验证未通过、仍有进程或报告不属于当前候选包')
    artifact = batch / 'artifact'
    artifact.mkdir()
    (artifact / 'release').mkdir()
    for name in ASSETS:
        shutil.copyfile(assets / name, artifact / 'release' / name)
    (artifact / 'verification').mkdir()
    for folder in (batch / 'verification', native):
        for path in folder.iterdir():
            if path.is_file() and path.suffix in {'.json', '.jsonl', '.log'} and path.name != 'config.json':
                shutil.copyfile(path, artifact / 'verification' / path.name)
    shutil.copyfile(batch / MARKER, artifact / 'verification' / 'runner-batch-registration.json')
    shutil.copyfile(batch / 'verification/sourcehash.json', artifact / 'sourcehash.json')
    files = {path.relative_to(artifact).as_posix(): digest(path)
             for path in artifact.rglob('*') if path.is_file()}
    write_json(artifact / 'artifact-manifest.json', {'version': state['version'], 'files': files})


def verify_returned_artifact(returned: Path, expected: dict) -> None:
    if json.loads((returned / 'artifact-manifest.json').read_text('utf-8')) != expected:
        raise ValueError('回传清单与上传前清单不一致')
    files = {path.relative_to(returned).as_posix() for path in returned.rglob('*') if path.is_file()}
    if files != set(expected['files']) | {'artifact-manifest.json'}:
        raise ValueError('回传 artifact 文件集合不一致')
    for name, checksum in expected['files'].items():
        path = returned / name
        if not path.resolve().is_relative_to(returned.resolve()) or digest(path) != checksum:
            raise ValueError(f'回传 SHA256 不一致：{name}')


def verify_return(batch: Path, artifact_name: str, run_id: str) -> None:
    state = read_state(batch)
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', artifact_name) or not re.fullmatch(r'[0-9]+', run_id):
        raise ValueError('无效的 artifact 名称或 run ID')
    returned = batch / 'returned'
    command = ['gh', 'run', 'download', run_id, '--repo', os.environ['GITHUB_REPOSITORY'],
               '--name', artifact_name, '--dir', str(returned)]
    deadline = time.monotonic() + 30
    while True:
        try:
            subprocess.run(command, check=True, timeout=300, capture_output=True, encoding='utf-8')
            break
        except subprocess.CalledProcessError as error:
            detail = (error.stderr or '').strip()
            remaining = deadline - time.monotonic()
            # 上传成功后索引可能稍晚可见；权限、下载或其他错误不属于这个窗口。
            if (error.returncode != 1 or detail != 'no valid artifacts found to download'
                    or remaining <= 0):
                if detail:
                    print(detail, file=sys.stderr)
                raise
            delay = min(2.0, remaining)
            print(f'artifact 索引暂不可见，{delay:g} 秒后重试（最多等待 30 秒）', flush=True)
            time.sleep(delay)
            if time.monotonic() >= deadline:
                print(detail, file=sys.stderr)
                raise
    expected = json.loads((batch / 'artifact/artifact-manifest.json').read_text('utf-8'))
    verify_returned_artifact(returned, expected)
    write_json(batch / 'verification/artifact-receipt.json', {
        'status': 'passed', 'version': state['version'], 'run_id': run_id,
        'artifact': artifact_name, 'files': expected['files']})
    # clean_batch 只接受正式 GitHub/镜像/原生验证回执，候选流程不能冒充正式发布。
    write_json(batch / 'verification/cleanup-deferred.json', {
        'status': 'runner_ephemeral', 'version': state['version'], 'artifact_return_verified': True,
        'reason': '托管 runner 自动销毁；本地登记批次在正式分发全部验证后由 release_finish 清理'})
    print('四附件及报告已回下载并逐项核对；未创建发布，未伪造正式清理回执。')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest='command', required=True)
    prepare = commands.add_parser('prepare')
    prepare.add_argument('--mode', choices=['build', 'online'], required=True)
    prepare.add_argument('--version', required=True)
    prepare.add_argument('--batch-id', required=True)
    collect = commands.add_parser('collect')
    collect.add_argument('--batch', type=Path, required=True)
    returned = commands.add_parser('verify-return')
    returned.add_argument('--batch', type=Path, required=True)
    returned.add_argument('--artifact-name', required=True)
    returned.add_argument('--run-id', required=True)
    args = parser.parse_args()
    if args.command == 'prepare':
        prepare_batch(args)
    elif args.command == 'collect':
        collect_artifact(args.batch)
    else:
        verify_return(args.batch, args.artifact_name, args.run_id)


if __name__ == '__main__':
    main()
