param([Parameter(Mandatory = $true)][string]$Consumer)
$ErrorActionPreference = 'Stop'

Add-Type @'
using System.Runtime.InteropServices;
public static class TestConsole {
    [DllImport("kernel32.dll")]
    public static extern bool FreeConsole();
    [DllImport("kernel32.dll")]
    public static extern bool AllocConsole();
    [DllImport("kernel32.dll")]
    public static extern bool SetConsoleCtrlHandler(System.IntPtr handler, bool add);
    [DllImport("kernel32.dll")]
    public static extern bool GenerateConsoleCtrlEvent(uint controlEvent, uint group);
}
'@

$consumerPath = (Resolve-Path $Consumer).Path
$node = (Get-Command node.exe -CommandType Application -TotalCount 1).Source
$scratch = Join-Path $consumerPath ("interrupt-" + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($scratch)
$homeDir = Join-Path $scratch 'db'
$healthName = 'interrupt-ready'
$health = Join-Path $scratch $healthName
$server = $null
try {
    [void][TestConsole]::FreeConsole()
    if (![TestConsole]::AllocConsole()) { throw 'Could not allocate an isolated console' }
    $start = [Diagnostics.ProcessStartInfo]::new($node)
    $start.WorkingDirectory = $consumerPath
    $start.UseShellExecute = $false
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($arg in @('node_modules/@sidebase/sidegres/dist/cli/main.mjs', 'start', '--dir', $homeDir, '--health-file', $health, '--host', '127.0.0.1', '--port', '0', '--no-interactive', '--no-splash')) {
        $start.ArgumentList.Add($arg)
    }
    $server = [Diagnostics.Process]::Start($start)
    $output = $server.StandardOutput.ReadToEndAsync()
    $errors = $server.StandardError.ReadToEndAsync()
    # Ignore Ctrl+C here after starting the child so it does not inherit that setting.
    if (![TestConsole]::SetConsoleCtrlHandler([IntPtr]::Zero, $true)) { throw 'Could not configure the console handler' }
    $readiness = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path $health) -and !$server.HasExited -and $readiness.ElapsedMilliseconds -lt 30000) {
        [void]$server.WaitForExit(50)
    }
    if (!(Test-Path $health) -or $server.HasExited) { throw 'Sidegres did not become ready' }
    if (![TestConsole]::GenerateConsoleCtrlEvent(0, 0)) { throw 'Could not send Ctrl+C' }
    if (!$server.WaitForExit(10000)) { throw 'Sidegres did not exit after Ctrl+C' }
    if ($server.ExitCode -ne 0 -or $output.Result -notmatch 'SIGINT received' -or (Test-Path $health) -or (Test-Path (Join-Path $homeDir 'server.json'))) {
        throw "Ctrl+C did not shut down Sidegres cleanly: $($output.Result) $($errors.Result)"
    }
    Write-Output 'Ctrl+C shut down the packed CLI and removed its readiness and ownership files'
} finally {
    if ($server) {
        if (!$server.HasExited) { $server.Kill(); $server.WaitForExit() }
        $server.Dispose()
    }
    [void][TestConsole]::FreeConsole()
    Remove-Item -LiteralPath $scratch -Recurse -Force
}
