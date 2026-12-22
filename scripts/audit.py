"""Inspect the actual expanded installer and reject extra payloads before release."""
from pathlib import Path
import os
import plistlib
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET

if not __debug__:
    sys.exit("Run without python -O to enable checks")
package = Path(sys.argv[1]).resolve()
source = Path(__file__).resolve().parents[1]
expected = {
    'Info.plist', 'MacOS/Capture', 'MacOS/TabRelay', 'MacOS/Relay',
    'Resources/TabRelay-LICENSE.txt', 'Resources/Go-LICENSE.txt', 'Resources/WebSocket-LICENSE.txt',
    'Resources/TabRelay.icns', '_CodeSignature/CodeResources'
}
with tempfile.TemporaryDirectory(prefix='tabrelay-audit-') as work:
    expanded = Path(work) / 'expanded'
    subprocess.run(['pkgutil', '--expand-full', package, expanded], check=True)
    component = expanded / 'App.pkg'
    app = component / 'Payload/TabRelay.app'
    info = ET.parse(component / 'PackageInfo').getroot()
    assert info.get('install-location') == '/Applications'
    assert info.get('relocatable') == 'false'
    assert not info.findall('.//scripts')
    contents = app / 'Contents'
    plist = plistlib.loads((contents / 'Info.plist').read_bytes())
    version = plist['CFBundleShortVersionString']
    assert plist['CFBundleName'] == plist['CFBundleDisplayName'] == plist['CFBundleExecutable'] == 'TabRelay'
    assert plist['CFBundleIdentifier'] == 'io.windowrelay.mac'
    assert info.get('identifier') == 'io.windowrelay.mac.pkg'
    assert ET.parse(expanded / 'Distribution').findtext('title') == 'TabRelay'
    assert package.name == f'TabRelay-{version}-macOS-arm64.pkg'
    assert version == info.get('version') == ET.parse(expanded / 'Distribution').find('.//pkg-ref[@version]').get('version')
    assert (contents / 'Resources/TabRelay-LICENSE.txt').read_bytes() == (source / 'LICENSE').read_bytes()
    paths = {p.relative_to(expanded).as_posix() for p in expanded.rglob('*') if p.is_file()}
    assert not any(p.is_symlink() for p in expanded.rglob('*'))
    assert paths == {'App.pkg/Bom','App.pkg/PackageInfo','Distribution'} | {
        'App.pkg/Payload/TabRelay.app/Contents/' + name for name in expected
    }, 'unexpected files'
    subprocess.run(['codesign', '--verify', '--deep', '--strict', app], check=True)
    forbidden = [
        b'/Users/', b'/private/tmp/', b'.codex-lan', b'IOPlatformUUID', b'license.key',
        b'-----BEGIN PRIVATE KEY-----', b'-----BEGIN EC PRIVATE KEY-----',
        b'sourceMappingURL=', b'node_modules/',
    ]
    if len(sys.argv)>2:
        forbidden += [Path(file).read_bytes().strip() for file in sys.argv[2:]]
    for file in paths:
        data = (expanded/file).read_bytes()
        assert not any(needle in data for needle in forbidden), 'sensitive or build data in ' + file
    for exe in (app/'Contents/MacOS').iterdir():
        kind = subprocess.check_output(['file', '-b', exe])
        assert b'Mach-O 64-bit executable arm64' in kind, 'bad executable format'
        deps = subprocess.check_output(['otool','-L',exe]).decode().splitlines()
        assert all(line.strip().startswith(('/usr/lib/','/System/Library/')) for line in deps[1:])
    env = dict(os.environ, HOME=work)
    relay = subprocess.run([contents/'MacOS/Relay', '--invalid'], input=b'', timeout=8,
                           capture_output=True, env=env)
    assert relay.returncode != 0 and '启动参数无效'.encode() in relay.stdout
    cursor = subprocess.run([contents/'MacOS/Capture', '--cursor'], input=b'', timeout=8,
                            capture_output=True, env=env, check=True)
    assert b'#cursor' in cursor.stdout and b'data:image/png' in cursor.stdout
    print(f'Passed {version}: package contents, version, license, dependencies, signing, privacy and clean startup')
