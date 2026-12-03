local addonName = ...
local ns = CatQuest335 or {}
CatQuest335 = ns
local L = ns.L

-- Books, notes, plaques and place lore read by a narrator. Audio comes from
-- the voice server like quest tracks; the data here (BookData.lua) finds the
-- track and holds the subtitles.
--   * a book or note: by its title and page, or an untitled text by its start;
--   * place lore: by the subzone name the lore text starts with, once per place.

local data = CatQuest335Books or { books = {}, titles = {} }

-- Place lore is progress of one character. Keep a local fallback keyed by
-- realm+GUID as well as the browser/server memory; this prevents an account
-- SavedVariables entry from suppressing lore for a different character when
-- the browser extension is not installed or has not identified the player yet.
local function PlaceHeardStore()
    local who = ns.CharacterSnapshot and ns.CharacterSnapshot()
    if who and who.realm and who.guid then
        ns.db.placesHeardByCharacter = ns.db.placesHeardByCharacter or {}
        local key = tostring(who.realm) .. "\t" .. string.upper(tostring(who.guid))
        ns.db.placesHeardByCharacter[key] = ns.db.placesHeardByCharacter[key] or {}
        return ns.db.placesHeardByCharacter[key]
    end
    ns.db.placesHeard = ns.db.placesHeard or {}
    return ns.db.placesHeard
end

local function ClearPlaceHeard(store)
    for hash in pairs(store or {}) do
        store[hash] = nil
    end
end

local function RemoteBookPath(hash)
    return "Interface\\AddOns\\CatQuest335_ServerVoices\\" .. tostring(ns.VoiceLocale() or "ruRU")
        .. "\\Sounds\\b\\" .. hash
end

-- English-client support.  The original CatQuest Books pack publishes a
-- stable alias table from English page text to the same Russian recordings.
-- Keep this lookup local to the book reader: Russian clients continue using
-- the title/prefix indexes below, while English clients get the exact same
-- narrator track instead of creating a false missing-book request.
local function TextHash(text)
    local h = 0
    for i = 1, #text do
        h = (h * 31 + string.byte(text, i)) % 4294967296
    end
    return string.format("%08x", h)
end

local EN_MIN = 12
local enCache = {}

local function EnLetters(text)
    return (text:gsub("[A-Z]", function(ch)
        return string.char(string.byte(ch) + 32)
    end):gsub("[^0-9a-z]", ""))
end

local function EnglishAliasHit(value)
    if type(value) == "string" then
        return data.books[value] and value or nil
    end
    if type(value) == "table" then
        for _, hash in ipairs(value) do
            if data.books[hash] then
                return hash
            end
        end
    end
end

local NAME_MAGIC = "[%^%$%(%)%%%.%[%]%*%+%-%?]"
local WORD_OPEN = "%f[0-9A-Za-z\128-\255]"
local WORD_CLOSE = "%f[^0-9A-Za-z\128-\255]"

local function DropEnglishName(text, name)
    local escaped = name:gsub(NAME_MAGIC, "%%%0")
    return (text:gsub(WORD_OPEN .. escaped .. WORD_CLOSE, " "))
end

