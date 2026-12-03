"""Exercise commands/UI against Lua 5.1 stubs; not a live-client test."""
import sys
from pathlib import Path
root=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(root/'.tmp/lua-runtime'))
from lupa.lua51 import LuaRuntime
lua=LuaRuntime()
lua.execute('''
clock=10; SlashCmdList={}; UISpecialFrames={}; objects={}
local methods={}
function methods:SetScript(k,f) self[k]=f end
function methods:SetText(t) self.text=t end
function methods:GetEffectiveScale() return 1 end
function methods:SetFont(path) self.font=path;return true end
function methods:GetStringWidth()
 local n=#self.text-1
 if self.text:sub(1,1)=='L' then return 30 end
 if self.text:sub(1,1)=='H' then return 30+255*n end
 return 30+(self.font:find('ProbeA') and 65 or 66)*n
end
function methods:CreateTexture() return create() end
function methods:CreateFontString() return create() end
function methods:Show() self.visible=true end
function methods:Hide() self.visible=false end
function create()
 local o=setmetatable({}, {__index=function(_,k)return methods[k] or function()end end})
 objects[#objects+1]=o;return o
end
UIParent=create();DEFAULT_CHAT_FRAME=create();function CreateFrame()return create()end
function GetTime()return clock end
function time()return 1796095000 end
function GetBuildInfo()return '3.3.5','12340','date',30300 end
function GetLocale()return 'enUS'end
function LoadAddOn(name)WoWTransportTestRevision=name:find('1') and 'slot1-A' or 'slot2-A';return true end
''')
lua.execute((root/'WoWTransportTest/QRData.lua').read_text())
lua.execute((root/'WoWTransportTest/Core.lua').read_text(encoding='utf8'))
lua.execute('''
objects[#objects].OnEvent(nil,'ADDON_LOADED','WoWTransportTest')
for _,cmd in ipairs({'','stdout','file','slot1','slot2','font','qr','stop','pixel'}) do
 SlashCmdList.WOWTRANSPORTTEST(cmd)
end
assert(WoWTransportTestOutbox=='WTT1:1796095000:1971')
clock=72
for _,o in ipairs(objects)do if o.OnUpdate and o.visible then o.OnUpdate(o,62)end end
assert(WoWTransportTestDB.lastReport:find('errors=0'))
''')
print('WTT Lua 5.1: window, commands, QR, font math, file and timed stop passed in stubs')
