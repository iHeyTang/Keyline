using System.Reflection.PortableExecutable;
using Microsoft.Diagnostics.Tracing.Etlx;

// Names are emitted only for exact export-entry matches. Other functions remain
// module-relative RVAs so a symbol server can resolve them for the same build.
sealed class GraphicsModuleFrames
{
    readonly Dictionary<ModuleFileIndex, Image?> images = new();
    readonly Dictionary<CodeAddressIndex, string?> frames = new();
    readonly Dictionary<ModuleFileIndex, ModuleIdentity> identities = new();

    public IEnumerable<ModuleIdentity> Builds => identities.Values.OrderBy(x => x.Module);

    public string? Describe(TraceCodeAddress address)
    {
        if (frames.TryGetValue(address.CodeAddressIndex, out var cached))
            return cached;

        var module = address.ModuleFile;
        if (module is null || !IsGraphicsModule(module.Name) ||
            module.ImageBase == 0 || address.Address < module.ImageBase || address.Address >= module.ImageEnd)
            return null;

        if (!images.TryGetValue(module.ModuleFileIndex, out var image))
        {
            image = LoadImage(module);
            images.Add(module.ModuleFileIndex, image);
            identities.Add(module.ModuleFileIndex, new ModuleIdentity(module.Name, Path.GetFileName(module.PdbName),
                module.PdbSignature, module.PdbAge, module.ImageSize, image is not null));
        }

        var rva = checked((uint)(address.Address - module.ImageBase));
        var function = image?.FunctionStart(rva);
        var symbol = image?.Exports.GetValueOrDefault(function ?? rva);
        var value = function is { } entry ? $"{module.Name}+0x{entry:x} (entry)" : $"{module.Name}+0x{rva:x} (pc)";
        if (symbol is not null)
            value += $" {symbol}";
        frames.Add(address.CodeAddressIndex, value);
        return value;
    }

    static bool IsGraphicsModule(string name) => name.Equals("d3dcompiler_47", StringComparison.OrdinalIgnoreCase) ||
        name.Equals("msedge", StringComparison.OrdinalIgnoreCase);

    static Image? LoadImage(TraceModuleFile module)
    {
        try
        {
            using var stream = File.OpenRead(module.FilePath);
            using var pe = new PEReader(stream);
            var header = pe.PEHeaders.PEHeader;
            if (header is null || header.SizeOfImage != module.ImageSize || pe.PEHeaders.CoffHeader.Machine != Machine.Amd64)
                return null;
            if (module.PdbSignature != Guid.Empty && !pe.ReadDebugDirectory().Any(entry =>
                entry.Type == DebugDirectoryEntryType.CodeView &&
                pe.ReadCodeViewDebugDirectoryData(entry) is var codeView &&
                codeView.Guid == module.PdbSignature && codeView.Age == module.PdbAge))
                return null;

            var ranges = ReadRanges(pe, header.ExceptionTableDirectory);
            var exports = ReadExports(pe, header.ExportTableDirectory);
            return new Image(ranges, exports);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or BadImageFormatException or ArgumentException or InvalidOperationException)
        {
            // A transient binary may have moved or its PE metadata may be unavailable.
            // Keep ETL-relative code locations without claiming a name.
            return null;
        }
    }

    static FunctionRange[] ReadRanges(PEReader pe, DirectoryEntry entry)
    {
        const int entryBytes = 12;
        if (entry.RelativeVirtualAddress == 0 || entry.Size < entryBytes || entry.Size % entryBytes != 0)
            return [];
        var reader = pe.GetSectionData(entry.RelativeVirtualAddress).GetReader(0, entry.Size);
        var ranges = new FunctionRange[entry.Size / entryBytes];
        for (var i = 0; i < ranges.Length; i++)
        {
            ranges[i] = new FunctionRange(reader.ReadUInt32(), reader.ReadUInt32());
            reader.ReadUInt32(); // x64 unwind data RVA
        }
        return ranges;
    }

    static Dictionary<uint, string> ReadExports(PEReader pe, DirectoryEntry entry)
    {
        var exports = new Dictionary<uint, string>();
        if (entry.RelativeVirtualAddress == 0 || entry.Size < 40)
            return exports;
        var table = pe.GetSectionData(entry.RelativeVirtualAddress).GetReader(20, 20);
        int functionCount = table.ReadInt32(), nameCount = table.ReadInt32();
        int functionsRva = table.ReadInt32(), namesRva = table.ReadInt32(), ordinalsRva = table.ReadInt32();
        if (nameCount is <= 0 or > 65_536 || functionCount is <= 0 or > 65_536)
            return exports;
        var functions = pe.GetSectionData(functionsRva).GetReader(0, functionCount * 4);
        var names = pe.GetSectionData(namesRva).GetReader(0, nameCount * 4);
        var ordinals = pe.GetSectionData(ordinalsRva).GetReader(0, nameCount * 2);
        for (var i = 0; i < nameCount; i++)
        {
            int nameRva = names.ReadInt32(), ordinal = ordinals.ReadUInt16();
            if (ordinal >= functionCount)
                continue;
            functions.Offset = ordinal * 4;
            var function = functions.ReadUInt32();
            if (function == 0 || (function >= entry.RelativeVirtualAddress && function - entry.RelativeVirtualAddress < entry.Size))
                continue; // Forwarders point at a string in the export directory.
            var nameSection = pe.GetSectionData(nameRva);
            var bytes = nameSection.GetContent(0, Math.Min(nameSection.Length, 256)).AsSpan();
            var end = bytes.IndexOf((byte)0);
            if (end > 0)
                exports.TryAdd(function, System.Text.Encoding.ASCII.GetString(bytes[..end]));
        }
        return exports;
    }

    public sealed record ModuleIdentity(string Module, string Pdb, Guid Signature, int Age, long ImageBytes, bool PeTablesMatched);
    readonly record struct FunctionRange(uint Start, uint End);

    sealed record Image(FunctionRange[] Ranges, Dictionary<uint, string> Exports)
    {
        public uint? FunctionStart(uint rva)
        {
            // x64 .pdata is ordered by function start RVA.
            for (int low = 0, high = Ranges.Length - 1; low <= high;)
            {
                int mid = low + (high - low) / 2;
                var range = Ranges[mid];
                if (rva < range.Start)
                    high = mid - 1;
                else if (rva >= range.End)
                    low = mid + 1;
                else
                    return range.Start;
            }
            return null;
        }
    }
}
