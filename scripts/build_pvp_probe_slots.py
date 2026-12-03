"""Package two explicit experimental LoD slots, separate from the addon."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
root = Path(__file__).resolve().parents[1]
source = root / '.tmp/pvp-fix/probe-slots'
target = root / '.tmp/pvp-fix/builds/PvPMeter-ProbeSlots.zip'
target.parent.mkdir(parents=True, exist_ok=True)
with ZipFile(target, 'w', ZIP_DEFLATED) as archive:
    for path in sorted(source.rglob('*')):
        if path.is_file(): archive.write(path, path.relative_to(source))
print(target)
