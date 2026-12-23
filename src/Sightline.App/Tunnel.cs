using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Security.Cryptography;

namespace Sightline;

/// <summary>
/// Runs sightline-tunnel.exe, the process that holds the built-in Tailscale node.
/// The exe travels inside Sightline.exe and is unpacked once per build, always to the same path.
/// </summary>
internal sealed class Tunnel : IDisposable
{
    private readonly Options _options;
    private readonly Action<string> _log;
    private readonly object _gate = new();
    private Process? _process;
    private bool _stopping;
    private int _failures;
    private DateTime _startedAt;

    public int Port { get; }
    public string Token { get; }
    public string? Error { get; private set; }

    public Tunnel(Options options, Action<string> log)
    {
        _options = options;
        _log = log;
        Token = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant();
        var probe = new TcpListener(IPAddress.Loopback, 0);
        probe.Start();
        Port = ((IPEndPoint)probe.LocalEndpoint).Port;
        probe.Stop();
    }

    public void Start()
    {
        try
        {
            string exe = _options.TunnelPath ?? Unpack();
            var psi = new ProcessStartInfo(exe)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            psi.ArgumentList.Add("--dir"); psi.ArgumentList.Add(Path.Combine(_options.Profile, "tunnel"));
            psi.ArgumentList.Add("--hostname"); psi.ArgumentList.Add(_options.MachineName);
            psi.ArgumentList.Add("--api"); psi.ArgumentList.Add("127.0.0.1:" + Port);
            psi.ArgumentList.Add("--token"); psi.ArgumentList.Add(Token);
            psi.ArgumentList.Add("--watch-stdin");
            if (_options.ControlUrl != null)
            {
                psi.ArgumentList.Add("--control-url"); psi.ArgumentList.Add(_options.ControlUrl);
            }
            var p = new Process { StartInfo = psi, EnableRaisingEvents = true };
            p.OutputDataReceived += (_, e) => { if (e.Data != null) _log("tunnel: " + e.Data); };
            p.ErrorDataReceived += (_, e) => { if (e.Data != null) _log("tunnel error: " + e.Data); };
            p.Exited += (_, _) => OnExited(p);
            lock (_gate)
            {
                if (_stopping) return;
                p.Start();
                _process = p;
                _startedAt = DateTime.UtcNow;
            }
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            Error = null;
        }
        catch (Exception ex)
        {
            Error = ex.Message;
            _log("tunnel start failed: " + ex);
        }
    }

    private void OnExited(Process p)
    {
        int code = -1;
        try { code = p.ExitCode; } catch { }
        lock (_gate)
        {
            if (_stopping || !ReferenceEquals(p, _process)) return;
            _process = null;
            _failures = DateTime.UtcNow - _startedAt > TimeSpan.FromMinutes(1) ? 1 : _failures + 1;
        }
        _log($"tunnel exited with code {code}");
        if (_failures > 5)
        {
            Error = "The network process keeps stopping. See tunnel.log in the Sightline data folder.";
            return;
        }
        // The UI reconnects on its own: the port and token stay the same.
        Task.Delay(TimeSpan.FromSeconds(Math.Min(8, 1 << (_failures - 1)))).ContinueWith(_ => Start());
    }

    /// <summary>
    /// Writes the embedded tunnel to disk the first time a build runs.
    ///
    /// It always lands at the same path. Windows Firewall remembers its answer
    /// per program path, so a path that changed with every update would bring
    /// the "allow this app" question back after every update.
    /// </summary>
    private string Unpack()
    {
        var asm = Assembly.GetExecutingAssembly();
        string hash = asm.GetCustomAttributes<AssemblyMetadataAttribute>()
            .FirstOrDefault(a => a.Key == "TunnelSha256")?.Value ?? "dev";
        string runtime = Path.Combine(_options.Profile, "runtime");
        string exe = Path.Combine(runtime, "sightline-tunnel.exe");
        string marker = Path.Combine(runtime, "tunnel.sha256");
        if (File.Exists(exe) && File.Exists(marker) && File.ReadAllText(marker).Trim() == hash) return exe;

        Directory.CreateDirectory(runtime);
        try
        {
            Extract(asm, exe);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // Something still holds the old copy (a tunnel that has not finished closing).
            // Run this build from a folder of its own this once; the next start tries again.
            _log("tunnel: could not replace " + exe + " (" + ex.Message + "), using a side copy");
            string side = Path.Combine(runtime, hash.Length >= 16 ? hash[..16].ToLowerInvariant() : hash);
            Directory.CreateDirectory(side);
            string sideExe = Path.Combine(side, "sightline-tunnel.exe");
            if (!File.Exists(sideExe)) Extract(asm, sideExe);
            return sideExe;
        }
        File.WriteAllText(marker, hash);

        // Folders left by side copies and by builds that unpacked per version.
        foreach (string old in Directory.GetDirectories(runtime))
        {
            try { Directory.Delete(old, true); } catch { }
        }
        return exe;
    }

    private static void Extract(Assembly asm, string exe)
    {
        using var src = asm.GetManifestResourceStream("tunnel/sightline-tunnel.exe")
            ?? throw new InvalidOperationException("This build has no tunnel inside it.");
        string tmp = exe + ".tmp";
        using (var dst = File.Create(tmp)) src.CopyTo(dst);
        File.Move(tmp, exe, true);
    }

    public void Dispose()
    {
        Process? p;
        lock (_gate)
        {
            _stopping = true;
            p = _process;
            _process = null;
        }
        if (p == null) return;
        try
        {
            p.StandardInput.Close(); // the tunnel leaves the tailnet cleanly when stdin closes
            if (!p.WaitForExit(2500)) p.Kill(true);
        }
        catch { }
        p.Dispose();
    }
}
