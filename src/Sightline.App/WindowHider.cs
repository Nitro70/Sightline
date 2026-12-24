using System.Runtime.InteropServices;
using System.Text.Json;

namespace Sightline;

/// <summary>
/// Puts another program's window out of sight while it is being shared.
///
/// Windows stops drawing a window that is minimised or off screen, which would
/// freeze the share. So the window stays where it is and keeps drawing, but is
/// made invisible and lets every click through. It is kept above the others,
/// because some programs stop drawing when they are fully covered.
///
/// A window left like that would be lost to its owner, so it comes back when
/// it is asked for, when it is activated (taskbar, Alt+Tab), when the share or
/// Sightline ends, and, from a note on disk, at the next start after a crash.
/// </summary>
internal sealed class WindowHider : IDisposable
{
    private const long Layered = 0x00080000, Transparent = 0x20, Topmost = 0x8;
    private const byte Invisible = 1; // 0 would make Windows skip drawing it
    private const uint UseAlpha = 2;
    private const uint NoSize = 1, NoMove = 2, NoActivate = 0x10, FrameChanged = 0x20;
    private const uint EventForeground = 3, EventMinimizeStart = 0x16;

    /// <summary>What a window looked like before it was hidden.</summary>
    private sealed record Before(long Hwnd, int ProcessId, long Style, uint Key, byte Alpha, uint Flags);

    private readonly string _notePath;
    private readonly Dictionary<long, Before> _hidden = new();
    private readonly WinEventProc _onEvent; // kept here so it is not collected while Windows holds it
    private IntPtr _foregroundHook, _minimizeHook;

    /// <summary>A hidden window came back without being asked for through <see cref="Show"/>.</summary>
    public event Action<long>? CameBack;

    public WindowHider(string profile)
    {
        _notePath = Path.Combine(profile, "hidden-windows.json");
        _onEvent = OnEvent;
        try
        {
            if (!File.Exists(_notePath)) return;
            foreach (var b in JsonSerializer.Deserialize<Before[]>(File.ReadAllText(_notePath)) ?? []) Restore(b);
            File.Delete(_notePath);
        }
        catch { }
    }

    /// <summary>Whether hiding makes sense for a window: not ours, and not part of the desktop itself.</summary>
    public static bool CanHide(IntPtr hwnd)
    {
        int pid = Native.WindowProcess(hwnd);
        return pid != 0 && pid != Environment.ProcessId && Native.WindowClass(hwnd) is not ("Progman" or "WorkerW" or "Shell_TrayWnd" or "Shell_SecondaryTrayWnd");
    }

    public void Hide(IntPtr hwnd)
    {
        long key = hwnd.ToInt64();
        if (_hidden.ContainsKey(key)) return;
        if (!CanHide(hwnd)) throw new InvalidOperationException("This window cannot be hidden.");
        if (IsHungAppWindow(hwnd)) throw new InvalidOperationException("That app is not responding right now.");
        long style = Native.GetWindowLongPtr(hwnd, Native.GWL_EXSTYLE).ToInt64();
        uint colour = 0, flags = 0;
        byte alpha = 255;
        if ((style & Layered) != 0 && !GetLayeredWindowAttributes(hwnd, out colour, out alpha, out flags))
            throw new InvalidOperationException("That app draws its window in a way that cannot be hidden.");

        GetWindowThreadProcessId(hwnd, out uint pid);
        var before = new Before(key, (int)pid, style, colour, alpha, flags);
        _hidden[key] = before;
        WriteNote(); // first, so a crash from here on can be undone
        Native.SetWindowLongPtr(hwnd, Native.GWL_EXSTYLE, new IntPtr(style | Layered | Transparent));
        if (!SetLayeredWindowAttributes(hwnd, 0, Invisible, UseAlpha))
        {
            Restore(before);
            _hidden.Remove(key);
            WriteNote();
            throw new InvalidOperationException("Windows does not let Sightline hide that app. This happens when it runs as administrator.");
        }
        KeepDrawing(hwnd);
        Hook();
    }

    /// <summary>Brings a window back. Does nothing if it is not hidden.</summary>
    public void Show(IntPtr hwnd, bool activate)
    {
        if (!_hidden.Remove(hwnd.ToInt64(), out var before)) return;
        Restore(before);
        WriteNote();
        if (_hidden.Count == 0) Unhook();
        if (activate) Native.SetForegroundWindow(hwnd);
    }

    public void ShowAll()
    {
        foreach (long h in _hidden.Keys.ToArray()) Show(new IntPtr(h), false);
    }

