using System.Runtime.InteropServices;

namespace Sightline;

/// <summary>
/// Stands in for "some other program" in the sound tests: a test card window in
/// a process of its own that plays steady tones nobody can hear: at about -94 dB,
/// or -60 dB above 20 kHz, where they still stand out if this PC is playing music.
/// </summary>
internal static class TestTone
{
    private static double Level(double hz) => hz > 20000 ? 1e-3 : 2e-5;

    public static int Run(string title, double[] tones)
    {
        if (tones.Length > 0) new Thread(() => Play(tones)) { IsBackground = true }.Start();
        // A test that dies must not leave this running.
        var life = new System.Windows.Forms.Timer { Interval = 300_000 };
        life.Tick += (_, _) => Application.Exit();
        life.Start();
        using var card = new TestPattern(title, tones.Length == 0);
        Application.Run(card);
        return 0;
    }

    private static unsafe void Play(double[] tones)
    {
        var (client, render, size) = CoreAudio.OpenOutput();
        long at = 0;
        Marshal.ThrowExceptionForHR(client.Start());
        for (;;)
        {
            Marshal.ThrowExceptionForHR(client.GetCurrentPadding(out uint queued));
            int n = size - (int)queued;
            if (n > 0)
            {
                Marshal.ThrowExceptionForHR(render.GetBuffer((uint)n, out IntPtr data));
                var o = new Span<float>((void*)data, n * CoreAudio.Channels);
                for (int i = 0; i < n; i++, at++)
                {
                    double v = 0;
                    foreach (double hz in tones) v += Level(hz) * Math.Sin(2 * Math.PI * (hz * at / CoreAudio.SampleRate % 1));
                    o[i * 2] = o[i * 2 + 1] = (float)v;
                }
                Marshal.ThrowExceptionForHR(render.ReleaseBuffer((uint)n, 0));
            }
            Thread.Sleep(20);
        }
    }
}
