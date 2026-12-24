using System.Runtime.InteropServices;

namespace Sightline;

// The few Core Audio interfaces needed to record what other programs play
// (Windows' "process loopback") and, for tests, to play a tone. Every COM
// method slot is declared, in order.

internal static class CoreAudio
{
    public const int SampleRate = 48000, Channels = 2, FrameBytes = Channels * sizeof(float);

    private const string ProcessLoopbackDevice = @"VAD\Process_Loopback";
    private const uint StreamLoopback = 0x00020000, StreamEventCallback = 0x00040000,
        StreamSrcDefaultQuality = 0x08000000, StreamAutoConvertPcm = 0x80000000;
    public const uint BufferSilent = 0x2;

    private static readonly Guid IidAudioClient = new("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2");
    private static readonly Guid IidCaptureClient = new("C8ADBD64-E71E-48A0-A4DE-185C395CD317");
    private static readonly Guid IidRenderClient = new("F294ACFC-3146-4483-A7BF-ADDCA7C260E2");
    private static readonly Guid ClsidDeviceEnumerator = new("BCDE0395-E52F-467C-8E3D-C4579291692E");

    /// <summary>
    /// Opens a recording of what one process and its child processes play, or of
    /// everything except them. Nothing is injected into the other program.
    /// </summary>
    public static (IAudioClient Client, IAudioCaptureClient Capture) OpenProcessLoopback(int processId, bool exclude, WaitHandle ready)
    {
        // AUDIOCLIENT_ACTIVATION_PARAMS: type 1 (process loopback), process id, mode 0 include / 1 exclude the tree.
        IntPtr args = Marshal.AllocHGlobal(12);
        IntPtr variant = Marshal.AllocHGlobal(24);
        IActivateAudioInterfaceAsyncOperation? op = null;
        var handler = new ActivationHandler();
        IAudioClient? client = null;
        try
        {
            Marshal.WriteInt32(args, 0, 1);
            Marshal.WriteInt32(args, 4, processId);
            Marshal.WriteInt32(args, 8, exclude ? 1 : 0);
            // A PROPVARIANT holding a blob. 64-bit layout: type at 0, size at 8, pointer at 16.
            for (int i = 0; i < 24; i += 8) Marshal.WriteInt64(variant, i, 0);
            Marshal.WriteInt16(variant, 0, 65);
            Marshal.WriteInt32(variant, 8, 12);
            Marshal.WriteIntPtr(variant, 16, args);

            Guid iid = IidAudioClient;
            ActivateAudioInterfaceAsync(ProcessLoopbackDevice, ref iid, variant, handler, out op);
            if (!handler.Completed.WaitOne(5000)) throw new TimeoutException("Windows did not answer the sound capture request.");
            Marshal.ThrowExceptionForHR(op.GetActivateResult(out int result, out object activated));
            Marshal.ThrowExceptionForHR(result);
            client = (IAudioClient)activated;

            Initialize(client, StreamLoopback | StreamEventCallback | StreamAutoConvertPcm | StreamSrcDefaultQuality, 0);
            Marshal.ThrowExceptionForHR(client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle()));
            iid = IidCaptureClient;
            Marshal.ThrowExceptionForHR(client.GetService(ref iid, out object capture));
            return (client, (IAudioCaptureClient)capture);
        }
        catch
        {
            if (client != null) Marshal.ReleaseComObject(client);
            throw;
        }
        finally
        {
            if (op != null) Marshal.ReleaseComObject(op);
            Marshal.FreeHGlobal(variant);
            Marshal.FreeHGlobal(args);
        }
    }

    /// <summary>Opens the default output for playing 48 kHz float stereo (tests only).</summary>
    public static (IAudioClient Client, IAudioRenderClient Render, int BufferFrames) OpenOutput()
    {
        var enumerator = (IMMDeviceEnumerator)Activator.CreateInstance(Type.GetTypeFromCLSID(ClsidDeviceEnumerator, true)!)!;
        Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out IMMDevice device));
        Guid iid = IidAudioClient;
        Marshal.ThrowExceptionForHR(device.Activate(ref iid, 0x17, IntPtr.Zero, out object activated));
        var client = (IAudioClient)activated;
        Initialize(client, StreamAutoConvertPcm | StreamSrcDefaultQuality, 1_000_000);
        Marshal.ThrowExceptionForHR(client.GetBufferSize(out uint frames));
        iid = IidRenderClient;
        Marshal.ThrowExceptionForHR(client.GetService(ref iid, out object render));
        return (client, (IAudioRenderClient)render, (int)frames);
    }

    private static void Initialize(IAudioClient client, uint flags, long bufferHns)
    {
        // WAVEFORMATEX for 32-bit float.
        IntPtr fmt = Marshal.AllocHGlobal(18);
        try
        {
            Marshal.WriteInt16(fmt, 0, 3);
            Marshal.WriteInt16(fmt, 2, Channels);
            Marshal.WriteInt32(fmt, 4, SampleRate);
            Marshal.WriteInt32(fmt, 8, SampleRate * FrameBytes);
            Marshal.WriteInt16(fmt, 12, FrameBytes);
            Marshal.WriteInt16(fmt, 14, 32);
            Marshal.WriteInt16(fmt, 16, 0);
            Guid session = Guid.Empty;
            Marshal.ThrowExceptionForHR(client.Initialize(0, flags, bufferHns, 0, fmt, ref session));
        }
        finally
        {
            Marshal.FreeHGlobal(fmt);
        }
    }

    [DllImport("Mmdevapi.dll", ExactSpelling = true, PreserveSig = false)]
    private static extern void ActivateAudioInterfaceAsync(
        [MarshalAs(UnmanagedType.LPWStr)] string path, [In] ref Guid riid, IntPtr activationParams,
        IActivateAudioInterfaceCompletionHandler handler, out IActivateAudioInterfaceAsyncOperation operation);

    private sealed class ActivationHandler : IActivateAudioInterfaceCompletionHandler
    {
        public readonly ManualResetEvent Completed = new(false);

        public int ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation)
        {
            Completed.Set();
            return 0;
        }
    }
}

