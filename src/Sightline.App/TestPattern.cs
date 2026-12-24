using System.Drawing.Drawing2D;

namespace Sightline;

/// <summary>
/// A moving test card in its own window. End-to-end tests share it instead of a
/// real screen, so nothing personal ever goes through a test and the received
/// picture can be checked against known colours. Windows only repaints and
/// composes windows that are on a screen, so the card sits on screen but is
/// invisible (almost fully transparent), never takes focus and lets every click
/// through.
/// </summary>
internal sealed class TestPattern : Form
{
    private readonly System.Windows.Forms.Timer _timer = new() { Interval = 15 };
    private readonly DateTime _start = DateTime.UtcNow;
    private readonly bool _plain;
    private int _frame;

    /// <param name="plain">An ordinary opaque window, kept off screen: for checking what happens to a window's styles.</param>
    public TestPattern(string title, bool plain = false)
    {
        _plain = plain;
        Text = title;
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.Manual;
        Location = plain ? new Point(-22000, -22000) : Screen.PrimaryScreen!.Bounds.Location;
        ClientSize = new Size(1280, 720);
        if (!plain) Opacity = 2.4 / 255;
        DoubleBuffered = true;
        _timer.Tick += (_, _) => { _frame++; Invalidate(); };
        _timer.Start();
    }

    protected override bool ShowWithoutActivation => true;

    protected override CreateParams CreateParams
    {
        get
        {
            var cp = base.CreateParams;
            // Created as a tool window so no taskbar button appears; see OnShown.
            cp.ExStyle |= Native.WS_EX_NOACTIVATE | Native.WS_EX_TOOLWINDOW;
            if (!_plain) cp.ExStyle |= Native.WS_EX_TRANSPARENT;
            return cp;
        }
    }

    protected override void OnShown(EventArgs e)
    {
        base.OnShown(e);
        // The share picker lists only ordinary, unowned windows. Dropping the tool
        // window style after the window is shown makes this one ordinary without
        // the taskbar noticing, so tests can share it and nothing shows on screen.
        long ex = Native.GetWindowLongPtr(Handle, Native.GWL_EXSTYLE).ToInt64();
        Native.SetWindowLongPtr(Handle, Native.GWL_EXSTYLE, new IntPtr(ex & ~Native.WS_EX_TOOLWINDOW));
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        int w = ClientSize.Width, h = ClientSize.Height;
        double t = (DateTime.UtcNow - _start).TotalSeconds;
        bool alt = Text.EndsWith('B');
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;

        // A made-up desktop, so screenshots of a test look like a real share.
        using (var bg = new LinearGradientBrush(new Rectangle(0, 0, w, h),
            alt ? Color.FromArgb(14, 38, 44) : Color.FromArgb(22, 26, 52),
            alt ? Color.FromArgb(18, 24, 48) : Color.FromArgb(46, 26, 66), 55f))
            g.FillRectangle(bg, 0, 0, w, h);

        // An "editor" window with lines of pretend code.
        var editor = new Rectangle(150, 96, 640, 440);
        Panel(g, editor, alt ? "notes.md" : "main.rs");
        var palette = alt
            ? new[] { Color.FromArgb(94, 234, 212), Color.FromArgb(148, 163, 184), Color.FromArgb(250, 204, 21), Color.FromArgb(125, 211, 252) }
            : new[] { Color.FromArgb(167, 139, 250), Color.FromArgb(148, 163, 184), Color.FromArgb(52, 211, 153), Color.FromArgb(251, 146, 60) };
        int active = (int)(t * 1.5) % 14;
        for (int i = 0; i < 14; i++)
        {
            int y = editor.Y + 58 + i * 26;
            if (i == active)
                using (var hl = new SolidBrush(Color.FromArgb(28, 255, 255, 255))) g.FillRectangle(hl, editor.X + 1, y - 6, editor.Width - 2, 24);
            using var num = new SolidBrush(Color.FromArgb(71, 85, 105));
            Pill(g, num, editor.X + 20, y, 14, 10);
            int x = editor.X + 54 + (i % 4 == 0 ? 0 : i % 3 == 0 ? 48 : 24);
            for (int k = 0; k < 2 + (i * 7 % 3); k++)
            {
                int len = 40 + (i * 37 + k * 53) % 130;
                using var b = new SolidBrush(palette[(i + k) % palette.Length]);
                Pill(g, b, x, y, len, 10);
                x += len + 12;
            }
        }

        // A chart whose bars breathe.
        var chart = new Rectangle(820, 96, 320, 210);
        Panel(g, chart, "Frame time");
        for (int i = 0; i < 12; i++)
        {
            double v = 0.35 + 0.3 * Math.Sin(t * 2.2 + i * 0.7) + 0.25 * Math.Sin(t * 0.9 + i * 1.9);
            int bh = (int)(Math.Clamp(v, 0.08, 1) * 120);
            using var b = new SolidBrush(palette[i % 2 == 0 ? 0 : 2]);
            g.FillRectangle(b, chart.X + 24 + i * 23, chart.Bottom - 22 - bh, 15, bh);
        }

        // A ball that bounces around its own panel.
        var court = new Rectangle(820, 326, 320, 210);
        Panel(g, court, "Preview");
        double px = Math.Abs(((t * 150) % (2 * (court.Width - 60))) - (court.Width - 60));
        double py = Math.Abs(((t * 110) % (2 * (court.Height - 96))) - (court.Height - 96));
        using (var ball = new SolidBrush(palette[3])) g.FillEllipse(ball, court.X + 12 + (int)px, court.Y + 48 + (int)py, 36, 36);

        // Known colours in the corners and a white marker on a track: what the tests measure.
        Swatch(g, Color.FromArgb(220, 40, 40), 24, 24);
        Swatch(g, Color.FromArgb(40, 200, 80), w - 120, 24);
        Swatch(g, Color.FromArgb(40, 80, 220), 24, h - 120);
        Swatch(g, Color.FromArgb(230, 210, 40), w - 120, h - 120);
        using (var track = new SolidBrush(Color.FromArgb(40, 255, 255, 255))) Pill(g, track, 150, 612, 990, 16);
        int mx = 150 + (int)(t * 260 % 890);
        g.SmoothingMode = SmoothingMode.None;
        g.FillRectangle(Brushes.White, mx, 612, 100, 16);
        g.SmoothingMode = SmoothingMode.AntiAlias;

        if (Text.Contains("Noise")) DrawNoise(g);

        using var font = new Font("Segoe UI", 11f);
        using var grey = new SolidBrush(Color.FromArgb(150, 160, 180));
        g.DrawString($"Sightline test card   frame {_frame}", font, grey, 150, 648);
    }

