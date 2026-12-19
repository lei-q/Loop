"""SMA P0 桌面预检。只读设备列表，不安装软件、不建立手机会话、不执行业务脚本。"""

import argparse
import json
import os
from email.parser import BytesParser
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from zipfile import ZipFile


def check_wheel(wheel):
    with ZipFile(wheel) as archive:
        meta, = [n for n in archive.namelist() if n.endswith('.dist-info/METADATA')]
        info = BytesParser().parsebytes(archive.read(meta))
        if info['Name'].lower().replace('_', '-') != 'sma-autoui' or info['Version'] != '1.5.0':
            raise ValueError('不是本轮验证的 sma-autoui 1.5.0')
        if archive.testzip() or 'sma_autoui/engine/runner.py' not in archive.namelist():
            raise ValueError('wheel 损坏或缺少 runner')
        print('wheel:', info['Version'], 'Requires-Python:', info['Requires-Python'])


def check_local(wheel):
    # 在独立子进程和临时工作目录中运行，不继承桌面端的覆盖文件。
    from importlib.metadata import distribution
    dist = distribution('sma-autoui')
    if sys.prefix == sys.base_prefix or dist.version != '1.5.0':
        raise RuntimeError('请用已安装 sma-autoui 1.5.0 的独立 venv 运行')
    # 同一版本可以有多个构建，不能只凭版本号认定测的是传入的包。
    with ZipFile(wheel) as archive:
        for name in archive.namelist():
            if name.startswith('sma_autoui/') and name.endswith('.py'):
                if dist.locate_file(name).read_bytes() != archive.read(name):
                    raise RuntimeError('已安装源码与待测 wheel 不一致')
    os.environ.pop('SMA_CONFIG_OVERRIDE', None)
    os.environ.update(RUNTIME_MODE='local', NOTIFY_ENABLED='0', LIVE_BOARD_ALL='0',
                      ARTIFACT_DIR=str(Path.cwd() / 'artifacts'))
    attempts = []

    def block_network(event, args):
        if event in ('socket.connect', 'socket.getaddrinfo', 'socket.sendto'):
            attempts.append(event)
            raise RuntimeError('本地探针不允许联网')

    sys.addaudithook(block_network)
    from sma_autoui.config import Config
    from sma_autoui.common.report.reports.key_result import KeyResultReport
    if Config.runtime_mode() != 'local' or any(f() for f in (
        Config.upload_enabled, Config.mysql_enabled, Config.redis_enabled,
        Config.tdengine_enabled, Config.adb_rebuild_enabled,
    )):
        raise RuntimeError('平台能力未全部关闭')
    report = KeyResultReport(job_id='p0-' + Path.cwd().name, include_standard=False)
    report.register_field('probe', type='text')
    report.add(probe='ok')
    report.flush()
    if attempts or not report._path:
        raise RuntimeError('探针尝试联网或未生成结果')
    data = json.loads(Path(report._path).read_text(encoding='utf-8'))
    if data['records'] != [{'probe': 'ok'}] or [f['key'] for f in data['fields']] != ['probe']:
        raise ValueError('关键结果回读不一致')
    print('local 配置及合成结果回读通过（不代表完整任务无外联）')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('wheel', type=Path)
    parser.add_argument('--local', action='store_true', help='额外检查当前 venv 的配置及合成报告')
    args = parser.parse_args()
    check_wheel(args.wheel)
    print('Python:', sys.version.split()[0])
    ok = sys.version_info >= (3, 12)
    adb = shutil.which('adb') or str(Path.home() / '.loop/platform-tools/adb')
    checks = [('node', '--version'), ('npm', '--version'), ('java', '-version'),
              (adb, 'version'), (adb, 'devices'), ('appium', '--version'),
              ('appium', 'driver', 'list', '--installed', '--json'),
              ('appium', 'driver', 'doctor', 'uiautomator2')]
    for cmd in checks:
        label = ' '.join((Path(cmd[0]).name, *cmd[1:]))
        try:
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=60, check=True)
            if cmd[1] == 'devices':
                count = sum(line.endswith('\tdevice') for line in result.stdout.splitlines())
                print(label, '在线设备数:', count)
                ok &= count > 0
            elif 'list' in cmd:
                installed = 'uiautomator2' in json.loads(result.stdout)
                print(label, 'UiAutomator2:', installed)
                ok &= installed
            else:
                text = (result.stdout + result.stderr).strip()
                print(label, text if 'doctor' in cmd else text.split('\n')[0])
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            print(label, '检查失败:', exc)
            if 'doctor' in cmd and isinstance(exc, subprocess.CalledProcessError):
                # doctor 的非零退出也有可操作的诊断，避免只显示 exit status 1。
                for line in (exc.stdout + exc.stderr).splitlines():
                    if '✖' in line or 'Diagnostic completed' in line:
                        print(' ', line)
            ok = False
    if args.local:
        with tempfile.TemporaryDirectory(prefix='sma-p0-') as work:
            probe = subprocess.run([sys.executable, '-I', str(Path(__file__).resolve()),
                                    '--probe', str(args.wheel.resolve())],
                                   cwd=work, timeout=60, capture_output=True, text=True)
            # 框架调试日志可能含配置值，不转发原始日志。
            print('local 合成报告:', '通过' if not probe.returncode else '失败（请检查 venv 与依赖）')
            ok &= probe.returncode == 0
    else:
        print('未运行 local 合成报告检查；可在独立 venv 中加 --local。')
    print('请核对 doctor 的必需项；此预检不判定真机交接通过。')
    return 0 if ok else 1


if __name__ == '__main__':
    if len(sys.argv) == 3 and sys.argv[1] == '--probe':
        check_local(Path(sys.argv[2]))
    else:
        sys.exit(main())
