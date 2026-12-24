using System.Reflection;
using System.Security.Cryptography;
using System.Text;

namespace Sightline;

internal static class Program
{
    public static string Version { get; } =
        (Assembly.GetExecutingAssembly().GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion ?? "0.0.0")
        .Split('+')[0];

    [STAThread]
    private static int Main(string[] args)
    {
        Options options;
        try
        {
            options = Options.Parse(args);
        }
        catch (Exception ex) when (ex is ArgumentException or FormatException)
        {
            MessageBox.Show(ex.Message, "Sightline", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 2;
        }
        if (options.ShowVersion)
        {
            Console.WriteLine(Version);
            return 0;
        }

        ApplicationConfiguration.Initialize();
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        if (options.TestTone != null) return TestTone.Run(options.TestPattern ?? "Sightline Tone Card", options.TestTone);

        // One window per profile: a second start brings the first to the front.
        string id = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(options.Profile.ToLowerInvariant())))[..16];
        using var mutex = new Mutex(true, "Sightline." + id, out bool first);
        uint activateMessage = Native.RegisterWindowMessage("Sightline.Activate." + id);
        if (!first)
        {
            Native.PostMessage(Native.HWND_BROADCAST, activateMessage, IntPtr.Zero, IntPtr.Zero);
            return 0;
        }

        Directory.CreateDirectory(options.Profile);
        try
        {
            using var host = new AppHost(options, activateMessage);
            Application.ThreadException += (_, e) => host.Log("UI thread: " + e.Exception);
            Application.Run(host.Main);
            return host.ExitCode;
        }
        catch (Exception ex)
        {
            try { File.AppendAllText(Path.Combine(options.Profile, "app.log"), $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} fatal: {ex}{Environment.NewLine}"); }
            catch { }
            if (!options.Offscreen)
                MessageBox.Show("Sightline hit a problem and has to close.\n\n" + ex.Message, "Sightline", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }
}
