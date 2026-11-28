# Helpers to find the backlog-dashboard server process by port (BT-489).
# Dot-source this file: . (Join-Path $PSScriptRoot 'server-process.ps1')
#
# Why not "Get-NetTCPConnection -State Listen": on some PCs the LISTEN row of a healthy server disappears
# from the TCP table view (state shows as 0 / Unknown) after the server has been running for a while.
# The server still answers and its connections still carry the right OwningProcess, so we look for any
# socket whose LOCAL port is the server port and whose owner PID is not 0 (state does not matter).
# Client-side sockets have an ephemeral local port, so they are never matched.
#
# NOTE: keep this file ASCII only. Windows PowerShell 5.1 reads BOM-less UTF-8 as the ANSI code page.

$script:ServerCommandPattern = '(^|\s)server\.js(\s|$)'

# Parse "netstat -ano" lines. Returns owner PIDs (int[]) of sockets whose local port is $Port.
# Line format: Proto  LocalAddress:Port  ForeignAddress:Port  State  PID  (the State column is optional for UDP)
function Get-PortOwnerProcessIdsFromNetstat {
    param(
        [string[]]$Lines,
        [int]$Port
    )

    $found = @()
    foreach ($line in $Lines) {
        if ($line -match '^\s*TCP\s+\S+:(\d+)\s+\S+\s+\S+\s+(\d+)\s*$') {
            if ([int]$Matches[1] -eq $Port -and [int]$Matches[2] -gt 0) {
                $found += [int]$Matches[2]
            }
        }
    }
    return @($found | Sort-Object -Unique)
}

# Owner PIDs (int[]) of sockets whose local port is $Port, regardless of the TCP state.
# Falls back to "netstat -ano" when Get-NetTCPConnection fails or returns nothing.
function Get-PortOwnerProcessIds {
    param([int]$Port)

    $found = @()
    try {
        $found = @(Get-NetTCPConnection -LocalPort $Port -ErrorAction Stop |
            Where-Object { $_.OwningProcess -gt 0 } |
            ForEach-Object { [int]$_.OwningProcess } |
            Sort-Object -Unique)
    } catch {
        $found = @()
    }
    if ($found.Count -eq 0) {
        try {
            $found = @(Get-PortOwnerProcessIdsFromNetstat -Lines @(netstat -ano 2>$null) -Port $Port)
        } catch {
            $found = @()
        }
    }
    return $found
}

# True when the process is node.exe running a command line that matches $CommandPattern (default: server.js).
function Test-ServerProcess {
    param(
        [int]$ProcessId,
        [string]$CommandPattern = $script:ServerCommandPattern
    )

    $info = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction SilentlyContinue
    return [bool]($info -and $info.Name -ieq 'node.exe' -and $info.CommandLine -match $CommandPattern)
}

# PID of the server process that owns $Port, or $null when none of the owners is the server.
function Get-ServerProcessId {
    param(
        [int]$Port,
        [string]$CommandPattern = $script:ServerCommandPattern
    )

    foreach ($ownerId in (Get-PortOwnerProcessIds -Port $Port)) {
        if (Test-ServerProcess -ProcessId $ownerId -CommandPattern $CommandPattern) { return $ownerId }
    }
    return $null
}
