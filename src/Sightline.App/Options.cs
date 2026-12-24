namespace Sightline;

/// <summary>Command line switches. Everything here is optional; a plain start needs none.</summary>
public sealed class Options
{
    /// <summary>Folder for settings, the browser profile and the Tailscale identity.</summary>
    public string Profile { get; private set; } = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Sightline");
    public bool ProfileOverridden { get; private set; }
    /// <summary>Machine name the tailnet node is named after.</summary>
    public string MachineName { get; private set; } = Environment.MachineName;
    /// <summary>Alternative coordination server, for development and tests.</summary>
    public string? ControlUrl { get; private set; }
    /// <summary>Serve the UI from this folder instead of the copy inside the exe.</summary>
    public string? WwwDir { get; private set; }
    /// <summary>Use this tunnel exe instead of the copy inside the exe.</summary>
    public string? TunnelPath { get; private set; }
    /// <summary>Keep every window off screen, out of the taskbar and never focused.</summary>
    public bool Offscreen { get; private set; }
    /// <summary>Open the browser engine's remote debugging port (tests drive the UI through it).</summary>
    public int DebugPort { get; private set; }
    /// <summary>Pick this screen or window title automatically instead of showing the share picker.</summary>
    public string? CaptureSource { get; private set; }
    /// <summary>Show a moving test card window (off screen) that tests can share.</summary>
    public string? TestPattern { get; private set; }
    /// <summary>With --test-pattern: run only the card, in a process that plays these tones inaudibly (Hz, comma separated; "" for a silent, ordinary window kept off screen).</summary>
    public double[]? TestTone { get; private set; }
    /// <summary>Extra switches for the browser engine (development).</summary>
    public string? BrowserArgs { get; private set; }
    public bool SelfTest { get; private set; }
    public string? ReportPath { get; private set; }
    public bool ShowVersion { get; private set; }

    public static Options Parse(string[] args)
    {
        var o = new Options();
        for (int i = 0; i < args.Length; i++)
        {
            string a = args[i];
            string Next() => i + 1 < args.Length ? args[++i] : throw new ArgumentException($"{a} needs a value");
            switch (a)
            {
                case "--profile": o.Profile = Path.GetFullPath(Next()); o.ProfileOverridden = true; break;
                case "--name": o.MachineName = Next(); break;
                case "--control-url": o.ControlUrl = Next(); break;
                case "--www": o.WwwDir = Path.GetFullPath(Next()); break;
                case "--tunnel": o.TunnelPath = Path.GetFullPath(Next()); break;
                case "--offscreen": o.Offscreen = true; break;
                case "--debug-port": o.DebugPort = int.Parse(Next()); break;
                case "--capture-source": o.CaptureSource = Next(); break;
                case "--test-pattern": o.TestPattern = Next(); break;
                case "--test-tone":
                    o.TestTone = Next().Split(',', StringSplitOptions.RemoveEmptyEntries).Select(x => double.Parse(x, System.Globalization.CultureInfo.InvariantCulture)).ToArray();
                    break;
                case "--browser-args": o.BrowserArgs = Next(); break;
                case "--selftest": o.SelfTest = true; o.Offscreen = true; break;
                case "--report": o.ReportPath = Path.GetFullPath(Next()); break;
                case "--version": o.ShowVersion = true; break;
                default: throw new ArgumentException($"Unknown option {a}");
            }
        }
        return o;
    }
}
