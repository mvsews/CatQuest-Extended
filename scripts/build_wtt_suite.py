"""Bundle exact tested artifacts and the live-testing instructions."""
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED
root=Path(__file__).resolve().parents[1]
release=root/'dist/release'
names=['WoWTransportTest-0.1.1.zip','WoWTransportTestSlot1-0.1.0.zip',
       'WoWTransportTestSlot2-0.1.0.zip','CatQuest-Lasthavens-0.6.111.zip']
target=release/'WoWTransportTest-Suite-0.1.1.zip'
with ZipFile(target,'w',ZIP_DEFLATED) as archive:
    for name in names:
        with ZipFile(release/name) as component: assert component.testzip() is None
        archive.write(release/name,name)
    archive.write(root/'WoWTransportTest/TESTING.ru.md','TESTING.ru.md')
with ZipFile(target) as archive: assert archive.testzip() is None
print(target)
