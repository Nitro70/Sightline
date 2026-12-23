namespace Sightline;

/// <summary>What the monitors can do, so a share can ask for their real size and refresh rate.</summary>
internal static class Displays
{
    public sealed record Display(int Index, string Name, int Width, int Height, int Hz, bool Primary, int X, int Y);

    public static List<Display> All()
    {
        var list = new List<Display>();
        int i = 0;
        foreach (var screen in Screen.AllScreens)
        {
            int w = screen.Bounds.Width, h = screen.Bounds.Height, hz = 60;
            var dm = new Native.DEVMODE();
            dm.dmSize = (short)System.Runtime.InteropServices.Marshal.SizeOf<Native.DEVMODE>();
            if (Native.EnumDisplaySettings(screen.DeviceName, -1, ref dm))
            {
                if (dm.dmPelsWidth > 0) w = dm.dmPelsWidth;
                if (dm.dmPelsHeight > 0) h = dm.dmPelsHeight;
                if (dm.dmDisplayFrequency > 1) hz = dm.dmDisplayFrequency;
            }
            list.Add(new Display(i++, "Display " + i, w, h, hz, screen.Primary, screen.Bounds.X, screen.Bounds.Y));
        }
        return list;
    }
}