[ComImport, Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IActivateAudioInterfaceCompletionHandler
{
    [PreserveSig] int ActivateCompleted(IActivateAudioInterfaceAsyncOperation operation);
}

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IActivateAudioInterfaceAsyncOperation
{
    [PreserveSig] int GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
}

[ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioClient
{
    [PreserveSig] int Initialize(int shareMode, uint flags, long bufferHns, long periodHns, IntPtr format, ref Guid session);
    [PreserveSig] int GetBufferSize(out uint frames);
    [PreserveSig] int GetStreamLatency(out long latency);
    [PreserveSig] int GetCurrentPadding(out uint frames);
    [PreserveSig] int IsFormatSupported(int shareMode, IntPtr format, out IntPtr closest);
    [PreserveSig] int GetMixFormat(out IntPtr format);
    [PreserveSig] int GetDevicePeriod(out long normal, out long minimum);
    [PreserveSig] int Start();
    [PreserveSig] int Stop();
    [PreserveSig] int Reset();
    [PreserveSig] int SetEventHandle(IntPtr handle);
    [PreserveSig] int GetService([In] ref Guid riid, [MarshalAs(UnmanagedType.IUnknown)] out object service);
}

[ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioCaptureClient
{
    [PreserveSig] int GetBuffer(out IntPtr data, out uint frames, out uint flags, out long devicePosition, out long qpcPosition);
    [PreserveSig] int ReleaseBuffer(uint frames);
    [PreserveSig] int GetNextPacketSize(out uint frames);
}

[ComImport, Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IAudioRenderClient
{
    [PreserveSig] int GetBuffer(uint frames, out IntPtr data);
    [PreserveSig] int ReleaseBuffer(uint frames, uint flags);
}

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDeviceEnumerator
{
    [PreserveSig] int EnumAudioEndpoints(int flow, int stateMask, out IntPtr devices);
    [PreserveSig] int GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
internal interface IMMDevice
{
    [PreserveSig] int Activate([In] ref Guid iid, int context, IntPtr activationParams, [MarshalAs(UnmanagedType.IUnknown)] out object activated);
}
