# Clear first-sign-in UI only on the disposable hosted Windows ARM64 runner.
# https://github.com/actions/runner-images/issues/14069
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted' -or
    $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ARCH -ne 'ARM64') {
    throw 'Desktop preparation requires a GitHub-hosted Windows ARM64 runner'
}

$policy = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE'
New-Item -Path $policy -Force | Out-Null
Set-ItemProperty -Path $policy -Name DisablePrivacyExperience -Type DWord -Value 1
$session = (Get-Process -Id $PID).SessionId
foreach ($name in 'UserOOBEBroker', 'WWAHost') {
    foreach ($process in @(Get-Process -Name $name -ErrorAction SilentlyContinue | Where-Object SessionId -EQ $session)) {
        Write-Host "Closing first-sign-in process $name ($($process.Id))"
        Stop-Process -InputObject $process -Force
        if (-not $process.WaitForExit(5000)) { throw "First-sign-in process $name did not exit" }
    }
}

# The shell may expose Start after the privacy window exits. Keep its host alive.
Add-Type -Namespace FrameForwardingCI -Name Shell -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
[DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr window, int attribute, out int value, int size);
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
public static bool StartIsOpen() {
    var window = FindWindow("Windows.UI.Core.CoreWindow", "Start");
    if (window == IntPtr.Zero || !IsWindowVisible(window)) return false;
    int cloaked;
    int result = DwmGetWindowAttribute(window, 14, out cloaked, 4);
    System.Runtime.InteropServices.Marshal.ThrowExceptionForHR(result);
    return cloaked == 0;
}
public static void Escape() {
    keybd_event(0x1B, 0, 0, UIntPtr.Zero);
    keybd_event(0x1B, 0, 2, UIntPtr.Zero);
}
'@
if ([FrameForwardingCI.Shell]::StartIsOpen()) {
    [FrameForwardingCI.Shell]::Escape()
    $wait = [Diagnostics.Stopwatch]::StartNew()
    while ([FrameForwardingCI.Shell]::StartIsOpen()) {
        if ($wait.ElapsedMilliseconds -ge 5000) { throw 'Start still covers the test desktop' }
        Start-Sleep -Milliseconds 50
    }
}
