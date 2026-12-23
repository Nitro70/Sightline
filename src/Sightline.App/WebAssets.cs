using System.Reflection;

namespace Sightline;

/// <summary>The UI files: from inside the exe, or from a folder while developing.</summary>
internal sealed class WebAssets
{
    public const string Origin = "https://sightline.local";
    private readonly string? _dir;
    private readonly Assembly _asm = Assembly.GetExecutingAssembly();

    public WebAssets(string? dir) => _dir = dir;

    public Stream? Open(string path)
    {
        path = path.TrimStart('/');
        if (path.Length == 0) path = "index.html";
        if (path.Contains("..")) return null;
        if (_dir != null)
        {
            string file = Path.Combine(_dir, path.Replace('/', Path.DirectorySeparatorChar));
            return File.Exists(file) ? new MemoryStream(File.ReadAllBytes(file)) : null;
        }
        return _asm.GetManifestResourceStream("www/" + path.Replace('\\', '/'))
            ?? _asm.GetManifestResourceStream("www/" + path.Replace('/', '\\'));
    }

    public static string ContentType(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".html" => "text/html; charset=utf-8",
        ".js" or ".mjs" => "text/javascript; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".ico" => "image/x-icon",
        ".json" => "application/json",
        ".txt" => "text/plain; charset=utf-8",
        ".woff2" => "font/woff2",
        ".wav" => "audio/wav",
        ".mp3" => "audio/mpeg",
        _ => "application/octet-stream",
    };
}
