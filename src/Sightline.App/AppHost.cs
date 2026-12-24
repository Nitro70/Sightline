using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.Web.WebView2.Core;

namespace Sightline;

/// <summary>Owns the tunnel, the browser engine and every window, and answers the UI's requests.</summary>
internal sealed class AppHost : IDisposable
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly Tunnel _tunnel;
    private readonly WebAssets _assets;
    private readonly List<ShellWindow> _popouts = new();
    private readonly Dictionary<int, SoundCapture> _sounds = new();
    private readonly WindowHider _hider;
    private int _nextSound;
    private int _soundBacklog;
    private readonly object _logGate = new();
    private readonly string _logPath;
    private Task<CoreWebView2Environment>? _environment;
    private TestPattern? _testPattern;
    private System.Windows.Forms.Timer? _selfTestTimeout;

    public Options Options { get; }
    public uint ActivateMessage { get; }
    public ShellWindow Main { get; }
    public int ExitCode { get; private set; }

    public AppHost(Options options, uint activateMessage)
    {
        Options = options;
        ActivateMessage = activateMessage;
        _logPath = Path.Combine(options.Profile, "app.log");
        try
        {
            if (File.Exists(_logPath) && new FileInfo(_logPath).Length > 2 << 20) File.Delete(_logPath);
        }
        catch { }
        Log($"Sightline {Program.Version} starting");

        _hider = new WindowHider(options.Profile);
        _hider.CameBack += hwnd => Post(Main!, new { evt = "window.shown", hwnd });
        _assets = new WebAssets(options.WwwDir);
        _tunnel = new Tunnel(options, Log);
        Task.Run(_tunnel.Start);

        Main = new ShellWindow(this, WindowKind.Main) { MinimumSize = new Size(240, 150) };
        RestoreMainBounds();
        Main.Load += async (_, _) => await StartMainAsync();
        Main.FormClosing += (_, _) => SaveMainBounds();
    }

    public void Log(string line)
    {
        try
        {
            lock (_logGate) File.AppendAllText(_logPath, $"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {line}{Environment.NewLine}");
        }
        catch { }
    }

    // ------------------------------------------------------------ browser engine

    private Task<CoreWebView2Environment> EnvironmentAsync()
    {
        return _environment ??= Create();

        Task<CoreWebView2Environment> Create()
        {
            var args = new List<string>
            {
                // A share has to keep running at full speed while this window is
                // minimised or hidden behind a game.
                "--disable-background-timer-throttling",
                "--disable-renderer-backgrounding",
                "--disable-backgrounding-occluded-windows",
                "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling",
                "--autoplay-policy=no-user-gesture-required",
                // Lets the GPU's HEVC encoder be offered as a video format.
                "--enable-features=PlatformHEVCEncoderSupport",
            };
            if (Options.DebugPort > 0)
            {
                args.Add("--remote-debugging-port=" + Options.DebugPort);
                args.Add("--remote-allow-origins=*");
            }
            if (Options.CaptureSource != null)
                args.Add($"--auto-select-desktop-capture-source=\"{Options.CaptureSource.Replace("\"", "")}\"");
            if (Options.BrowserArgs != null) args.Add(Options.BrowserArgs);
            var opts = new CoreWebView2EnvironmentOptions(string.Join(" ", args));
            return CoreWebView2Environment.CreateAsync(null, Path.Combine(Options.Profile, "WebView2"), opts);
        }
    }

    private string InitScript(WindowKind kind)
    {
        var info = new
        {
            version = Program.Version,
            kind = kind == WindowKind.Main ? "main" : "popout",
            machine = Options.MachineName,
            api = new { port = _tunnel.Port, token = _tunnel.Token },
            displays = Displays.All(),
            flags = new
            {
                selftest = Options.SelfTest,
                offscreen = Options.Offscreen,
                dev = Options.ControlUrl != null,
                autoCapture = Options.CaptureSource != null,
            },
        };
        return "window.__host = " + JsonSerializer.Serialize(info, Json) + ";";
    }

    private async Task InitWebAsync(ShellWindow win)
    {
        var env = await EnvironmentAsync();
        await win.Web.EnsureCoreWebView2Async(env);
        var core = win.Web.CoreWebView2;
        var s = core.Settings;
        s.AreDefaultContextMenusEnabled = false;
        s.IsStatusBarEnabled = false;
        s.AreBrowserAcceleratorKeysEnabled = Options.DebugPort > 0 || Options.WwwDir != null;
        s.IsZoomControlEnabled = false;
        s.IsPinchZoomEnabled = false;
        s.IsSwipeNavigationEnabled = false;
        s.IsGeneralAutofillEnabled = false;
        s.IsPasswordAutosaveEnabled = false;
        s.IsNonClientRegionSupportEnabled = true;
        s.AreDevToolsEnabled = true;

        core.AddWebResourceRequestedFilter(WebAssets.Origin + "/*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) => Serve(env, e);
        core.WebMessageReceived += (_, e) => OnMessage(win, e);
        core.PermissionRequested += (_, e) =>
        {
            bool ours = e.Uri.StartsWith(WebAssets.Origin, StringComparison.OrdinalIgnoreCase);
            e.State = ours && e.PermissionKind is CoreWebView2PermissionKind.Microphone
                or CoreWebView2PermissionKind.ClipboardRead or CoreWebView2PermissionKind.Notifications
                ? CoreWebView2PermissionState.Allow
                : CoreWebView2PermissionState.Deny;
        };
        core.NavigationStarting += (_, e) =>
        {
            if (e.Uri.StartsWith(WebAssets.Origin, StringComparison.OrdinalIgnoreCase) || e.Uri == "about:blank")
            {
                if (win.Kind == WindowKind.Main) { StopSounds(); _hider.ShowAll(); } // a reloaded page has forgotten its shares
                return;
            }
            e.Cancel = true;
            OpenExternal(e.Uri);
        };
        core.NewWindowRequested += OnNewWindow;
        core.ContainsFullScreenElementChanged += (_, _) => win.SetFullscreen(core.ContainsFullScreenElement);
        core.WindowCloseRequested += (_, _) => win.Close();
        core.ProcessFailed += (_, e) =>
        {
            Log($"browser process failed: {e.ProcessFailedKind} {e.Reason}");
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited && win.Kind == WindowKind.Main)
                win.BeginInvoke(() => { try { core.Reload(); } catch { } });
        };
        await core.AddScriptToExecuteOnDocumentCreatedAsync(InitScript(win.Kind));
    }

    private void Serve(CoreWebView2Environment env, CoreWebView2WebResourceRequestedEventArgs e)
    {
        string path = new Uri(e.Request.Uri).AbsolutePath;
        var stream = _assets.Open(path);
        if (stream == null)
        {
            e.Response = env.CreateWebResourceResponse(null, 404, "Not Found", "");
            return;
        }
        string file = path.TrimStart('/').Length == 0 ? "index.html" : path;
        e.Response = env.CreateWebResourceResponse(stream, 200, "OK",
            $"Content-Type: {WebAssets.ContentType(file)}\r\nCache-Control: no-store");
    }

    private async Task StartMainAsync()
    {
        try
        {
            if (Options.TestPattern != null)
            {
                _testPattern = new TestPattern(Options.TestPattern);
                _testPattern.Show();
            }
            await InitWebAsync(Main);
            Main.Web.CoreWebView2.Navigate(WebAssets.Origin + "/index.html");
            if (Options.SelfTest)
            {
                _selfTestTimeout = new System.Windows.Forms.Timer { Interval = 90_000 };
                _selfTestTimeout.Tick += (_, _) => FinishSelfTest("{\"ok\":false,\"error\":\"The UI did not report within 90 seconds.\"}", false);
                _selfTestTimeout.Start();
            }
        }
        catch (Exception ex)
        {
            Log("startup failed: " + ex);
            if (Options.SelfTest)
            {
                FinishSelfTest(JsonSerializer.Serialize(new { ok = false, error = ex.Message }), false);
                return;
            }
            MessageBox.Show(Main,
                "Sightline could not start its browser engine (Microsoft Edge WebView2).\n\n" + ex.Message +
                "\n\nWindows 11 ships it. On Windows 10, install the WebView2 Runtime from Microsoft and start Sightline again.",
                "Sightline", MessageBoxButtons.OK, MessageBoxIcon.Error);
            Main.Close();
        }
    }

    private async void OnNewWindow(object? sender, CoreWebView2NewWindowRequestedEventArgs e)
    {
        if (!e.Uri.StartsWith(WebAssets.Origin + "/popout.html", StringComparison.OrdinalIgnoreCase))
        {
            e.Handled = true;
            OpenExternal(e.Uri);
            return;
        }
        var deferral = e.GetDeferral();
        try
        {
            var win = new ShellWindow(this, WindowKind.Popout) { MinimumSize = new Size(170, 100) };
            var f = e.WindowFeatures;
            int w = f.HasSize ? (int)f.Width : 800, h = f.HasSize ? (int)f.Height : 450;
            win.StartPosition = FormStartPosition.Manual;
            var area = Screen.FromControl(Main).WorkingArea;
            win.Size = new Size(Math.Min(w, area.Width), Math.Min(h, area.Height));
            win.Location = Options.Offscreen
                ? new Point(-24000, -24000)
                : new Point(area.Right - win.Width - 32 - 28 * _popouts.Count, area.Bottom - win.Height - 32 - 28 * _popouts.Count);
            _popouts.Add(win);
            win.FormClosed += (_, _) => { _popouts.Remove(win); win.Dispose(); };
            win.Show();
            await InitWebAsync(win);
            e.NewWindow = win.Web.CoreWebView2;
            e.Handled = true;
        }
        catch (Exception ex)
        {
            Log("popout failed: " + ex);
            e.Handled = true;
        }
        finally
        {
            deferral.Complete();
        }
    }

    // ------------------------------------------------------------ bridge

    private void OnMessage(ShellWindow win, CoreWebView2WebMessageReceivedEventArgs e)
    {
        JsonNode? msg;
        try { msg = JsonNode.Parse(e.WebMessageAsJson); }
        catch { return; }
        if (msg is not JsonObject o) return;
        string cmd = (string?)o["cmd"] ?? "";
        JsonNode? id = o["id"];
        try
        {
            object? result = Run(win, cmd, o);
            if (id != null) Post(win, new { reply = id.GetValue<long>(), ok = true, data = result });
        }
        catch (Exception ex)
        {
            Log($"bridge {cmd}: {ex.Message}");
            if (id != null) Post(win, new { reply = id.GetValue<long>(), ok = false, error = ex.Message });
        }
    }

    private object? Run(ShellWindow win, string cmd, JsonObject o)
    {
        switch (cmd)
        {
            case "win.minimize": win.WindowState = FormWindowState.Minimized; return null;
            case "win.maximize":
                if (win.Fullscreen) win.SetFullscreen(false);
                else win.WindowState = win.WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                return null;
            case "win.close": win.BeginInvoke(win.Close); return null;
            case "win.fullscreen": win.SetFullscreen((bool?)o["on"] ?? !win.Fullscreen); return null;
            case "win.topmost": win.TopMost = (bool?)o["on"] ?? !win.TopMost; WindowChanged(win); return null;
            case "win.size":
            {
                if (win.Fullscreen || win.WindowState != FormWindowState.Normal) return null;
                double scale = win.DeviceDpi / 96.0;
                int w = (int)(((double?)o["width"] ?? 0) * scale), h = (int)(((double?)o["height"] ?? 0) * scale);
                if (w > 0 && h > 0) win.Size = new Size(Math.Max(w, win.MinimumSize.Width), Math.Max(h, win.MinimumSize.Height));
                return null;
            }
            case "win.state": return WindowState(win);
            case "win.flash": if (!win.IsActive && !Options.Offscreen) Native.Flash(win.Handle); return null;
            case "displays": return Displays.All();
            case "window.info":
            {
                var hwnd = new IntPtr((long?)o["hwnd"] ?? 0);
                return new { title = Native.WindowTitle(hwnd), canHide = WindowHider.CanHide(hwnd) };
            }
            case "window.hide": _hider.Hide(new IntPtr((long?)o["hwnd"] ?? 0)); return null;
            case "window.show": _hider.Show(new IntPtr((long?)o["hwnd"] ?? 0), (bool?)o["activate"] ?? false); return null;
            case "sound.start": return StartSound(win, o);
            case "sound.stop": StopSound((int?)o["sound"] ?? 0); return null;
            case "openUrl": OpenExternal((string?)o["url"] ?? ""); return null;
            case "saveFile": return SaveFile(o);
            case "reveal": Reveal((string?)o["path"] ?? ""); return null;
            case "log": Log("ui: " + (string?)o["text"]); return null;
            case "selftest.result":
                FinishSelfTest(o["result"]?.ToJsonString() ?? "{}", (bool?)o["result"]?["ok"] ?? false);
                return null;
            default: throw new InvalidOperationException("Unknown request " + cmd);
        }
    }

    private static void Post(ShellWindow win, object message)
    {
        try { win.Web.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(message, Json)); }
        catch { }
    }

    private static object WindowState(ShellWindow win) => new
    {
        evt = "win",
        maximized = win.WindowState == FormWindowState.Maximized,
        minimized = win.WindowState == FormWindowState.Minimized,
        fullscreen = win.Fullscreen,
        topmost = win.TopMost,
        active = win.IsActive,
    };

    public void WindowChanged(ShellWindow win)
    {
        if (win.IsHandleCreated && win.Web.CoreWebView2 != null) Post(win, WindowState(win));
    }

    public void DisplaysChanged()
    {
        if (Main.Web.CoreWebView2 != null) Post(Main, new { evt = "displays", displays = Displays.All() });
    }

    private void OpenExternal(string url)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || (uri.Scheme != "https" && uri.Scheme != "http")) return;
        if (Options.Offscreen) { Log("would open " + uri.Host); return; }
        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception ex) { Log("open url: " + ex.Message); }
    }

    // ------------------------------------------------------------ shared sound

    /// <summary>
    /// Starts recording the sound that belongs to a share: the whole PC for a
    /// screen, one program for a window. The sound follows as "pcm" events.
    /// </summary>
    private object StartSound(ShellWindow win, JsonObject o)
    {
        var target = (bool?)o["system"] == true ? SoundTarget.WholePc((int)win.Web.CoreWebView2.BrowserProcessId) : SoundTarget.ForWindow(new IntPtr((long?)o["hwnd"] ?? 0));
        if (target.ProcessId == 0) return new { sound = 0, name = target.Name, reason = target.Reason };
        int id = ++_nextSound;
        _sounds[id] = new SoundCapture(target,
            block =>
            {
                // If the window is stuck, drop sound instead of piling it up.
                if (Volatile.Read(ref _soundBacklog) > 25) return;
                string data = Convert.ToBase64String(block);
                Interlocked.Increment(ref _soundBacklog);
                Later(() =>
                {
                    Interlocked.Decrement(ref _soundBacklog);
                    if (_sounds.ContainsKey(id)) Post(win, new { evt = "pcm", sound = id, data });
                }, () => Interlocked.Decrement(ref _soundBacklog));
            },
            error => Later(() =>
            {
                if (!_sounds.ContainsKey(id)) return;
                if (error != null) { Log("sound capture: " + error); StopSound(id); }
                Post(win, new { evt = "sound", sound = id, error });
            }));
        return new { sound = id, name = target.Name, reason = (string?)null };

        void Later(Action run, Action? failed = null)
        {
            try { win.BeginInvoke(run); }
            catch (InvalidOperationException) { failed?.Invoke(); } // the window is closing
        }
    }

    private void StopSound(int id)
    {
        if (_sounds.Remove(id, out var s)) s.Dispose();
    }

    private void StopSounds()
    {
        foreach (int id in _sounds.Keys.ToArray()) StopSound(id);
    }

    // ------------------------------------------------------------ files

    private string SaveRoot(string kind)
    {
        if (Options.ProfileOverridden) return Path.Combine(Options.Profile, kind == "recording" ? "Recordings" : "Screenshots");
        var special = kind == "recording" ? Environment.SpecialFolder.MyVideos : Environment.SpecialFolder.MyPictures;
        return Path.Combine(Environment.GetFolderPath(special), "Sightline");
    }

    private object SaveFile(JsonObject o)
    {
        string kind = (string?)o["kind"] ?? "screenshot";
        string name = Path.GetFileName((string?)o["name"] ?? "");
        if (name.Length == 0 || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) throw new ArgumentException("Bad file name");
        string ext = Path.GetExtension(name).ToLowerInvariant();
        if (ext is not (".png" or ".jpg" or ".webm" or ".mp4")) throw new ArgumentException("Bad file type");
        string dir = SaveRoot(kind);
        Directory.CreateDirectory(dir);
        string path = Path.Combine(dir, name);
        byte[] bytes = Convert.FromBase64String((string?)o["data"] ?? "");
        bool append = (bool?)o["append"] ?? false;
        using (var f = new FileStream(path, append ? FileMode.Append : FileMode.Create, FileAccess.Write)) f.Write(bytes);
        return new { path };
    }

    private void Reveal(string path)
    {
        if (Options.Offscreen || !File.Exists(path)) return;
        string full = Path.GetFullPath(path);
        bool ours = new[] { SaveRoot("screenshot"), SaveRoot("recording") }
            .Any(root => full.StartsWith(Path.GetFullPath(root) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase));
        if (!ours) return;
        try { Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{full}\"") { UseShellExecute = true }); }
        catch { }
    }

    // ------------------------------------------------------------ window placement

    private sealed record Placement(int X, int Y, int Width, int Height, bool Maximized);

    private string PlacementPath => Path.Combine(Options.Profile, "window.json");

    private void RestoreMainBounds()
    {
        Main.Size = new Size(Scale(1180), Scale(740));
        if (Options.Offscreen)
        {
            Main.Location = new Point(-26000, -26000);
            Main.Size = new Size(1280, 800);
            return;
        }
        try
        {
            var p = JsonSerializer.Deserialize<Placement>(File.ReadAllText(PlacementPath), Json);
            if (p == null || p.Width < 200 || p.Height < 120) return;
            var rect = new Rectangle(p.X, p.Y, p.Width, p.Height);
            if (!Screen.AllScreens.Any(s => s.WorkingArea.IntersectsWith(rect))) return;
            Main.StartPosition = FormStartPosition.Manual;
            Main.Bounds = rect;
            if (p.Maximized) Main.WindowState = FormWindowState.Maximized;
        }
        catch { }

        int Scale(int v) => (int)(v * Main.DeviceDpi / 96.0);
    }

    private void SaveMainBounds()
    {
        if (Options.Offscreen || Options.SelfTest) return;
        try
        {
            if (Main.Fullscreen) Main.SetFullscreen(false);
            var b = Main.WindowState == FormWindowState.Normal ? Main.Bounds : Main.RestoreBounds;
            File.WriteAllText(PlacementPath, JsonSerializer.Serialize(
                new Placement(b.X, b.Y, b.Width, b.Height, Main.WindowState == FormWindowState.Maximized), Json));
        }
        catch { }
    }

    // ------------------------------------------------------------ self-test

    private void FinishSelfTest(string json, bool ok)
    {
        if (!Options.SelfTest) return;
        _selfTestTimeout?.Stop();
        try
        {
            if (Options.ReportPath != null) File.WriteAllText(Options.ReportPath, json);
            else Console.WriteLine(json);
        }
        catch (Exception ex) { Log("self-test report: " + ex.Message); }
        ExitCode = ok ? 0 : 1;
        Main.BeginInvoke(Main.Close);
    }

    public void Dispose()
    {
        _hider.Dispose();
        StopSounds();
        _tunnel.Dispose();
        _testPattern?.Dispose();
    }
}
