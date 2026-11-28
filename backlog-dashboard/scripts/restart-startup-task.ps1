# backlog-dashboard を、登録済みのスタートアップタスク経由で安全に再起動する。
# VS Code のPowerShellターミナル、Windows Terminal のどちらから実行してもよい。
# 起動する node はタスクスケジューラから独立して実行されるため、実行元の端末は閉じてよい。

$ErrorActionPreference = 'Stop'

# BT-489: find the server by socket owner, not by the LISTEN state (see server-process.ps1)
. (Join-Path $PSScriptRoot 'server-process.ps1')

$TaskName = 'BacklogDashboardAutoStart'
$ServerDir = Split-Path -Parent $PSScriptRoot

# ポート番号はconfig.jsonのport値を使う(BM-011)。config.json未作成(clone直後)の場合はserver.jsと同じ3333にフォールバックする。
$ConfigPath = Join-Path $ServerDir 'config.json'
$Port = 3333
if (Test-Path -LiteralPath $ConfigPath) {
    $config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
    if ($config.port) { $Port = $config.port }
}

$ExpectedVersion = (Get-Content -LiteralPath (Join-Path $ServerDir 'package.json') -Raw | ConvertFrom-Json).version
# BM-064: サーバーが127.0.0.1(IPv4限定)でバインドするようになったため、ヘルスチェックも
# "localhost"ではなく"127.0.0.1"を直接指定する。"localhost"はIPv6(::1)を先に解決しようとし、
# 失敗してからIPv4へフォールバックする遅延が発生することがあり、-TimeoutSec 2の短い予算では
# フォールバック前にタイムアウトして「healthyと判定できない」誤検知が起きるため。
$HealthUri = "http://127.0.0.1:$Port/api/health"
# BM-064: タスク件数の増加等でサーバー起動(ボード初期化)が遅くなる傾向がある(BM-048で別途調査中)。
# 15秒では起動完了前にタイムアウトして誤検知することがあったため、30秒に伸ばして様子を見る。
$TimeoutSeconds = 30

function Get-Health {
    try {
        return Invoke-RestMethod -Uri $HealthUri -TimeoutSec 2 -ErrorAction Stop
    } catch {
        return $null
    }
}

function Wait-Until {
    param(
        [scriptblock]$Condition,
        [string]$FailureMessage
    )

    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    do {
        if (& $Condition) { return }
        Start-Sleep -Milliseconds 250
    } while ((Get-Date) -lt $deadline)
    throw $FailureMessage
}

# Append one line to logs/restart.log (ASCII). Never fails the restart.
function Write-RestartLog {
    param([string]$Message)

    Write-Host $Message
    try {
        $logDir = Join-Path $ServerDir 'logs'
        if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
        $timestamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
        Add-Content -LiteralPath (Join-Path $logDir 'restart.log') -Value "[$timestamp] $Message" -Encoding ascii
    } catch { }
}

try {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    $health = Get-Health
    $owners = @(Get-PortOwnerProcessIds -Port $Port)

    if ($owners.Count -gt 0) {
        if (-not $health -or $health.status -ne 'ok') {
            throw "Port $Port is in use (PID $($owners -join ', ')), but it is not a healthy backlog-dashboard instance. It was not stopped."
        }

        $serverProcessId = $null
        foreach ($ownerId in $owners) {
            if (Test-ServerProcess -ProcessId $ownerId) { $serverProcessId = $ownerId; break }
        }
        if (-not $serverProcessId) {
            throw "Port $Port is owned by PID $($owners -join ', '), which is not the expected node server.js process. It was not stopped."
        }

        Write-RestartLog "Stopping backlog-dashboard (PID $serverProcessId)..."
        Stop-Process -Id $serverProcessId -ErrorAction Stop
        Wait-Until -Condition { -not (Get-Process -Id $serverProcessId -ErrorAction SilentlyContinue) } `
            -FailureMessage "backlog-dashboard (PID $serverProcessId) did not exit within $TimeoutSeconds seconds."
    } elseif ($health -and $health.status -eq 'ok') {
        # The server answers but no socket owner was found: starting a second one would fail on the port, so stop here.
        throw "backlog-dashboard answers on port $Port, but its process could not be found from the socket table. It was not stopped. Stop it manually (node server.js) and run this script again."
    } else {
        Write-RestartLog "No server on port $Port. Starting backlog-dashboard..."
    }

    Write-RestartLog "Starting scheduled task $TaskName..."
    Start-ScheduledTask -InputObject $task
    Wait-Until -Condition {
        $currentHealth = Get-Health
        $currentHealth -and $currentHealth.status -eq 'ok' -and $currentHealth.apiVersion -eq $ExpectedVersion
    } -FailureMessage "backlog-dashboard did not become healthy with API version $ExpectedVersion within $TimeoutSeconds seconds."

    $finalHealth = Get-Health
    Write-RestartLog "Restarted backlog-dashboard successfully: API version $($finalHealth.apiVersion)"
} catch {
    Write-RestartLog "ERROR: $($_.Exception.Message)"
    Write-Error $_.Exception.Message
    exit 1
}
