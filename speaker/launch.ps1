param([string]$Data = (Join-Path $env:USERPROFILE '.claude\read-aloud'))
# Starts the speaker through WMI, hidden, so it does not belong to the caller's process tree
# (Claude Code ends a hook's tree when the hook returns). A second copy exits on its own.
$py = Join-Path $Data 'venv\Scripts\pythonw.exe'
$script = Join-Path $PSScriptRoot 'speaker.py'
if (-not (Test-Path $py)) { Write-Error "Run setup.ps1 first: $py is missing"; exit 1 }
$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "`"$py`" `"$script`""
  CurrentDirectory = $Data
  ProcessStartupInformation = $si
}
exit $r.ReturnValue
