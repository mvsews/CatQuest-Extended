"""Repeatable Lua 5.1 workload; engine calls, not a measurement of game FPS."""
import json
import argparse
import sys
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / '.tmp/lua-runtime'))
from lupa.lua51 import LuaRuntime

fixture = r'''
now=100; counters={}; SlashCmdList={}; units={}; plates={}
function count(key) counters[key]=(counters[key] or 0)+1 end
function GetTime() return now end
function time() return 10000+math.floor(now) end
function GetRealmName() count('realm');return 'Test' end
function UnitExists(u) count('exists');return units[u]~=nil end
function UnitIsPlayer(u) count('isPlayer');return units[u]~=nil end
function UnitName(u) count('name');return units[u] end
function UnitIsFriend(_,u) return u=='player' or (u:match('^raid%d+$')~=nil) end
function UnitClass() return 'Warrior','WARRIOR' end
function UnitLevel() return 80 end
function UnitHealthMax() return 25000 end
function UnitAffectingCombat() return true end
function GetNumRaidMembers() return 40 end
function GetNumPartyMembers() return 0 end
function GearScore_GetScore(_,u) count(u=='player' and 'ownGS' or 'unitGS');return 5000 end
function GearScore_Request() count('request') end
function CreateFrame(_,name,parent)
 local f={parent=parent,shown=true,children={},regions={}}
 function f:IsShown() return self.shown end
 function f:GetFrameLevel() return 5 end
 function f:GetName() return name end
 function f:GetObjectType() return 'Frame' end
 function f:GetChildren() count('children');return unpack(self.children) end
 function f:GetRegions() count('regions');return unpack(self.regions) end
 function f:GetNumChildren() return #self.children end
 function f:GetNumRegions() return #self.regions end
 function f:SetScript(key,value) self[key]=value end
 function f:Hide() count('writes');self.shown=false end
 function f:Show() count('writes');self.shown=true end
 function f:CreateTexture()
  return setmetatable({},{__index=function() return function() count('writes') end end})
 end
 if name then _G[name]=f end
 return setmetatable(f,{__index=function(_,key)
   if key:match('^Set') or key:match('^Register') or key:match('^Enable') or key=='ClearAllPoints' then
     return function() count('writes') end
   end
 end})
end
units.player='Me'
GS_Data={Test={Players={}}}
Recount={db={profile={CurDataSet='OverallData'}},db2={combatants={}},MergedPetDamageDPS=function()count('recount');return 100000,5000 end}
WorldFrame=CreateFrame('Frame','WorldFrame')
for i=1,40 do
 units['raid'..i]='Ally'..i; units['raid'..i..'target']='Enemy'..i
 Recount.db2.combatants['Enemy'..i]={Fights={OverallData={Damage=100000,ActiveTime=20}}}
 GS_Data.Test.Players['Enemy'..i]={GearScore=8000}
end
for i=1,80 do
 local name=i<=40 and 'Enemy'..i or 'Creature'..i
 local p=CreateFrame('Frame',nil,WorldFrame)
 local text={GetObjectType=function()return 'FontString'end,GetText=function()return name end,GetTextColor=function()return 1,0,0 end}
 local border={GetObjectType=function()return 'Texture'end,GetTexture=function()return 'Interface/Tooltips/Nameplate-Border'end}
 local bar=CreateFrame('Frame')
 function bar:GetObjectType()return 'StatusBar'end
 function bar:GetStatusBarColor()return 1,0,0 end
 function bar:GetMinMaxValues()return 0,25000 end
 p.regions={text,border};p.children={bar};plates[i]=p;WorldFrame.children[i]=p
end
for i=81,580 do WorldFrame.children[i]=CreateFrame('Frame') end
'''

def run(source):
    lua = LuaRuntime(unpack_returned_tuples=True)
    lua.execute(fixture)
    lua.execute(source)
    return json.loads(lua.execute("""
      PvPMeter.db.serverEnabled=false
      PvPMeterEventFrame.OnEvent(nil,'ADDON_LOADED')
      local started=os.clock()
      for frame=1,3600 do
        now=100+frame/60
        if frame%6==0 then PvPMeterEventFrame.OnEvent(nil,'UPDATE_MOUSEOVER_UNIT') end
        PvPMeterEventFrame.OnUpdate(nil,1/60)
      end
      counters.luaMs=math.floor((os.clock()-started)*1000)
      local rows={}
      for k,v in pairs(counters)do rows[#rows+1]='"'..k..'":'..v end
      return '{'..table.concat(rows,',')..'}'
    """))

parser=argparse.ArgumentParser()
parser.add_argument('--source',type=Path,default=root.parent / 'PvPMeter')
parser.add_argument('--baseline',type=Path,default=root.parent / 'PvPMeter/builds/PvPMeter-0.1.16.zip')
parser.add_argument('--check',action='store_true')
args=parser.parse_args()
baseline = args.baseline
with zipfile.ZipFile(baseline) as archive:
    source = archive.read('PvPMeter/Core.lua').decode('utf-8-sig')
before = run(source)
after = run((args.source / 'Core.lua').read_text(encoding='utf-8-sig'))
print(json.dumps({'scene':'60 seconds, 60 FPS callbacks, 40 players + 40 NPC plates + 500 other frames, 10 mouseover events/s',
                  'before':before,'after':after}, indent=2))
if args.check:
    assert after.get('exists',0) < before['exists'] * .2
    assert after.get('recount',0) < before['recount'] * .2
    assert after.get('writes',0) < before['writes'] * .2
    assert after.get('ownGS',0) == 1
    assert after.get('request',0) <= 61
