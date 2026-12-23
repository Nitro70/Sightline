using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.WinForms;

namespace Sightline;

internal enum WindowKind { Main, Popout }

/// <summary>
/// A window with no system title bar whose whole surface is the web UI. The UI
/// draws its own title bar; this class keeps resizing, snapping, the shadow and
/// rounded corners working as they do for any other window.
/// </summary>
internal sealed class ShellWindow : Form
{
    public static readonly Color Back = Color.FromArgb(0x0B, 0x0D, 0x12);

    private readonly AppHost _host;
    private bool _fullscreen;
    private FormWindowState _restoreState;
    private Rectangle _restoreBounds;

    public WebView2 Web { get; }
    public WindowKind Kind { get; }
    public bool Fullscreen => _fullscreen;
    public bool IsActive { get; private set; }

    public ShellWindow(AppHost host, WindowKind kind)
    {
        _host = host;
        Kind = kind;
        Text = "Sightline";
        BackColor = Back;
        AutoScaleMode = AutoScaleMode.Dpi;
        StartPosition = host.Options.Offscreen ? FormStartPosition.Manual : FormStartPosition.CenterScreen;
        ShowInTaskbar = !host.Options.Offscreen;
        try { Icon = Icon.ExtractAssociatedIcon(Environment.ProcessPath!); } catch { }

        Web = new WebView2 { DefaultBackgroundColor = Back };
        Controls.Add(Web);
    }

    protected override bool ShowWithoutActivation => _host?.Options.Offscreen == true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            // The base constructor reads this before _host is set.
            if (_host?.Options.Offscreen == true) cp.ExStyle |= Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
            return cp;
        }
    }

    /// <summary>Height of the strip above the web view that takes the top resize edge.</summary>
    private int TopGrip => _fullscreen || WindowState == FormWindowState.Maximized
        ? 0
        : (int)Math.Round(5 * DeviceDpi / 96.0);

    private void LayoutWeb()
    {
        int grip = TopGrip;
        Web.SetBounds(0, grip, ClientSize.Width, Math.Max(0, ClientSize.Height - grip));
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int on = 1, border = 0x00271F1C, round = 2;
        Native.DwmSetWindowAttribute(Handle, Native.DWMWA_USE_IMMERSIVE_DARK_MODE, ref on, sizeof(int));
        Native.DwmSetWindowAttribute(Handle, Native.DWMWA_BORDER_COLOR, ref border, sizeof(int));
        Native.DwmSetWindowAttribute(Handle, Native.DWMWA_WINDOW_CORNER_PREFERENCE, ref round, sizeof(int));
        LayoutWeb();
    }

    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        LayoutWeb();
        _host.WindowChanged(this);
    }

    protected override void OnActivated(EventArgs e)
    {
        base.OnActivated(e);
        IsActive = true;
        _host.WindowChanged(this);
    }

    protected override void OnDeactivate(EventArgs e)
    {
        base.OnDeactivate(e);
        IsActive = false;
        _host.WindowChanged(this);
    }

    public void SetFullscreen(bool on)
    {
        if (on == _fullscreen) return;
        if (on)
        {
            _restoreState = WindowState;
            _restoreBounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            _fullscreen = true;
            WindowState = FormWindowState.Normal;
            FormBorderStyle = FormBorderStyle.None;
            Bounds = Screen.FromHandle(Handle).Bounds;
        }
        else
        {
            _fullscreen = false;
            FormBorderStyle = FormBorderStyle.Sizable;
            Bounds = _restoreBounds;
            WindowState = _restoreState;
        }
        LayoutWeb();
        _host.WindowChanged(this);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == _host.ActivateMessage && Kind == WindowKind.Main)
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            Activate();
            Native.SetForegroundWindow(Handle);
            return;
        }
        switch (m.Msg)
        {
            case Native.WM_NCCALCSIZE when m.WParam != IntPtr.Zero && FormBorderStyle != FormBorderStyle.None:
            {
                // Keep the invisible left, right and bottom resize borders, but give
                // the caption's space to the client area.
                int top = Marshal.PtrToStructure<Native.NCCALCSIZE_PARAMS>(m.LParam).R0.Top;
                base.WndProc(ref m);
                var p = Marshal.PtrToStructure<Native.NCCALCSIZE_PARAMS>(m.LParam);
                p.R0.Top = top;
                if (Native.IsZoomed(Handle))
                {
                    uint dpi = Native.GetDpiForWindow(Handle);
                    p.R0.Top += Native.GetSystemMetricsForDpi(Native.SM_CYSIZEFRAME, dpi)
                        + Native.GetSystemMetricsForDpi(Native.SM_CXPADDEDBORDER, dpi);
                }
                Marshal.StructureToPtr(p, m.LParam, false);
                m.Result = IntPtr.Zero;
                return;
            }
            case Native.WM_NCHITTEST:
            {
                base.WndProc(ref m);
                int grip = TopGrip;
                if ((int)m.Result == Native.HTCLIENT && grip > 0)
                {
                    long l = m.LParam.ToInt64();
                    var pt = PointToClient(new Point((short)(l & 0xFFFF), (short)((l >> 16) & 0xFFFF)));
                    if (pt.Y < grip)
                    {
                        int corner = grip * 3;
                        m.Result = pt.X < corner ? Native.HTTOPLEFT
                            : pt.X > ClientSize.Width - corner ? Native.HTTOPRIGHT
                            : Native.HTTOP;
                    }
                }
                return;
            }
            case Native.WM_DISPLAYCHANGE:
                base.WndProc(ref m);
                if (Kind == WindowKind.Main) _host.DisplaysChanged();
                return;
        }
        base.WndProc(ref m);
    }
}
