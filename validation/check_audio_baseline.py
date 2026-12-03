from pathlib import Path
import subprocess
from lupa.lua51 import LuaRuntime

root = Path(__file__).resolve().parents[1]
core = subprocess.check_output(['git', 'show', 'HEAD:CatQuest/Core.lua'], cwd=root).decode()
for test in ['quest-turnins.lua', 'font-readiness.lua', 'narration-window.lua']:
    lua = LuaRuntime(unpack_returned_tuples=True)
    lua.globals().ROOT = root.as_posix()
    lua.globals().BASE_CORE = core
    lua.execute('''local original=dofile
        dofile=function(p)
            if p:match('/CatQuest/Core.lua$') then return assert(loadstring(BASE_CORE))() end
            return original(p)
        end''')
    try:
        lua.execute((root / 'validation' / test).read_text(encoding='utf-8'))
    except Exception as error:
        print('BASELINE', test, str(error).splitlines()[0])
