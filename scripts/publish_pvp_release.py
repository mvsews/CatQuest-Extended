"""Publish pre-uploaded PvPMeter + manager archives, deriving all hashes."""
import argparse
import hashlib
import json
import shutil
import zipfile
from datetime import datetime, timezone
from pathlib import Path

parser=argparse.ArgumentParser()
parser.add_argument('--root',type=Path,required=True)
parser.add_argument('--addon',required=True)
parser.add_argument('--extension',required=True)
parser.add_argument('--previous-addon',required=True)
parser.add_argument('--previous-extension',required=True)
parser.add_argument('--publish',action='store_true')
args=parser.parse_args()
root=args.root.resolve()

def entry(filename,version):
    path=root/filename
    with zipfile.ZipFile(path) as archive:
        assert archive.testzip() is None
        if filename.startswith('PvPMeter-'):
            assert ('## Version: '+version) in archive.read('PvPMeter/PvPMeter.toc').decode('utf8')
        else:
            assert json.loads(archive.read('lasthavens-addon-manager/manifest.json'))['version']==version
    return {'file':filename,'version':version,'bytes':path.stat().st_size,
            'sha256':hashlib.sha256(path.read_bytes()).hexdigest()}

pvp=entry(f'PvPMeter-{args.addon}.zip',args.addon)
extension=entry(f'CatQuest-Lasthavens-{args.extension}.zip',args.extension)
changes={}
for filename in ('latest.json','latest-beta.json'):
    data=json.loads((root/filename).read_text(encoding='utf8'))
    assert data['extension']['version'] in (args.previous_extension,args.extension), 'Another release changed the extension; review before publishing'
    assert any(a['folder']=='PvPMeter' for a in data['addons'])
    data['extension']=extension
    for addon in data['addons']:
        if addon['folder']=='PvPMeter':
            assert addon['version'] in (args.previous_addon,args.addon), 'Another PvPMeter release was published'
            addon.update(pvp)
            addon['url']='/downloads/'+pvp['file']
        # Verify every advertised archive, including preserved addons.
        path=root/addon['file']
        assert path.stat().st_size==addon['bytes']
        assert hashlib.sha256(path.read_bytes()).hexdigest()==addon['sha256']
    data['published_at']=datetime.now(timezone.utc).isoformat(timespec='seconds')
    data['notes']=f'PvPMeter {args.addon}: combat-safe automatic SavedVariables outbox staging after world/zone changes, deduplicated scans, bounded GS/Recount caches and optional equipment itemID snapshots. Manager {args.extension}: file-only PvP transport; no realtime response/TTF waits.'
    changes[filename]=data
if args.publish:
    backup=root.parent/('backup-pvp-'+datetime.now(timezone.utc).strftime('%Y%m%d-%H%M%S-%f'))
    backup.mkdir()
    for filename,data in changes.items():
        shutil.copy2(root/filename,backup/filename)
        temporary=root/(filename+'.pending')
        temporary.write_text(json.dumps(data,ensure_ascii=False,indent=2)+'\n',encoding='utf8')
        temporary.replace(root/filename)
    print('Published; backup:',backup)
else:print('Validated dry run; no metadata changed')
print(json.dumps({'addon':pvp,'extension':extension},indent=2))
