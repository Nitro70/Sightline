using System.Diagnostics;
using System.Runtime.InteropServices;

namespace Sightline;

/// <summary>Which program's sound goes with a share, or why there is none.</summary>
/// <param name="ProcessId">The process whose sound (with its child processes) is meant; 0 for none.</param>
/// <param name="Exclude">True to take everything on the PC except that process.</param>
/// <param name="Name">What to call it in the UI.</param>
/// <param name="Reason">Why there is no sound: "self", "shell" or "gone".</param>
internal sealed record SoundTarget(int ProcessId, bool Exclude, string Name, string? Reason)
{
    /// <summary>
    /// The whole PC, minus Sightline itself. Without that the people watching
    /// would hear themselves come back. All our sound comes from the browser
    /// engine, and it has to be named: Windows does not count it as part of our
    /// own process tree here, although it is listed as our child process.
    /// </summary>
    public static SoundTarget WholePc(int browserProcessId) => new(browserProcessId, true, "PC", null);

    /// <summary>Only the program that owns a window.</summary>
    public static SoundTarget ForWindow(IntPtr hwnd)
    {
        int pid = Native.WindowProcess(hwnd);
        if (pid == 0) return new(0, false, "", "gone");
        if (pid == Environment.ProcessId) return new(0, false, "Sightline", "self");
        string path = Native.ProcessPath(pid);
        // Explorer is the parent of nearly everything started from the desktop, so
        // "Explorer and its children" would be close to the whole PC.
        if (Path.GetFileName(path).Equals("explorer.exe", StringComparison.OrdinalIgnoreCase)) return new(0, false, "File Explorer", "shell");
        return new(pid, false, AppName(path, pid), null);
    }

    private static string AppName(string path, int pid)
    {
        try
        {
            string? d = path.Length > 0 ? FileVersionInfo.GetVersionInfo(path).FileDescription?.Trim() : null;
            if (!string.IsNullOrEmpty(d) && d.Length <= 40) return d;
        }
        catch { }
        if (path.Length > 0) return Path.GetFileNameWithoutExtension(path);
        try { using var p = Process.GetProcessById(pid); return p.ProcessName; }
        catch { return "this app"; }
    }
}

/// <summary>
/// Records the sound of one target on its own thread and hands it over as
/// 48 kHz float stereo. Nothing is handed over while the target is silent.
/// </summary>
internal sealed class SoundCapture : IDisposable
{
    private const int BlockFrames = CoreAudio.SampleRate / 50; // 20 ms
    private const int QuietFrames = CoreAudio.SampleRate / 2; // keep going this long into a silence

    private readonly SoundTarget _target;
    private readonly Action<byte[]> _onBlock;
    private readonly Action<string?> _onState;
    private readonly ManualResetEvent _stop = new(false);
    private readonly byte[] _block = new byte[BlockFrames * CoreAudio.FrameBytes];
    private int _filled;
    private int _quiet = QuietFrames;

    /// <param name="onBlock">Called on the capture thread with each 20 ms of sound.</param>
    /// <param name="onState">Called on the capture thread: null once running, or what went wrong.</param>
    public SoundCapture(SoundTarget target, Action<byte[]> onBlock, Action<string?> onState)
    {
        _target = target;
        _onBlock = onBlock;
        _onState = onState;
        new Thread(Run) { IsBackground = true, Name = "sound capture", Priority = ThreadPriority.AboveNormal }.Start();
    }

    private bool Stopping => _stop.WaitOne(0);

    private void Run()
    {
        int failures = 0;
        while (!Stopping)
        {
            try
            {
                Capture(() => { failures = 0; _onState(null); });
            }
            catch (Exception ex)
            {
                // The output device can vanish for a moment (headphones unplugged): try again before giving up.
                if (++failures >= 4) { if (!Stopping) _onState(ex.Message); return; }
                _stop.WaitOne(400 * failures);
            }
        }
    }

    private void Capture(Action running)
    {
        using var ready = new AutoResetEvent(false);
        var (client, capture) = CoreAudio.OpenProcessLoopback(_target.ProcessId, _target.Exclude, ready);
        try
        {
            Marshal.ThrowExceptionForHR(client.Start());
            running();
            var waits = new WaitHandle[] { _stop, ready };
            while (WaitHandle.WaitAny(waits, 1000) != 0)
            {
                for (;;)
                {
                    Marshal.ThrowExceptionForHR(capture.GetNextPacketSize(out uint next));
                    if (next == 0) break;
                    Marshal.ThrowExceptionForHR(capture.GetBuffer(out IntPtr data, out uint frames, out uint flags, out _, out _));
                    try { Take(data, (int)frames, (flags & CoreAudio.BufferSilent) != 0 || data == IntPtr.Zero); }
                    finally { capture.ReleaseBuffer(frames); }
                }
            }
        }
        finally
        {
            client.Stop();
            Marshal.ReleaseComObject(capture);
            Marshal.ReleaseComObject(client);
        }
    }

    private void Take(IntPtr data, int frames, bool silent)
    {
        for (int done = 0; done < frames;)
        {
            int n = Math.Min(frames - done, BlockFrames - _filled);
            int at = _filled * CoreAudio.FrameBytes, len = n * CoreAudio.FrameBytes;
            if (silent) Array.Clear(_block, at, len);
            else Marshal.Copy(data + done * CoreAudio.FrameBytes, _block, at, len);
            done += n;
            _filled += n;
            if (_filled < BlockFrames) continue;
            _filled = 0;
            _quiet = _block.AsSpan().ContainsAnyExcept((byte)0) ? 0 : _quiet + BlockFrames;
            if (_quiet < QuietFrames) _onBlock(_block);
        }
    }

    public void Dispose() => _stop.Set();
}
