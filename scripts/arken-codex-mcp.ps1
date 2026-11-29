param(
    [switch] $SetToken,
    [string] $TokenFile = (Join-Path $env:LOCALAPPDATA 'ArkenSpace\codex-mcp-token.dpapi')
)

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop

if ($SetToken) {
    $token = Read-Host -Prompt 'Arken Space MCP token' -AsSecureString
    try {
        if ($token.Length -lt 40 -or $token.Length -gt 128) {
            throw 'Invalid token length'
        }
        $null = New-Item -ItemType Directory -Path (Split-Path -Parent $TokenFile) -Force
        $token | ConvertFrom-SecureString | Set-Content -LiteralPath $TokenFile -Encoding Ascii
    } finally {
        $token.Dispose()
    }
    return
}

if (-not (Test-Path -LiteralPath $TokenFile -PathType Leaf)) {
    throw 'Run this script once with -SetToken to store the Arken Space token.'
}

$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$token = ConvertTo-SecureString ((Get-Content -LiteralPath $TokenFile -Raw).Trim())
$pointer = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($token)
try {
    $env:ARKEN_EDITOR_MODE = 'codex'
    $env:ARKEN_EDITOR_URL = 'https://arken-khar.space'
    $env:ARKEN_EDITOR_TOKEN = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    & $node (Join-Path $PSScriptRoot 'bionic-arken-mcp.mjs')
    exit $LASTEXITCODE
} finally {
    Remove-Item Env:ARKEN_EDITOR_TOKEN -ErrorAction SilentlyContinue
    [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
    $token.Dispose()
}
