"""Build and validate the standalone addon archive from an explicit source."""
import argparse
import hashlib
import json
import zipfile
from pathlib import Path

parser=argparse.ArgumentParser()
parser.add_argument('--source',type=Path,required=True)
parser.add_argument('--output',type=Path,required=True)
args=parser.parse_args()
source=args.source.resolve()
version=next(line.split(':',1)[1].strip() for line in (source/'PvPMeter.toc').read_text(encoding='utf8').splitlines() if line.startswith('## Version:'))
args.output.mkdir(parents=True,exist_ok=True)
target=args.output/f'PvPMeter-{version}.zip'
paths=[source/name for name in ('Core.lua','Config.lua','Bindings.xml','PvPMeter.toc','PvPMeterLite.lua','README.ru.md')]
for directory in ('GearScore', 'Sounds'):
    directory_path = source / directory
    if directory_path.exists():
        paths += sorted(p for p in directory_path.rglob('*') if p.is_file())
with zipfile.ZipFile(target,'w',zipfile.ZIP_DEFLATED) as archive:
    for path in paths:archive.write(path, 'PvPMeter/'+path.relative_to(source).as_posix())
with zipfile.ZipFile(target) as archive:
    assert archive.testzip() is None
    assert 'PvPMeter/Bindings.xml' in archive.namelist()
    assert all(name.startswith('PvPMeter/') and '.local/' not in name and 'builds/' not in name for name in archive.namelist())
    assert ('local VERSION = "'+version+'"').encode() in archive.read('PvPMeter/Core.lua')
print(json.dumps({'file':target.name,'version':version,'bytes':target.stat().st_size,
                  'sha256':hashlib.sha256(target.read_bytes()).hexdigest()}))