    private readonly Bitmap _noise = new(640, 400, System.Drawing.Imaging.PixelFormat.Format32bppRgb);
    private readonly byte[] _noiseBytes = new byte[640 * 400 * 4];
    private readonly Random _random = new(7);

    /// <summary>Fresh random pixels every frame: about the hardest thing there is to compress,
    /// which is what a test of a slow connection needs.</summary>
    private void DrawNoise(Graphics g)
    {
        _random.NextBytes(_noiseBytes);
        var data = _noise.LockBits(new Rectangle(0, 0, 640, 400), System.Drawing.Imaging.ImageLockMode.WriteOnly, _noise.PixelFormat);
        System.Runtime.InteropServices.Marshal.Copy(_noiseBytes, 0, data.Scan0, _noiseBytes.Length);
        _noise.UnlockBits(data);
        g.DrawImageUnscaled(_noise, 150, 136);
    }

    private static void Panel(Graphics g, Rectangle r, string title)
    {
        using var path = Rounded(r, 12);
        using (var fill = new SolidBrush(Color.FromArgb(235, 17, 21, 34))) g.FillPath(fill, path);
        using (var edge = new Pen(Color.FromArgb(40, 255, 255, 255))) g.DrawPath(edge, path);
        int cx = r.X + 18;
        foreach (var c in new[] { Color.FromArgb(248, 113, 113), Color.FromArgb(250, 204, 21), Color.FromArgb(74, 222, 128) })
        {
            using var b = new SolidBrush(c);
            g.FillEllipse(b, cx, r.Y + 15, 11, 11);
            cx += 18;
        }
        using var font = new Font("Segoe UI", 9.5f);
        using var text = new SolidBrush(Color.FromArgb(148, 163, 184));
        g.DrawString(title, font, text, r.X + 80, r.Y + 11);
    }

    private static void Pill(Graphics g, Brush b, int x, int y, int w, int h)
    {
        using var path = Rounded(new Rectangle(x, y, w, h), h / 2);
        g.FillPath(b, path);
    }

    private static void Swatch(Graphics g, Color c, int x, int y)
    {
        using var b = new SolidBrush(c);
        using var path = Rounded(new Rectangle(x, y, 96, 96), 14);
        g.FillPath(b, path);
    }

    private static GraphicsPath Rounded(Rectangle r, int radius)
    {
        int d = Math.Max(2, radius * 2);
        var p = new GraphicsPath();
        p.AddArc(r.X, r.Y, d, d, 180, 90);
        p.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        p.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        p.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        p.CloseFigure();
        return p;
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) { _timer.Dispose(); _noise.Dispose(); }
        base.Dispose(disposing);
    }
}
