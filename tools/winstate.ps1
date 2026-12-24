# For the tests: reads or pokes a window by title.
#   winstate.ps1 <title> [minimise | picked]
# "picked" announces the window as the foreground one, as a click in the taskbar
# would, without really taking the focus away from whoever is using the PC.
param([string]$Title, [string]$Do = '')
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class W {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string c, string t);
  [DllImport("user32.dll")] public static extern IntPtr GetWindowLongPtrW(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr h, out uint k, out byte a, out uint f);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern void NotifyWinEvent(uint e, IntPtr h, int o, int c);
}
"@
$h = [W]::FindWindow([NullString]::Value, $Title)
if ($h -eq [IntPtr]::Zero) { '{}'; exit 1 }
if ($Do -eq 'minimise') { [void][W]::ShowWindow($h, 7); Start-Sleep -Milliseconds 400 }
if ($Do -eq 'picked') { [W]::NotifyWinEvent(3, $h, 0, 0); Start-Sleep -Milliseconds 400 }
$ex = [W]::GetWindowLongPtrW($h, -20).ToInt64()
$k = [uint32]0; $a = [byte]0; $f = [uint32]0
[void][W]::GetLayeredWindowAttributes($h, [ref]$k, [ref]$a, [ref]$f)
@{ layered = [bool]($ex -band 0x80000); through = [bool]($ex -band 0x20); topmost = [bool]($ex -band 8); alpha = $a; minimised = [W]::IsIconic($h) } | ConvertTo-Json -Compress
