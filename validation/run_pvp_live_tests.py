"""Exercise the addon itself in Lua 5.1 using the actual generated TTFs."""
import json
import sys
from pathlib import Path
from PIL import ImageFont

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / '.tmp/lua-runtime'))
from lupa.lua51 import LuaRuntime

samples = json.loads(Path(sys.argv[1]).read_text(encoding='utf8'))
core = root.parent / 'PvPMeter/Core.lua'
if len(sys.argv) > 2: core = Path(sys.argv[2]) / 'Core.lua'
if not core.exists(): core = root / '.tmp/pvpmeter-audit/Core.lua'
fonts = {int(pos): ImageFont.truetype(filename,12) for pos, filename in samples['fonts'].items()}
for scale, spacing, padding in [(1,0,0),(.7844739,1,2),(1.5,2,7)]:
    lua = LuaRuntime(unpack_returned_tuples=True)
    def width(position, text):
        f=fonts[int(position)]
        # Same terminal-glyph ink bounds as WoW's GxuFont.
        mask, offset=f.getmask2(text[-1])
        ink=offset[0]+mask.getbbox()[2]
        if int(position)==1 and len(text)==2 and text[0] in samples['alphabet'][:4] and lua.globals().EXPECTED_CHANNEL:
            index=samples['alphabet'].index(text[0])
            digit=int(str(int(lua.globals().EXPECTED_CHANNEL)).zfill(4)[index])
            return ((digit+1)*f.getlength('M')+ink+spacing)*scale+padding
        return (f.getlength(text[:-1])+ink+spacing*(len(text)-1))*scale+padding
    lua.globals().WIDTH=width
    lua.globals().ALPHABET=samples['alphabet']
    lua.execute('''
        now=100; clock=10000; selected=1; readyAt=109; misses={}; chat={}; scripts={}
        function GetTime() return now end
        function time() return clock end
        function UnitName(unit) if unit=='player' then return 'Wednes' elseif targetEnabled and unit=='target' then return 'Target' end end
        function GetRealmName() return 'Lasthavens' end
        function UnitIsPlayer(unit) return unit=='player' or (targetEnabled and unit=='target') end
        function UnitExists(unit) return unit=='player' or (targetEnabled and unit=='target') end
        function UnitLevel(unit) return unit=='target' and 79 or 80 end
        function UnitIsFriend() return false end
        function UnitClass() return 'Warrior','WARRIOR' end
        function UnitHealthMax() return 10673 end
        function GetInventoryItemLink(unit,slot) if slot==16 or slot==17 then return tostring(slot) end end
        function GetItemInfo() return nil,nil,nil,nil,nil,nil,nil,nil,'INVTYPE_WEAPON' end
        function GearScore_GetItemScore() return 2500,200 end
        function GearScore_GetScore(_,unit) if unit=='target' then return 6000 end;error('legacy GearScore dual wield bug') end
        SlashCmdList={};DEFAULT_CHAT_FRAME={AddMessage=function(_,msg)chat[#chat+1]=msg end}
        function CreateFrame(_,name,parent)
          local f={parent=parent,shown=true}
          function f:IsShown()return self.shown end
          function f:Show()self.shown=true end
          function f:Hide()self.shown=false end
          function f:SetPoint(...)self.point={...}end
          function f:CreateTexture()
            local t={shown=true}
            function t:SetTexture(path)self.texture=path end
            function t:SetVertexColor(...)self.color={...}end
            function t:Show()self.shown=true end
            function t:Hide()self.shown=false end
            function t:IsShown()return self.shown end
            return setmetatable(t,{__index=function()return function()end end})
          end
          function f:SetScript(key,fn) self[key]=fn end
          function f:CreateFontString()
            local text={SetFontObject=function()end,SetText=function(self,t)self.text=t end,
              GetStringWidth=function(self)return WIDTH(selected,self.text)end}
            function text:SetPoint()end
            function text:SetWidth()end
            function text:SetHeight()end
            function text:SetJustifyH()end
            function text:SetJustifyV()end
            return text
          end
          if name then _G[name]=f end
          return setmetatable(f,{__index=function()return function()end end})
        end
        function CreateFont()
          local f={}
          function f:SetFont(path)
            local channel,pos,alias=path:match('pvp2\\\\(%d+)\\\\(%d+)\\\\(%d+)%.ttf')
            pos=tonumber(pos)
            if now<readyAt then misses[path]=true end
            if misses[path] then return false end
            self.path=path:gsub('\\\\','/'); selected=pos; return true
          end
          function f:GetFont() return self.path end
          return f
        end
        CatQuest335_BridgeReady={pvpLive=2,pvpCompare=1,readyMetrics=2,pvpAlphabet=ALPHABET,contactPage='test-page'}
        CatQuest335={SendMessageBytes=function(_,bytes) sent=string.char(unpack(bytes));return true end}
    ''')
    exports=lua.execute(core.read_text(encoding='utf8') + '''
        return {send=SendPvpReport,poll=PollPvpResponse,read=ReadRemoteStats,
          decode=PvpDecodeProfile,own=ReadPlayerScore,reset=ResetSettings,split=PvpSplit,damage=FormatDamageEstimate,
          scan=ScanPlates,save=SaveScore,setOwn=function(score)selfScore=score end,
          estimate=EstimateDamage, prune=PruneRuntimeCaches,
          refreshOwn=RefreshSelfScore, infer=EstimateScoreFromHealth, sample=RecordHealthSample, cached=ReadCachedScore,
          runtime=function()return perf,scoreCache,unitByName end,
          request=RequestScore, processRequests=ProcessScoreRequest,
          bgRefresh=RefreshBattlegroundContext, bgStart=StartBattlegroundRespawn,
          bgUpdate=UpdateBattlegroundRespawn, bgFinish=FinishBattlegroundRespawn,
          bgState=battlegroundRespawn,
          initializeManual=function()
            initialized=true;pvpWarmupAt=0;pvpQueuedRequest=nil;pvpManualUpload=nil;pvpResponsePending=nil
            addon.db.enabled=false;lastPvpReportAt=GetTime()
          end}
    ''')
    lua.globals().TEST=exports
    lua.globals().INIT_COMPARE = lua.table_from({'name':'Target','realm':'Lasthavens','gear_score':6000,'level':79}) if scale == 1 else None
    lua.execute('''
      assert(TEST.own()==5000,'own score fallback must survive a broken legacy provider')
      PvPMeter.db.observedPlayers={one={name='Observed',guild='',class='MAGE',gearScore=4000,maxHealth=12000,updatedAt=9999,sentAt=0}}
      assert(TEST.send(true,INIT_COMPARE,true)); assert(sent:sub(1,2)=='v3')
      assert(PvPMeter.db.observedPlayers.one.sentAt==0,'bridge queuing is not server acknowledgement')
      assert(TEST.send(true)); assert(PvPMeter.db.pvpResponseSerial==1,'pending request must be reused')
      for i=1,1800 do now=now+.05; TEST.poll() end
      local profile=TEST.read()
      assert(profile and profile.stats.gear_score==5000,'real Lua must decode the live profile')
      assert(profile.top.gear_score[1].name=='Жрец%|,;','UTF-8 and separators round trip')
      assert(#profile.top.weekly_honor==10,'full top must survive')
      assert(profile.strength.server_percent==34 and profile.strength.level_percent==14)
      assert(profile.comparison.strength.server_percent==60 and profile.comparison.strength.level==79)
      local asyncText=INIT_COMPARE and 'Цель Target сильнее 60%' or 'Вы сильнее 34%'
      local sawAsync=false
      for _,line in ipairs(chat)do if line:find(asyncText,1,true)then sawAsync=true end end
      assert(sawAsync,'a first server reply must print the requested self/target comparison asynchronously')
      PvPMeter.db.serverEnabled=false
      SlashCmdList.PVPME('')
      local sawSelf=false
      for _,line in ipairs(chat)do if line:find('Вы сильнее 34%% игроков сервера %(сильнее 14%% среди своего уровня%)')then sawSelf=true end end
      assert(sawSelf,'/pvpme must show the requested self sentence')
      targetEnabled=true
      SlashCmdList.PVPME('')
      local sawTarget=false
      for _,line in ipairs(chat)do if line:find('Цель Target сильнее 60%% игроков сервера %(сильнее 40%% среди своего уровня%)')then sawTarget=true end end
      assert(sawTarget,'/pvpme must show the requested target sentence')
      targetEnabled=false
      PvPMeter.db.serverEnabled=true
      assert(PvPMeter.db.observedPlayers.one.sentAt==10000,'server acknowledgement must mark observations')
      assert(PvPMeter:GetStatus().responseState=='received')
      PvPMeterRemote={name='Other',realm='Lasthavens',server='catquest'}
      local cachedAgain=TEST.read()
      assert(cachedAgain and cachedAgain.name=='Wednes','SavedVariables profile cache must survive a stale bridge profile after relog')
      assert(PvPMeter:GetStatus().remoteCacheEntries==1,'server profile cache must be indexed by character')
      TEST.reset(); assert(PvPMeter.db.pvpResponseSerial==1,'settings reset must preserve used transport slots')
      PvPMeter.db.remoteStats={name='Other',realm='Lasthavens',server='catquest'};PvPMeterRemote=nil
      assert(TEST.read()==nil,'a different character cache must be rejected')
      assert(TEST.send(true)); assert(PvPMeter.db.pvpResponseSerial==2)
      now=now+6;TEST.poll()
      assert(PvPMeter:GetStatus().responseState=='bad-header','cached response from another request must be rejected')
      now=now+20;PvPMeter.db.pvpResponseSerial=256
      assert(not TEST.send(true));assert(PvPMeter:GetStatus().responseState=='slots-exhausted')
      CatQuest335_BridgeReady.pvpLive=nil;now=now+20
      assert(TEST.send(true));assert(sent:sub(1,2)=='v1')
      assert(select(2,sent:gsub('\t',''))==6,'older extensions must get the original 7-field report')
      assert(PvPMeter.FormatNumber(1000)=='1,000')
      assert(PvPMeter.FormatNumber(123456789)=='123,456,789')
      assert(PvPMeter.FormatNumber(-1234)=='-1,234')
      assert(TEST.damage({dpsMin=1000,dpsMax=12000,source='оценка по GS'})=='примерный DPS 1,000–12,000')
      for _,line in ipairs(chat)do assert(not line:find('источник:',1,true),'source labels must not appear in chat')end
      CatQuest335_BridgeReady.pvpLive=2;CatQuest335_BridgeReady.pvpManual=1
      CatQuest335_BridgeReady.contactPage='manual-page';clock=20000;readyAt=0;misses={}
      PvPMeter.db.observedPlayers={}
      for i=1,7 do PvPMeter.db.observedPlayers['manual'..i]={
        name='Manual'..i,guild='',class='MAGE',gearScore=4000,maxHealth=12000,level=80,updatedAt=19998,sentAt=19999
      }end
      TEST.initializeManual();EXPECTED_CHANNEL=1
      assert(PvPMeter:SendData());assert(sent:sub(1,2)=='v4')
      assert(TEST.split(sent,'\t')[15]=='1','manual payload must carry an explicit cooldown bypass')
      for i=1,1000 do
        now=now+.05;EXPECTED_CHANNEL=PvPMeter.db.pvpResponseSerial
        PvPMeterEventFrame.OnUpdate(PvPMeterEventFrame,.05)
        if not PvPMeter:GetStatus().manualSending then break end
      end
      assert(not PvPMeter:GetStatus().manualSending,'all batches must finish without an automatic cooldown')
      assert(PvPMeter.db.pvpResponseSerial>=2,'manual upload must drain more than one batch')
      for _,row in pairs(PvPMeter.db.observedPlayers)do assert(row.sentAt==20000,'all recent scans must be resent on manual request')end
      local serial=PvPMeter.db.pvpResponseSerial
      assert(PvPMeter:SendData());assert(PvPMeter.db.pvpResponseSerial==serial+1,'the button must work immediately again')
      PvPMeter.db.serverEnabled=false
      PvPMeterEventFrame.OnUpdate(PvPMeterEventFrame,.05)
      PvPMeter.db.enabled=true;targetEnabled=true
      local function label()
        local line={text='',color={1,1,1},shown=true}
        function line:SetText(t)self.text=t end
        function line:GetText()return self.text end
        function line:SetTextColor(...)self.color={...}end
        function line:GetTextColor()return unpack(self.color)end
        function line:IsShown()return self.shown end
        function line:Show()self.shown=true end
        function line:Hide()self.shown=false end
        return line
      end
      local function tooltip(name,unit)
        local tip={name=name,count=0}
        function tip:GetName()return self.name end
        function tip:GetUnit()return 'Target',unit end
        function tip:NumLines()return self.count end
        function tip:AddLine(text)
          self.count=self.count+1
          _G[self.name..'TextLeft'..self.count]=label()
          _G[self.name..'TextLeft'..self.count]:SetText(text)
          _G[self.name..'TextRight'..self.count]=label()
          _G[self.name..'TextRight'..self.count]:Hide()
        end
        function tip:Show()end
        tip:AddLine('Target');tip:AddLine('GearScore: 6000');tip:AddLine('Help')
        return tip
      end
      local tip=tooltip('ThreatTest','target')
      PvPMeter.UpdateUnitThreatTooltip(tip)
      assert(ThreatTestTextLeft2:GetText()=='GearScore: 6,000')
      assert(ThreatTestTextLeft3:GetText()=='СРЕДНЯЯ УГРОЗА','threat must be directly under GearScore')
      assert(ThreatTestTextLeft4:GetText()=='Help','following tooltip lines must be preserved')
      PvPMeter.UpdateUnitThreatTooltip(tip);assert(tip:NumLines()==4,'tooltip must not duplicate threat text')
      local npc=tooltip('NpcTest','npc')
      PvPMeter.UpdateUnitThreatTooltip(npc);assert(npc:NumLines()==3,'NPC tooltip must not get player threat')
      targetEnabled=false
      local function font(text)
        return {GetObjectType=function()return 'FontString'end,GetText=function()return text end,GetTextColor=function()return 1,1,1 end}
      end
      local function frame(name,regions,children,kind)
        local f={shown=true}
        function f:GetName()return name end
        function f:IsShown()return self.shown end
        function f:GetObjectType()return kind or 'Frame' end
        function f:GetNumRegions()return #regions end
        function f:GetRegions()return unpack(regions)end
        function f:GetNumChildren()return #children end
        function f:GetChildren()return unpack(children)end
        function f:GetFrameLevel()return 5 end
        return f
      end
      local function bar(r,g,b)
        local f=frame(nil,{}, {},'StatusBar')
        function f:GetMinMaxValues()return 0,100 end
        function f:GetStatusBarColor()return r,g,b end
        return f
      end
      local border={GetObjectType=function()return 'Texture'end,GetTexture=function()return 'Interface/Tooltips/Nameplate-Border'end}
      local enemy=frame(nil,{font('|cffabcdefEnemy|r'),border},{bar(1,0,0)})
      local allyName=frame(nil,{font('Friend'),font('<A much longer guild name>')},{})
      local friend=frame('NamePlate7',{}, {bar(0,1,0),allyName})
      local creature=frame(nil,{font('Critter'),border},{bar(1,0,0)})
      local wrapper=frame('Wrapper',{}, {enemy,friend,creature})
      WorldFrame=frame('WorldFrame',{}, {wrapper})
      TEST.setOwn(5000);TEST.save('Enemy',8000);TEST.save('Friend',8000,true)
      TEST.scan()
      assert(enemy.PvPMeterMarker and enemy.PvPMeterMarker:IsShown(),'enemy marker must render on native plates')
      assert(friend.PvPMeterMarker and friend.PvPMeterMarker:IsShown(),'strong ally marker must render on nested reskinned plates')
      assert(enemy.PvPMeterMarker.parent==enemy and friend.PvPMeterMarker.parent==friend)
      assert(enemy.PvPMeterMarker.icon.texture:find('Icon_8',1,true),'strong enemy must get a skull')
      assert(enemy.PvPMeterMarker.point[1]=='RIGHT' and enemy.PvPMeterMarker.point[3]=='LEFT','default icon must sit left of the V plate')
      PvPMeter.db.markerPosition='top';TEST.scan()
      assert(enemy.PvPMeterMarker.point[1]=='BOTTOM' and enemy.PvPMeterMarker.point[3]=='TOP')
      PvPMeter.db.markerPosition='right';TEST.scan()
      assert(enemy.PvPMeterMarker.point[1]=='LEFT' and enemy.PvPMeterMarker.point[3]=='RIGHT')
      PvPMeter.db.markerPosition='left'
      assert(friend.PvPMeterMarker.icon.texture:find('Icon_3',1,true),'strong ally must get a diamond')
      assert(not creature.PvPMeterMarker,'unknown NPC must not get a GS marker')
      TEST.save('Friend',6000,true);TEST.scan()
      assert(not friend.PvPMeterMarker:IsShown(),'allies under +30% must stay unmarked')
      enemy.shown=false;TEST.scan();assert(not enemy.PvPMeterMarker:IsShown(),'hidden plates must not keep floating markers')
      enemy.shown=true;TEST.scan()
      assert(enemy.PvPMeterMarker:IsShown(),'reused V plates must restore their marker')
      assert(PvPMeter:GetStatus().shownMarkers==1,'reused plates must return to the active set')
      enemy.shown=false;TEST.scan()
      assert(not enemy.PvPMeterMarker:IsShown(),'reused plate must also disappear on its second hide')
      local _,scores=TEST.runtime()
      for i=1,2000 do TEST.save('Transient'..i,4000)end
      TEST.prune(now+61)
      local count=0;for _ in pairs(scores)do count=count+1 end
      assert(count<=512,'runtime player score cache must stay bounded')
      TEST.prune(now+1900)
      assert(next(scores)==nil,'expired runtime scores must be evicted, observations remain separate')
      Recount={db={profile={CurDataSet='OverallData'}},db2={combatants={Wednes={Fights={OverallData={}}}}},
        MergedPetDamageDPS=function()return 10000,1000 end}
      local damage=TEST.estimate(nil,2500,'Unseen')
      assert(damage.dpsMin==500 and damage.dpsMax==500,'GS estimate from Recount must handle absent weapon damage')
      TEST.setOwn(5000)
      local requests=0;local requested={}
      function GearScore_Request(name)requests=requests+1;requested[name]=true end
      for i=1,100 do TEST.request('player','Pending'..i)end
      assert(requests==1,'GS requests must have a global cap')
      for i=1,10 do now=now+1.1;TEST.processRequests()end
      assert(requests==11 and requested.Pending11,'the capped queue must not starve later players')
      now=now+1.1;TEST.request(nil,'UnknownCreature')
      assert(requests==11,'unknown NPC names must not generate GS requests')
      local ownReads=0
      local oldProvider=GearScore_GetScore
      function GearScore_GetScore()ownReads=ownReads+1;return 5000 end
      for i=1,100 do now=now+10;TEST.refreshOwn(true)end
      assert(ownReads==0,'known own GS must not be recalculated even for forced reports')
      PvPMeterEventFrame.OnEvent(nil,'UNIT_INVENTORY_CHANGED','player');TEST.refreshOwn(false)
      assert(ownReads==1,'equipment changes must invalidate the cached own GS')
      GearScore_GetScore=oldProvider
      PvPMeter.db.healthSamples={all={},classes={}}
      TEST.sample(nil,4000,10000,'MAGE')
      TEST.sample(nil,5000,15000,'MAGE')
      TEST.sample(nil,6000,20000,'MAGE')
      local first=TEST.infer(15000,'MAGE')
      local runtime=TEST.runtime();local inference=runtime.inference
      assert(first and inference['MAGE:15000'])
      for i=1,100 do assert(TEST.infer(15000,'MAGE')==first)end
      assert(runtime.inference==inference and runtime.inferenceCount==1,'same HP and model must reuse the inference')
      TEST.sample(nil,10000,15000,'MAGE')
      assert(TEST.infer(15000,'MAGE')~=first,'new sample must invalidate the model result')
      GS_Data={Lasthavens={Players={Changed={GearScore=4000}}}}
      TEST.save('Changed',5000)
      assert(TEST.cached('Changed')==5000,'an unchanged old provider row must not replace a fresh direct result')
      GS_Data.Lasthavens.Players.Changed.GearScore=6000
      assert(TEST.cached('Changed')==6000,'a changed provider row must replace the cached result')
      GS_Data=nil
      local cvars={nameplateShowEnemies='0',nameplateShowFriends='0'}
      function GetCVar(key)return cvars[key]end
      function SetCVar(key,value)cvars[key]=value end
      PvPMeter.ApplyNameplateSettings()
      assert(cvars.nameplateShowEnemies=='1' and cvars.nameplateShowFriends=='1')
      PvPMeter.db.enemyEnabled=false;PvPMeter.ApplyNameplateSettings()
      assert(cvars.nameplateShowEnemies=='0' and cvars.nameplateShowFriends=='1','enemy checkbox must disable enemy plates without V')
      PvPMeter.db.enemyEnabled=true;PvPMeter.db.friendlyEnabled=false;PvPMeter.ApplyNameplateSettings()
      assert(cvars.nameplateShowEnemies=='1' and cvars.nameplateShowFriends=='0','friendly checkbox must disable friendly plates without V')
      PvPMeter.db.friendlyEnabled=true;PvPMeter.ApplyNameplateSettings()
      local bgActive=true;local dead=true;local ghost=false;local releases=0
      UIParent=CreateFrame('Frame','UIParent')
      function GetBattlefieldStatus(index)
        if index==1 and bgActive then return 'active','Warsong Gulch' end
        return 'none',nil
      end
      function UnitIsDeadOrGhost()return dead or ghost end
      function UnitIsGhost()return ghost end
      function RepopMe()releases=releases+1;ghost=true;dead=true end
      PvPMeter.db.battlegroundRespawnEnabled=true
      PvPMeter.db.battlegroundAutoRelease=true
      PvPMeter.db.battlegroundRespawnDefault=15
      PvPMeter.db.battlegroundRespawnIntervals={}
      targetEnabled=true
      now=100;TEST.bgRefresh(now,true);TEST.bgStart(now);TEST.bgUpdate(.1)
      assert(TEST.bgState.active and TEST.bgState.interval==15,'BG death must select the configured interval')
      assert(TEST.bgState.frame.title.text=='Убит: Target — GS 6,000','BG death frame must show the killer and exact GS when target is known')
      assert(TEST.bgState.frame.hint.text:find('Автоматическое высвобождение через',1,true),'enabled auto-release must show its countdown')
      now=110.1;TEST.bgUpdate(.1)
      assert(releases==1,'automatic release must happen five seconds before respawn by default')
      assert(TEST.bgState.deathAt>0,'release attempt must not corrupt the pending timer')
      TEST.bgFinish(now);assert(TEST.bgState.deathAt==0,'ghost release must clear the visible timer')
      targetEnabled=false
      ghost=false;dead=true;releases=0;PvPMeter.db.battlegroundAutoRelease=false
      now=200;TEST.bgRefresh(now,true);TEST.bgStart(now);TEST.bgUpdate(.1)
      assert(TEST.bgState.frame.hint.text=='','disabled auto-release must hide its hint line')
      now=215;dead=false;TEST.bgUpdate(.1)
      assert(PvPMeter.db.battlegroundRespawnIntervals.warsong_gulch==15,'automatic respawn must learn the real map interval')
      assert(not TEST.bgState.frame:IsShown(),'timer must hide after resurrection')
      -- A real PLAYER_ALIVE can arrive before the configured wave. The next
      -- cycle must use that observed correction and explain the signed delta.
      ghost=false;dead=true;now=230;TEST.bgStart(now)
      dead=false;now=237;TEST.bgUpdate(.1)
      assert(PvPMeter.db.battlegroundRespawnIntervals.warsong_gulch==7,'actual resurrection must correct the saved interval')
      local sawRespawnCorrection=false
      for _,line in ipairs(chat)do if line:find('Время респавна скоректировано (-8 с)',1,true)then sawRespawnCorrection=true end end
      assert(sawRespawnCorrection,'respawn correction must be announced with a signed delta')
      PvPMeter.db.battlegroundRespawnIntervals.warsong_gulch=15;TEST.bgState.interval=15
      TEST.bgState.nextRespawnAt=230;TEST.bgState.lastResurrectAt=0
      ghost=false;dead=true;releases=0;PvPMeter.db.battlegroundAutoRelease=true;PvPMeter.db.battlegroundAutoReleaseSeconds=2
      now=229;TEST.bgStart(now)
      assert(TEST.bgState.skippedCycle and TEST.bgState.respawnAt==245,'a late death must wait for the following resurrection cycle')
      now=243.1;TEST.bgUpdate(.1)
      assert(releases==0,'late death must not auto-release inside the configured window')
      dead=false;now=245;TEST.bgUpdate(.1)
      ghost=false;dead=true;releases=0;now=248;TEST.bgStart(now);now=258.1;TEST.bgUpdate(.1)
      assert(releases==1,'an early death may auto-release at the configured threshold')
      ghost=false;dead=true;releases=0;PvPMeter.db.battlegroundAutoRelease=false
      now=300;TEST.bgRefresh(now,true);TEST.bgStart(now);now=315;dead=false;TEST.bgUpdate(.1)
      dead=true;ghost=false;bgActive=false;now=316;TEST.bgUpdate(.1)
      assert(not TEST.bgState.active and not TEST.bgState.frame:IsShown(),'leaving BG must hide and stop the timer')
    ''')
    lua.execute('''
      categories={};UISpecialFrames={};tinsert=table.insert;getglobal=function(name)return _G[name]end
      local function object(name)
        local obj={name=name,width=500,height=600,scripts={},points={}}
        function obj:GetName()return self.name end
        function obj:SetText(text)self.text=text end
        function obj:GetText()return self.text or '' end
        function obj:SetWidth(value)self.width=value end
        function obj:GetWidth()return self.width end
        function obj:SetHeight(value)self.height=value end
        function obj:GetHeight()return self.height end
        function obj:GetStringHeight()return 600 end
        function obj:SetScript(event,handler)self.scripts[event]=handler end
        function obj:SetPoint(...)self.points[#self.points+1]={...}end
        function obj:CreateFontString()return object()end
        function obj:CreateTexture()return object()end
        return setmetatable(obj,{__index=function(_,key)
          if key=='SetObeyStepOnDrag' then return nil end
          if key:sub(1,3)=='Set' or key=='Hide' or key=='Show' or key=='RegisterForDrag' or key=='EnableMouse' then return function()end end
          error('Unexpected UI API: '..key)
        end})
      end
      function CreateFrame(_,name,_,template)
        local obj=object(name)
        if name then
          _G[name]=obj
          for _,suffix in ipairs({'Text','Low','High'})do _G[name..suffix]=object()end
        end
        return obj
      end
      function InterfaceOptions_AddCategory(frame)categories[#categories+1]=frame end
      function UIDropDownMenu_SetWidth(frame,width)assert(type(frame)=='table' and type(width)=='number')end
      function UIDropDownMenu_SetText(frame,text)assert(type(frame)=='table' and type(text)=='string')end
      function UIDropDownMenu_CreateInfo()return {}end
      function UIDropDownMenu_AddButton()end
      function UIDropDownMenu_Initialize(frame,fn)fn(frame,1)end
    ''')
    lua.execute(core.with_name('Config.lua').read_text(encoding='utf8'))
    lua.execute('''
      assert(#categories==3,'all settings categories must register on 3.3.5')
      PvPMeterOptionsScroll.scripts.OnSizeChanged(PvPMeterOptionsScroll,400)
      PvPMeterStatsScroll.scripts.OnSizeChanged(PvPMeterStatsScroll,400)
      PvPMeterDebugScroll.scripts.OnSizeChanged(PvPMeterDebugScroll,400)
      assert(PvPMeterOptionsContent.width<=400 and PvPMeterDebugText.width<=400)
      assert(PvPMeterRefreshStats.points[1][3]==-70)
      assert(PvPMeterSendData:GetText()=='Отправить данные' and PvPMeterStatsSendData:GetText()=='Отправить данные')
      assert(PvPMeterEnemiesText:GetText()=='Всегда показывать над врагами')
      assert(PvPMeterFriendsText:GetText()=='Всегда показывать над союзниками')
    ''')
print('PvPMeter Lua 5.1: real font metrics at 3 scales, delayed reply/cached misses, full top, ack and character isolation passed')
print('PvPMeter settings: legacy dropdown arguments, missing modern slider API, 3 categories, 400px resize passed')
print('PvPMeter /pvpme: self and target percentile chat sentences passed')
print('PvPMeter: manual multi-batch resend without cooldown, number formatting, native player tooltip order and NPC exclusion passed')
print('PvPMeter markers: native/nested plates, colored names, enemy skull, +30% ally diamond, NPC/hidden exclusions and plate settings passed')
