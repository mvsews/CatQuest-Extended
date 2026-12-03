param(
    [double]$Days = 30,
    [int]$Top = 50,
    [string]$Locale = "ruRU",
    [string]$ClientVersion = "3.3.5a",
    [string]$Zone = "",
    [int]$MinRequests = 1,
    [switch]$Json
)

$ErrorActionPreference = "Stop"
$scriptPath = Join-Path $PSScriptRoot "report_missing_places.py"
if (-not (Test-Path -LiteralPath $scriptPath)) {
    throw "Missing report script: $scriptPath"
}

function Quote-Bash([string]$Value) {
    # Bash double quotes keep spaces and apostrophes intact. Escape the few
    # characters that retain a meaning inside double quotes.
    $escaped = $Value.Replace('\\', '\\\\').Replace('"', '\\"').Replace('$', '\\$')
    return '"' + $escaped + '"'
}

$command = "/srv/CatQuest/venv/bin/python - --db /srv/CatQuest/voice.sqlite3" +
    " --days $Days --top $Top --locale " + (Quote-Bash $Locale) +
    " --client-version " + (Quote-Bash $ClientVersion) +
    " --min-requests $MinRequests"
if ($Zone) { $command += " --zone " + (Quote-Bash $Zone) }
if ($Json) { $command += " --json" }

Get-Content -LiteralPath $scriptPath -Raw | ssh skynes $command