    private static void KeepDrawing(IntPtr hwnd)
    {
        if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 4); // back to its place without taking the focus
        // The first request on a window is often accepted but not carried out, so look and ask again.
        for (int i = 0; i < 4 && (Native.GetWindowLongPtr(hwnd, Native.GWL_EXSTYLE).ToInt64() & Topmost) == 0; i++)
        {
            if (i > 0) Native.SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, NoSize | NoMove | NoActivate);
            Native.SetWindowPos(hwnd, new IntPtr(-1), 0, 0, 0, 0, NoSize | NoMove | NoActivate);
        }
    }

    /// <summary>
    /// Every step waits for the other program, so that they happen in order. A
    /// program that hangs must not take us along: the work goes on by itself then.
    /// </summary>
    private static void Restore(Before b) => Task.Run(() => RestoreNow(b)).Wait(2000);

    private static void RestoreNow(Before b)
    {
        var hwnd = new IntPtr(b.Hwnd);
        GetWindowThreadProcessId(hwnd, out uint pid);
        if (pid != b.ProcessId) return; // closed, and the number may belong to another window by now
        if ((b.Style & Topmost) == 0) Native.SetWindowPos(hwnd, new IntPtr(-2), 0, 0, 0, 0, NoSize | NoMove | NoActivate);
        // Only our own additions are undone; the program may have changed other styles meanwhile.
        long now = Native.GetWindowLongPtr(hwnd, Native.GWL_EXSTYLE).ToInt64();
        if ((b.Style & Layered) != 0) SetLayeredWindowAttributes(hwnd, b.Key, b.Alpha, b.Flags);
        else SetLayeredWindowAttributes(hwnd, 0, 255, UseAlpha);
        Native.SetWindowLongPtr(hwnd, Native.GWL_EXSTYLE, new IntPtr((now & ~(Layered | Transparent)) | (b.Style & (Layered | Transparent))));
        Native.SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0, NoSize | NoMove | NoActivate | 4 /* keep the order */ | FrameChanged);
        RedrawWindow(hwnd, IntPtr.Zero, IntPtr.Zero, 0x0001 | 0x0004 | 0x0080 | 0x0400); // everything, frame and children too
    }

    private void WriteNote()
    {
        try
        {
            if (_hidden.Count == 0) File.Delete(_notePath);
            else File.WriteAllText(_notePath, JsonSerializer.Serialize(_hidden.Values));
        }
        catch { }
    }

    // ------------------------------------------------------------ what happens to hidden windows

    private void Hook()
    {
        if (_foregroundHook != IntPtr.Zero) return;
        _foregroundHook = SetWinEventHook(EventForeground, EventForeground, IntPtr.Zero, _onEvent, 0, 0, 0);
        _minimizeHook = SetWinEventHook(EventMinimizeStart, EventMinimizeStart, IntPtr.Zero, _onEvent, 0, 0, 0);
    }

    private void Unhook()
    {
        if (_foregroundHook != IntPtr.Zero) UnhookWinEvent(_foregroundHook);
        if (_minimizeHook != IntPtr.Zero) UnhookWinEvent(_minimizeHook);
        _foregroundHook = _minimizeHook = IntPtr.Zero;
    }

    private void OnEvent(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time)
    {
        if (obj != 0 || !_hidden.ContainsKey(hwnd.ToInt64())) return;
        if (evt == EventMinimizeStart) KeepDrawing(hwnd); // "show desktop" would freeze the share
        else
        {
            // Someone picked it in the taskbar or with Alt+Tab: they want to use it.
            Show(hwnd, false);
            CameBack?.Invoke(hwnd.ToInt64());
        }
    }

    public void Dispose()
    {
        ShowAll();
        Unhook();
    }

    private delegate void WinEventProc(IntPtr hook, uint evt, IntPtr hwnd, int obj, int child, uint thread, uint time);

    [DllImport("user32.dll")]
    private static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, WinEventProc fn, uint process, uint thread, uint flags);
    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hook);
    [DllImport("user32.dll")]
    private static extern bool IsHungAppWindow(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")]
    private static extern bool ShowWindowAsync(IntPtr hwnd, int how);
    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll")]
    private static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint key, out byte alpha, out uint flags);
    [DllImport("user32.dll")]
    private static extern bool SetLayeredWindowAttributes(IntPtr hwnd, uint key, byte alpha, uint flags);
    [DllImport("user32.dll")]
    private static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);
}
