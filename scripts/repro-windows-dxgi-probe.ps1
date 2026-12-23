#Requires -Version 5.1
$ErrorActionPreference = 'Stop'

if (-not ('KeylineDxgiProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class KeylineDxgiProbe
{
    private const int NotFound = unchecked((int)0x887a0002);
    private const uint SoftwareFlag = 0x2;

    [StructLayout(LayoutKind.Sequential)]
    private struct Luid
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct AdapterDesc1
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string Description;
        public uint VendorId;
        public uint DeviceId;
        public uint SubSysId;
        public uint Revision;
        public UIntPtr DedicatedVideoMemory;
        public UIntPtr DedicatedSystemMemory;
        public UIntPtr SharedSystemMemory;
        public Luid AdapterLuid;
        public uint Flags;
    }

    public sealed class Adapter
    {
        public string description;
        public string vendor;
        public string device;
        public string flags;
    }

    public sealed class Result
    {
        public Adapter[] adapters;
        public string selectedPolicy;
    }

    [DllImport("dxgi.dll", ExactSpelling = true)]
    private static extern int CreateDXGIFactory1(ref Guid iid, out IntPtr factory);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int EnumAdapters1(IntPtr factory, uint index, out IntPtr adapter);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetDesc1(IntPtr adapter, out AdapterDesc1 description);

    private static T FromSlot<T>(IntPtr instance, int slot) where T : class
    {
        IntPtr table = Marshal.ReadIntPtr(instance);
        IntPtr method = Marshal.ReadIntPtr(table, slot * IntPtr.Size);
        return (T)(object)Marshal.GetDelegateForFunctionPointer(method, typeof(T));
    }

    public static Result Read()
    {
        var adapters = new List<Adapter>();
        bool allSoftware = true;
        bool complete = false;
        Guid iid = new Guid("770aae78-f26f-4dba-a829-253c83d1b387");
        IntPtr factory;
        if (CreateDXGIFactory1(ref iid, out factory) >= 0 && factory != IntPtr.Zero)
        {
            try
            {
                // IDXGIFactory1::EnumAdapters1 follows the 12 inherited methods.
                var enumerate = FromSlot<EnumAdapters1>(factory, 12);
                for (uint index = 0; ; index++)
                {
                    IntPtr adapter;
                    int status = enumerate(factory, index, out adapter);
                    if (status == NotFound)
                    {
                        complete = true;
                        break;
                    }
                    if (status < 0 || adapter == IntPtr.Zero)
                        break;
                    try
                    {
                        // IDXGIAdapter1::GetDesc1 follows the 10 inherited methods.
                        var getDescription = FromSlot<GetDesc1>(adapter, 10);
                        AdapterDesc1 data;
                        if (getDescription(adapter, out data) < 0)
                            break;
                        string name = (data.Description ?? "").TrimEnd('\0');
                        adapters.Add(new Adapter {
                            description = name,
                            vendor = "0x" + data.VendorId.ToString("x4"),
                            device = "0x" + data.DeviceId.ToString("x4"),
                            flags = "0x" + data.Flags.ToString("x8"),
                        });
                        allSoftware &= (data.Flags & SoftwareFlag) != 0 ||
                            (data.VendorId == 0x1414 && (data.DeviceId == 0x008c ||
                            String.Equals(name, "Microsoft Hyper-V Video", StringComparison.Ordinal)));
                    }
                    finally
                    {
                        Marshal.Release(adapter);
                    }
                }
            }
            finally
            {
                Marshal.Release(factory);
            }
        }
        return new Result {
            adapters = adapters.ToArray(),
            selectedPolicy = complete && adapters.Count > 0 && allSoftware ? "software" : "default",
        };
    }
}
'@
}

[KeylineDxgiProbe]::Read() | ConvertTo-Json -Depth 4 -Compress