local function FindBookEN(text)
    if not ns.BookAliasEN or type(text) ~= "string" or text == "" then
        return nil
    end
    -- Never let an English alias accidentally claim a Russian page.
    if text:find("[\208-\211][\128-\191]") then
        return nil
    end
    if enCache[text] ~= nil then
        return enCache[text] or nil
    end

    local tries = {}
    local name = UnitName and UnitName("player")
    if type(name) == "string" and name ~= "" then
        local withoutPunctuation = text:gsub("\194[\128-\191]", " ")
            :gsub("\226[\128-\191][\128-\191]", " ")
        local cleaned = DropEnglishName(DropEnglishName(withoutPunctuation, name), name:upper())
        tries[#tries + 1] = cleaned
        tries[#tries + 1] = DropEnglishName(cleaned, name:lower())
    end
    tries[#tries + 1] = text

    local found = false
    local seen = {}
    for _, candidate in ipairs(tries) do
        local letters = EnLetters(candidate)
        if #letters >= EN_MIN and not seen[letters] then
            seen[letters] = true
            local hash = EnglishAliasHit(ns.BookAliasEN[TextHash(letters)])
            if hash then
                found = hash
                break
            end
        end
    end
    enCache[text] = found
    return found or nil
end

local function Variant(book)
    if book.g == 1 then
        return ns.IsFemale() and "_f" or "_m"
    end
    return ""
end

local function Cues(book)
    local cues = book.c or {}
    if cues.x then
        return cues.x
    end
    if ns.IsFemale() and cues.f then
        return cues.f
    end
    return cues.m or cues.f or {}
end

local function FirstLine(book)
    local cues = book.c or {}
    local list = cues.x or cues.m or cues.f
    return list and list[1] and list[1][2] or ""
end

-- Text compared by its first bytes, with whitespace collapsed: page text and
-- the pack's first subtitle line start the same way.
local KEY_BYTES = 48
local function ContentKey(text)
    text = string.gsub(text or "", "%s+", " ")
    text = string.gsub(text, "^ ", "")
    if string.len(text) < 16 then
        return nil
    end
    return string.sub(text, 1, KEY_BYTES)
end

-- Lazy indexes: untitled texts by their start, place lore by its first line,
-- every entry by the start of its first subtitle line.
local prefixes, places, byContent
local function BuildIndexes()
    if prefixes then
        return
    end
    prefixes, places, byContent = {}, {}, {}
    for hash, book in pairs(data.books) do
        local key = ContentKey(FirstLine(book))
        if key and not byContent[key] then
            byContent[key] = hash
        end
    end
    local referenced = {}
    for key, hashes in pairs(data.titles) do
        for i = 1, #hashes do
            referenced[hashes[i]] = true
        end
        if string.sub(key, 1, 1) == "^" then
            prefixes[#prefixes + 1] = { text = string.sub(key, 2), hash = hashes[1] }
        end
    end
    for hash, book in pairs(data.books) do
        if not referenced[hash] then
            places[#places + 1] = { line = FirstLine(book), hash = hash }
        end
    end
end

-- Untitled text: compare its start with the pack's prefixes. "$N" in a prefix
-- is the player name; prefixes with other placeholders are skipped.
local function FindByText(text)
    if not text or text == "" then
        return nil
    end
    BuildIndexes()
    local name = UnitName and UnitName("player") or ""
    for i = 1, #prefixes do
        local prefix = string.gsub(prefixes[i].text, "%$[Nn]", function()
            return name
        end)
        if not string.find(prefix, "$", 1, true) and string.sub(text, 1, #prefix) == prefix then
            return prefixes[i].hash
        end
    end
end

-- The same book can be titled "страница 10" in one client and "стр. 10" in
-- another.
local function TitleVariants(title)
    local variants = { title }
    local short = string.gsub(title, "страница (%d+)", "стр. %1")
    local long = string.gsub(title, "стр%. (%d+)", "страница %1")
    if short ~= title then variants[#variants + 1] = short end
    if long ~= title then variants[#variants + 1] = long end
    return variants
end

function ns.FindBook(title, page, text)
    if title and title ~= "" then
        local englishTitle = ns.BookTitleEN and ns.BookTitleEN[title]
        local variants = TitleVariants(englishTitle or title)
        for i = 1, #variants do
            local hashes = data.titles[variants[i]]
            if hashes and hashes[page or 1] then
                return hashes[page or 1]
            end
        end
    end
    local englishHash = FindBookEN(text)
    if englishHash then
        return englishHash
    end
    local hash = FindByText(text)
    if hash then
        return hash
    end
    -- A book renamed between clients: find the page by what it says.
    BuildIndexes()
    local key = ContentKey(text)
    return key and byContent[key] or nil
end

-- Fallback for places missing from PlaceData.lua: a place lore entry that
-- starts with exactly this name, followed by a comma, a full stop or a dash.
-- Not by a space and a word: "Лагерь экспедиции" (Outland) must not read
-- "Лагерь экспедиции Эрнестуэя" (Stranglethorn Vale).
function ns.FindPlace(name)
    if not name or name == "" then
        return nil
    end
    BuildIndexes()
    for i = 1, #places do
        local line = places[i].line
        if string.sub(line, 1, #name) == name then
            local rest = string.sub(line, #name + 1, #name + 4)
            if rest == "" or string.find(rest, "^[,.:]") or string.find(rest, "^ [-\226]") then
                return places[i].hash
            end
        end
    end
end

-- Place lore of where the player is: prefer the exact subzone. When it has no
-- story, return its name for demand stats and the parent zone as a playback
-- fallback. A subzone named exactly like its zone is the zone itself.
function ns.PlaceHere()
    local zone = GetRealZoneText and GetRealZoneText() or ""
    local sub = GetSubZoneText and GetSubZoneText() or ""
    local table_ = data.places and data.places[zone]
    -- The addon ships a generated alias table, but the browser bridge also
    -- supplies the current server catalog. Prefer the server entry when it
    -- exists so newly published place lore works before an addon update.
    local serverAliases = type(CatQuest335_BridgeReady) == "table"
        and type(CatQuest335_BridgeReady.p) == "table" and CatQuest335_BridgeReady.p or nil
    local localAliasTable = data.placeAliases and data.placeAliases[zone]
    local serverAliasTable = serverAliases and serverAliases[zone]
    local areas = data.placeAreas and data.placeAreas[zone]
    local liveArea = tonumber(GetCurrentMapAreaID and GetCurrentMapAreaID()) or 0
    -- Instance map IDs are more stable than a localized display name.  The
    -- generated PlaceLore table contains these only for dungeon entries.
    if GetInstanceInfo and data.placeInstances then
        local _, _, _, _, _, _, _, mapID = GetInstanceInfo()
        local instance = data.placeInstances[tonumber(mapID) or 0]
        if instance then
            local instanceSub = instance.s and instance.s[sub]
            if instanceSub then
                if type(instanceSub) == "table" then
                    return instanceSub.h, instanceSub.n or sub, instance.z or instance.n,
                        tonumber(instanceSub.a) or liveArea, instance.h
                end
                return instanceSub, sub, instance.z or instance.n, instance.a or liveArea, instance.h
            end
            return instance.h, instance.n, instance.z, instance.a or liveArea
        end
    end
    local zoneHash = (table_ and table_._zone) or (serverAliasTable and serverAliasTable._zone)
        or (localAliasTable and localAliasTable._zone) or ns.FindPlace(zone)
    if sub ~= "" and sub ~= zone then
        local hash = (table_ and table_[sub]) or (serverAliasTable and serverAliasTable[sub])
            or (localAliasTable and localAliasTable[sub])
        if not hash and not table_ and not serverAliasTable and not localAliasTable then
            hash = ns.FindPlace(sub)
        end
        if hash then
            return hash, sub, zone, tonumber(areas and areas[sub]) or tonumber(areas and areas._zone) or liveArea,
                zoneHash
        end
        return nil, sub, zone, liveArea, zoneHash
    end
    if zoneHash then
        return zoneHash, zone, zone, tonumber(areas and areas._zone) or liveArea
    end
    if zone ~= "" or sub ~= "" then
        return nil, sub ~= "" and sub or zone, zone, liveArea
    end
end

-- The marker channel has room for 69 bytes. Keep the names useful while
-- never cutting a UTF-8 sequence in half. The extension turns this into a
-- signed /api/v1/place report.
local function Utf8Limit(text, limit)
    text = tostring(text or "")
    if string.len(text) <= limit then
        return text
    end
    local at = 1
    while at <= limit do
        local byte = string.byte(text, at)
        local size = byte < 128 and 1 or byte < 224 and 2 or byte < 240 and 3 or 4
        if at + size - 1 > limit then
            break
        end
        at = at + size
    end
    return string.sub(text, 1, at - 1)
end

function ns.ReportPlace(zone, name, hash, areaID, force)
    if not zone or zone == "" or not name or name == "" then
        return false
    end
    ns.state.placeReports = ns.state.placeReports or {}
    local cleanZone = Utf8Limit(zone, 22)
    local cleanHash = string.lower(tostring(hash or ""))
    if not string.match(cleanHash, "^%x%x%x%x%x%x%x%x$") then
        cleanHash = ""
    end
    areaID = math.floor(tonumber(areaID) or 0)
    if areaID < 0 or areaID > 9999999 then areaID = 0 end
    local areaText = tostring(areaID)
    -- Use the spare bytes from an empty hash for longer missing-place names.
    local cleanName = Utf8Limit(name, 69 - #cleanZone - #cleanHash - #areaText - 3)
    if cleanZone == "" or cleanName == "" then
        return false
    end
    local key = cleanZone .. "\t" .. cleanName .. "\t" .. cleanHash .. "\t" .. areaText
    if ns.state.placeReports[key] and not force then
        return false
    end
    local sent = ns.SendMessageBytes(4, { string.byte(cleanZone .. "\t" .. cleanName .. "\t" .. cleanHash .. "\t" .. areaText, 1, -1) })
    if sent then
        ns.state.placeReports[key] = true
    end
    return sent
end

local function BuildBookItem(hash, kind, title)
    local book = data.books[hash]
    if not book then
        return nil
    end
    if CatQuest335_LocalMode then
        return nil
    end
    local cues = Cues(book)
    local text = {}
    for i = 1, #cues do
        if cues[i][2] and cues[i][2] ~= "" then
            text[#text + 1] = cues[i][2]
        end
    end
    return {
        questID = 0,
        kind = kind,
        key = kind .. ":" .. hash,
        file = RemoteBookPath(hash .. Variant(book) .. ".ogg"),
        cues = cues,
        duration = tonumber(book.d) or 0,
        title = title,
        text = table.concat(text, "\n"),
        remote = true,
        cueIndex = 0,
    }
end

-- Opening a book or turning a page cuts the previous page and any place lore:
-- what the player is reading now comes first.
local function IsNarration(item)
    return item.kind == "book" or item.kind == "place"
end

local function DropBookItems()
    local active = ns.state.active
    if active and IsNarration(active) then
        ns.SilenceVoice()
        ns.state.active = nil
        -- Let the SFX channel come back before the next page starts.
        ns.state.resumeAt = GetTime() + 0.2
    end
    for _, list in ipairs({ ns.state.queue, ns.state.pending }) do
        for i = #list, 1, -1 do
            if IsNarration(list[i]) then
                table.remove(list, i)
            end
        end
    end
end

-- Death can move the player through unvisited places on the way from the
-- graveyard.  Keep quest and book audio, but discard place lore in progress.
local function DropPlaceItems()
    local active = ns.state.active
    if active and active.kind == "place" then
        ns.SilenceVoice()
        ns.state.active = nil
        ns.state.resumeAt = GetTime() + 0.2
        if ns.HideHead then ns.HideHead() end
    end
    for _, list in ipairs({ ns.state.queue, ns.state.pending }) do
        for i = #list, 1, -1 do
            if list[i].kind == "place" then table.remove(list, i) end
        end
    end
    if ns.ShowQueueStatus then ns.ShowQueueStatus(#ns.state.queue) end
end
ns.DropPlaceItems = DropPlaceItems

-- bookPages (settings): when a page is read through, turn to the next one;
-- ITEM_TEXT_READY then reads it like the button would.
local function TurnPage()
    if ns.db.bookPages == false or not (ItemTextFrame and ItemTextFrame:IsShown()) then
        return
    end
    if ItemTextHasNextPage and ItemTextHasNextPage() and ItemTextNextPage then
        ns.state.turningPage = true
        ItemTextNextPage()
    end
end

local function StopBooks()
    local active = ns.state.active
    if active and active.kind == "book" then
        ns.SilenceVoice()
        ns.state.active = nil
        ns.state.resumeAt = GetTime() + 0.2
        if ns.HideHead then
            ns.HideHead()
        end
    end
    for _, list in ipairs({ ns.state.queue, ns.state.pending }) do
        for i = #list, 1, -1 do
            if list[i].kind == "book" then
                table.remove(list, i)
            end
        end
    end
end

function ns.ReadOpenBook(manual)
    if not ns.db.enabled or not (ns.db.books or manual) then
        return false
    end
    local title = ItemTextGetItem and ItemTextGetItem()
    local page = ItemTextGetPage and ItemTextGetPage() or 1
    local hash = ns.FindBook(title, page, ItemTextGetText and ItemTextGetText())
    if not hash then
        return false
    end
    local item = BuildBookItem(hash, "book", title or L.BOOK_UNTITLED)
    if not item then
        return false
    end
    item.onFinish = TurnPage
    DropBookItems()
    return ns.PlayItem(item, true)
end

function ns.ResetPlaces()
    ClearPlaceHeard(PlaceHeardStore())
    if ns.db.remoteEnabled and not CatQuest335_LocalMode then
        pcall(PlaySoundFile, "Interface\\AddOns\\CatQuest335_ServerVoices\\places\\reset.ogg", "Master")
    end
    ns.Print(L.LORE_RESET)
end

-- force: /cq place replays the lore of the current place even if heard.
function ns.ReadPlace(force)
    if not force and ns.DungeonOwnsPlace and GetInstanceInfo then
        local _, _, _, _, _, _, _, mapID = GetInstanceInfo()
        if ns.DungeonOwnsPlace(mapID) then return false end
    end
    -- The Places checkbox is authoritative, including manual /cq place:
    -- disabling lore must not leave a path that still requests or plays it.
    if not ns.db.enabled or not ns.db.places then
        return false
    end
    -- Do this before reporting demand or marking a place as heard.  A ghost
    -- crossing a new subzone has not visited it for the purposes of lore.
    if UnitIsDeadOrGhost and UnitIsDeadOrGhost("player") then
        return false
    end
    -- As in the original: a story does not start in the middle of a fight.
    if not force and InCombatLockdown and InCombatLockdown() then
        ns.state.placeAfterCombat = true
        return false
    end
    local hash, name, zone, areaID, fallbackHash = ns.PlaceHere()
    local reported = ns.ReportPlace(zone, name, hash or "", areaID, force)
    local heardPlaces = PlaceHeardStore()
    -- Lasthavens: the extension keeps this list on the server per character.
    -- Merge it on every read, not only once per session: the character marker
    -- can arrive after the first zone event and then refresh the live bridge.
    if type(CatQuest335_BridgeHeard) == "table" then
        for _, heard in ipairs(CatQuest335_BridgeHeard) do
            if type(heard) == "string" and string.match(heard, "^%x%x%x%x%x%x%x%x$") then
                heardPlaces[heard] = true
            end
        end
    end
    local missingName = name
    local fallback = false
    if not hash and fallbackHash and zone and zone ~= "" then
        hash = fallbackHash
        name = zone
        fallback = true
    end
    if not hash then
        if force then
            ns.Print(reported and string.format(L.PLACE_REQUESTING, missingName) or L.PLACE_NONE)
        end
        return false
    end
    local item = BuildBookItem(hash, "place", name)
    if not item and fallbackHash and fallbackHash ~= hash and zone and zone ~= "" then
        item = BuildBookItem(fallbackHash, "place", zone)
        if item then
            hash = fallbackHash
            name = zone
            fallback = true
        end
    end
    if not item then
        if force then
            ns.Print(reported and string.format(L.PLACE_REQUESTING, missingName) or L.PLACE_NONE)
        end
        return false
    end
    -- 3.3.5 can emit several zone events while the map and subzone settle.
    -- The first event may start the parent-zone story and the next one may
    -- resolve to that same parent as a fallback.  Do not start the same
    -- narration twice in one transition; the second Music playback can be
    -- heard at the player's restored music volume and sounds very quiet.
    if not force then
        local recent = ns.state.recentPlaceRead
        local now = GetTime and GetTime() or 0
        local sameTrack = recent and recent.hash == hash
        local sameParent = recent and ((fallbackHash and recent.hash == fallbackHash)
            or (recent.fallbackHash and recent.fallbackHash == hash))
        if recent and now - (recent.at or 0) < 30 and (sameTrack or sameParent) then
            ns.VoiceLog(item, "skipped", "повторное авто-чтение зоны подавлено")
            return false
        end
    end
    -- Heard once is enough: visiting another unvoiced subzone must not replay
    -- the same parent-zone story unless the player clicked the button.
    if heardPlaces[hash] and not force then
        return false
    end
    local started = ns.PlayItem(item, force)
    if started then
        ns.state.recentPlaceRead = {
            hash = hash,
            fallbackHash = fallbackHash,
            zone = zone,
            at = GetTime and GetTime() or 0,
        }
        heardPlaces[hash] = true
    end
    if fallback and force then
        if started then
            ns.Print(string.format(reported and L.PLACE_REQUESTING_FALLBACK or L.PLACE_FALLBACK,
                missingName, zone))
        elseif reported then
            ns.Print(string.format(L.PLACE_REQUESTING, missingName))
        end
    end
    return started
end

-- "Voice" button in the book window: replay the page, or read it when
-- automatic reading is off. Shown only for pages that have a track.
local button
local hookedFrame
local function OpenPageHash()
    return ns.FindBook(
        ItemTextGetItem and ItemTextGetItem(),
        ItemTextGetPage and ItemTextGetPage() or 1,
        ItemTextGetText and ItemTextGetText()
    )
end

local function UpdateButton()
    if not ItemTextFrame then
        return
    end
    if hookedFrame ~= ItemTextFrame and ItemTextFrame.HookScript then
        hookedFrame = ItemTextFrame
        ItemTextFrame:HookScript("OnShow", function()
            -- Some 3.3.5 clients show the frame one frame after
            -- ITEM_TEXT_READY.  Recalculate once after the frame has its
            -- final size instead of polling on every frame.
            if C_Timer and C_Timer.After then
                C_Timer.After(0, UpdateButton)
            else
                UpdateButton()
            end
        end)
    end
    if not button then
        button = CreateFrame("Button", "CatQuest335BookButton", ItemTextFrame, "UIPanelButtonTemplate")
        button:SetWidth(96)
        button:SetHeight(22)
        -- Do not anchor below ItemTextScrollFrame: custom 3.3.5 clients can
        -- stretch that scroll frame to the bottom of the screen, putting the
        -- button outside ItemTextFrame.  The frame itself is stable across
        -- the stock and skinned book windows.
        button:SetPoint("BOTTOMLEFT", ItemTextFrame, "BOTTOMLEFT", 52, 20)
        if button.SetFrameLevel and ItemTextFrame.GetFrameLevel then
            button:SetFrameLevel(ItemTextFrame:GetFrameLevel() + 10)
        end
        button:SetText(L.BTN_READ)
        button:SetScript("OnClick", function()
            ns.ReadOpenBook(true)
        end)
    end
    if ns.db.readButton ~= false and OpenPageHash() then button:Show() else button:Hide() end
end
ns.UpdateBookButton = UpdateButton

local events = CreateFrame("Frame")
events:RegisterEvent("ITEM_TEXT_READY")
events:RegisterEvent("ITEM_TEXT_CLOSED")
events:RegisterEvent("PLAYER_REGEN_ENABLED")
events:RegisterEvent("PLAYER_DEAD")
events:RegisterEvent("PLAYER_ALIVE")
events:RegisterEvent("PLAYER_UNGHOST")
events:RegisterEvent("ZONE_CHANGED")
events:RegisterEvent("ZONE_CHANGED_INDOORS")
events:RegisterEvent("ZONE_CHANGED_NEW_AREA")
events:SetScript("OnEvent", function(_, event)
    local ok, err = pcall(function()
        if event == "ITEM_TEXT_READY" then
            UpdateButton()
            -- A page turned by bookPages goes on reading as the button would.
            local turning = ns.state.turningPage
            ns.state.turningPage = nil
            ns.ReadOpenBook(turning)
        elseif event == "ITEM_TEXT_CLOSED" then
            ns.state.turningPage = nil
            if ns.db.stopOnClose then
                StopBooks()
            end
        elseif event == "PLAYER_DEAD" then
            ns.state.placeAfterCombat = nil
            DropPlaceItems()
        elseif event == "PLAYER_ALIVE" or event == "PLAYER_UNGHOST" then
            ns.ReadPlace()
        elseif event == "PLAYER_REGEN_ENABLED" then
            if ns.state.placeAfterCombat then
                ns.state.placeAfterCombat = nil
                ns.ReadPlace()
            end
        else
            ns.ReadPlace()
        end
    end)
    if not ok then
        ns.Print(string.format(L.HANDLER_ERROR, tostring(event), tostring(err)))
    end
end)
