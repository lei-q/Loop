"""从已审阅的上游 wheel 生成 Loop 本地版，移除服务凭据并重建 RECORD。"""
import base64
import hashlib
import re
import sys
import zipfile
from pathlib import Path

UPSTREAM = '4c2c1c1df744529afff8ded7ebce075f023fa50e9b904dd1d800a1c281186984'
RECORD = 'sma_autoui-1.5.0.dist-info/RECORD'


def sanitize(name, data):
    if not name.endswith('.py'):
        return data
    text = data.decode()
    if name.startswith('sma_autoui/config/') or name == 'sma_autoui/common/config.py':
        text = re.sub(r'(?m)^( +[A-Z_]*(?:API_KEY|SECRET|PASSWORD|USERNAME|USER|URL|HOST|HOSTNAME): str = ).*$', r'\1""', text)
        text = re.sub(r'''(?m)^( +["'][A-Z_]*(?:HOST|URL|HOSTNAME|PASSWORD)["']: )["'][^"']*["']''', r'\1""', text)
        text = re.sub(r'(?m)^( +RUNTIME_MODE: str = ).*$', r'\1"local"', text)
        text = re.sub(r'(?m)^( +[A-Z_]+_ENABLED: bool = )True', r'\1False', text)
        text = re.sub(r'(?m)^ *#.*(?:API_KEY|sk-|SECRET|PASSWORD|WEBHOOK).*$', '', text)
    if name.endswith('/ai/core/_run.py'):
        text = re.sub(r'(?m)^logfire_api_key = .*$', 'logfire_api_key = ""', text)
    if re.search(r'sk-[a-zA-Z0-9]{10}', text):
        raise ValueError(name)
    return text.encode()


def main(source):
    if hashlib.sha256(source.read_bytes()).hexdigest() != UPSTREAM:
        raise ValueError('上游 wheel 指纹不符，请重新审核')
    target = Path(__file__).resolve().parents[1] / 'src-tauri/resources/sma' / source.name
    target.parent.mkdir(parents=True, exist_ok=True)
    rows = []
    with zipfile.ZipFile(source) as src, zipfile.ZipFile(target, 'w') as dst:
        for name in src.namelist():
            if name.startswith('build/') or name == RECORD:
                continue
            data = sanitize(name, src.read(name))
            dst.writestr(zipfile.ZipInfo(name), data, zipfile.ZIP_DEFLATED)
            digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip('=')
            rows.append(f'{name},sha256={digest},{len(data)}\n')
        dst.writestr(zipfile.ZipInfo(RECORD), ''.join(rows) + f'{RECORD},,\n')
    print(hashlib.sha256(target.read_bytes()).hexdigest())


if __name__ == '__main__':
    main(Path(sys.argv[1]))
