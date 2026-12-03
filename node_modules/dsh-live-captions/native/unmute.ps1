# Unmute the default output endpoint, in one click.
#
# WASAPI loopback captures the stream *after* the mute, so a muted speaker is
# indistinguishable from a quiet room: the captions simply stop arriving. The
# overlay offers this so nobody has to hunt through the Windows volume mixer in
# the middle of a meeting.
$ErrorActionPreference = 'Stop'

$cs = @'
using System;
using System.Runtime.InteropServices;

namespace DshAudioMute
{
    internal enum EDataFlow { Render = 0 }
    internal enum ERole { Multimedia = 1 }

    [Flags]
    internal enum CLSCTX : uint { ALL = 0x17 }

    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    internal class MMDeviceEnumerator { }

    // Only the two methods reached below are declared: a COM vtable is read in
    // order, so a prefix of it is enough for the calls this file makes.
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDeviceEnumerator
    {
        int EnumAudioEndpoints(EDataFlow dataFlow, uint stateMask, out IntPtr devices);
        int GetDefaultAudioEndpoint(EDataFlow dataFlow, ERole role, out IMMDevice device);
    }

    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IMMDevice
    {
        int Activate(ref Guid iid, CLSCTX clsCtx, IntPtr activationParams,
                     [MarshalAs(UnmanagedType.IUnknown)] out object iface);
    }

    [ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface IAudioEndpointVolume
    {
        int RegisterControlChangeNotify(IntPtr notify);
        int UnregisterControlChangeNotify(IntPtr notify);
        int GetChannelCount(out uint count);
        int SetMasterVolumeLevel(float level, IntPtr context);
        int SetMasterVolumeLevelScalar(float level, IntPtr context);
        int GetMasterVolumeLevel(out float level);
        int GetMasterVolumeLevelScalar(out float level);
        int SetChannelVolumeLevel(uint channel, float level, IntPtr context);
        int SetChannelVolumeLevelScalar(uint channel, float level, IntPtr context);
        int GetChannelVolumeLevel(uint channel, out float level);
        int GetChannelVolumeLevelScalar(uint channel, out float level);
        int SetMute(int mute, IntPtr context);
        int GetMute(out int mute);
    }

    public static class Mute
    {
        public static string Unmute()
        {
            try
            {
                var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
                IMMDevice device;
                int hr = enumerator.GetDefaultAudioEndpoint(EDataFlow.Render, ERole.Multimedia, out device);
                if (hr != 0) return "{\"ok\":false,\"error\":\"no default render endpoint\"}";
                object raw;
                Guid iid = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
                hr = device.Activate(ref iid, CLSCTX.ALL, IntPtr.Zero, out raw);
                if (hr != 0) return "{\"ok\":false,\"error\":\"Activate(IAudioEndpointVolume) failed\"}";
                var volume = (IAudioEndpointVolume)raw;
                hr = volume.SetMute(0, IntPtr.Zero);
                if (hr != 0) return "{\"ok\":false,\"error\":\"SetMute failed\"}";
                int muted;
                volume.GetMute(out muted);
                float level;
                volume.GetMasterVolumeLevelScalar(out level);
                string scalar = level.ToString("0.00", System.Globalization.CultureInfo.InvariantCulture);
                return "{\"ok\":true,\"muted\":" + (muted != 0 ? "true" : "false") + ",\"volume\":" + scalar + "}";
            }
            catch (Exception ex)
            {
                return "{\"ok\":false,\"error\":\"" + ex.Message.Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"}";
            }
        }
    }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp | Out-Null
[DshAudioMute.Mute]::Unmute()
