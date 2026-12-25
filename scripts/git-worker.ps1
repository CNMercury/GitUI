param(
  [string]$BridgeDir = (Join-Path (Split-Path -Parent $PSScriptRoot) '.gitrail-bridge')
)

$ErrorActionPreference = 'Stop'
$requests = Join-Path $BridgeDir 'requests'
$responses = Join-Path $BridgeDir 'responses'
New-Item -ItemType Directory -Force -Path $requests, $responses | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
$gitExe = (Get-Command git -ErrorAction Stop).Source
Set-Location (Split-Path -Parent $BridgeDir)
Write-Output ('GITRAIL_WORKER_READY ' + $BridgeDir)

function ConvertTo-Base64([string]$value) {
  if ($null -eq $value) { return '' }
  $bytes = $utf8.GetBytes($value)
  return [Convert]::ToBase64String($bytes)
}

$handled = 0
while ($true) {
  $files = @(Get-ChildItem -LiteralPath $requests -ErrorAction SilentlyContinue | Where-Object { (-not $_.PSIsContainer) -and $_.Name.EndsWith('.json') } | Sort-Object Name)
  if ($files.Count -eq 0) { Start-Sleep -Milliseconds 20; continue }
  foreach ($file in $files) {
    $id = [IO.Path]::GetFileNameWithoutExtension($file.Name)
    $responsePath = Join-Path $responses ($id + '.json')
    try {
      $raw = [IO.File]::ReadAllText($file.FullName, $utf8)
      Remove-Item -LiteralPath $file.FullName -Force -ErrorAction SilentlyContinue
      $req = $raw | ConvertFrom-Json
      $id = [string]$req.id
      $responsePath = Join-Path $responses ($id + '.json')
      $stdout = ''; $stderr = ''; $code = 1; $timedOut = $false
      try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $gitExe
        $psi.Arguments = [string]$req.argLine
        $psi.WorkingDirectory = [string]$req.cwd
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.RedirectStandardInput = $false
        $psi.StandardOutputEncoding = $utf8
        $psi.StandardErrorEncoding = $utf8
        $psi.EnvironmentVariables['GIT_TERMINAL_PROMPT'] = '0'
        $psi.EnvironmentVariables['GIT_OPTIONAL_LOCKS'] = '0'
        $psi.EnvironmentVariables['GIT_EDITOR'] = 'true'
        $psi.EnvironmentVariables['GIT_SEQUENCE_EDITOR'] = 'true'
        $psi.EnvironmentVariables['GIT_MERGE_AUTOEDIT'] = 'no'
        $psi.EnvironmentVariables['GCM_INTERACTIVE'] = 'never'
        if ($req.env) { foreach ($prop in $req.env.PSObject.Properties) { $psi.EnvironmentVariables[$prop.Name] = [string]$prop.Value } }
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        [void]$proc.Start()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        $timeout = 30000
        if ($req.timeoutMs) { $timeout = [int]$req.timeoutMs }
        if (-not $proc.WaitForExit($timeout)) {
          $timedOut = $true
          try { $proc.Kill() } catch {}
          try { [void]$proc.WaitForExit(2000) } catch {}
          $code = 124
        } else {
          $code = $proc.ExitCode
        }
        try { $stdout = $outTask.Result } catch { $stdout = '' }
        try { $stderr = $errTask.Result } catch { $stderr = '' }
        $proc.Dispose()
      } catch {
        $stderr = 'Git worker error: ' + ($_ | Out-String)
        $code = 1
      }
      $obj = [ordered]@{ id = $id; code = [int]$code; stdout = (ConvertTo-Base64 $stdout); stderr = (ConvertTo-Base64 $stderr); timedOut = [bool]$timedOut }
      $json = $obj | ConvertTo-Json -Compress
      $tmp = $responsePath + '.tmp'
      [IO.File]::WriteAllText($tmp, $json, $utf8)
      Move-Item -LiteralPath $tmp -Destination $responsePath -Force
      $handled += 1
      if (($handled % 25) -eq 0) { Write-Output ('GITRAIL_WORKER_HANDLED ' + $handled) }
    } catch {
      try {
        $errObj = [ordered]@{ id = $id; code = 1; stdout = ''; stderr = (ConvertTo-Base64 ('Git worker error: ' + ($_ | Out-String))); timedOut = $false }
        [IO.File]::WriteAllText($responsePath, ($errObj | ConvertTo-Json -Compress), $utf8)
      } catch {}
    }
  }
  Start-Sleep -Milliseconds 10
}
