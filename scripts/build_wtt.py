"""Build separate manager-importable archives for the transport test and LoD slots."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
root = Path(__file__).resolve().parents[1]
out = root / 'dist/release'
out.mkdir(parents=True, exist_ok=True)
for source in [root/'WoWTransportTest', *sorted((root/'WoWTransportTestSlots').iterdir())]:
    toc=(source/(source.name+'.toc')).read_text(encoding='utf8')
    version=next((line.split(':',1)[1].strip() for line in toc.splitlines() if line.startswith('## Version:')),'0.1.0')
    target = out / (source.name + '-'+version+'.zip')
    with ZipFile(target, 'w', ZIP_DEFLATED) as archive:
        for path in sorted(source.rglob('*')):
            if path.is_file(): archive.write(path, source.name+'/'+path.relative_to(source).as_posix())
    with ZipFile(target) as archive:
        assert archive.testzip() is None
        assert source.name+'/'+source.name+'.toc' in archive.namelist()
    print(target)
