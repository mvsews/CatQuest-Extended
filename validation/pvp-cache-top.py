"""Regression: SavedVariables replacement and immediate local GS top."""
import ast,sys
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'.tmp/lua-runtime'))
from lupa.lua51 import LuaRuntime
tree=ast.parse((root/'validation/pvp-load.py').read_text())
fixture=next(ast.literal_eval(n.value) for n in tree.body if isinstance(n,ast.Assign) and any(isinstance(t,ast.Name) and t.id=='fixture' for t in n.targets))
lua=LuaRuntime();lua.execute(fixture)
lua.execute((root/'.tmp/pvp-fix/Core.lua').read_text(encoding='utf8'),'PvPMeter')
lua.execute('''
local old = PvPMeter.db
PvPMeterDB={observedPlayers={sample={name='Scanned',gearScore=5000,maxHealth=25000,updatedAt=time()}}}
PvPMeterEventFrame.OnEvent(nil,'ADDON_LOADED','PvPMeter')
assert(PvPMeter.db==PvPMeterDB and PvPMeter.db~=old)
local rows=PvPMeter:GetGearLeaderboard({top={gear_score={{name='Scanned',value=100},{name='ServerOnly',value=4000}}}})
assert(rows[1].name=='Scanned' and rows[1].value==5000)
assert(rows[2].name=='ServerOnly' and rows[2].value==4000)
assert(rows[1].rank==1 and rows[2].rank==2)
local localOnly=PvPMeter:GetGearLeaderboard(nil)
assert(localOnly[1].name=='Scanned')
local comparison=PvPMeter:GetLocalStrength('Target',4000,80)
assert(comparison.rank>=2 and comparison.total>=2)
local excluded=PvPMeter:GetLocalStrength('Scanned',5000,80)
assert(excluded.peers<comparison.peers)
''')
print('SavedVariables rebind and merged/local-only GS leaderboard passed in Lua 5.1')
