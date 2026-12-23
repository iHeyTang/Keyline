using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.Diagnostics.Tracing.Etlx;

if (args.Length != 3)
    throw new ArgumentException("Expected the transient ETL path, installer completion UTC, and filtered JSON output path.");

var opened = DateTimeOffset.Parse(args[1], CultureInfo.InvariantCulture).UtcDateTime;
using var trace = TraceLog.OpenOrConvert(args[0], new TraceLogOptions { ConversionLog = TextWriter.Null });
var targets = trace.Processes.Where(IsKeylineGpu).ToArray();
var targetPids = targets.Select(p => p.ProcessID).ToHashSet();
var targetIndices = targets.Select(p => p.ProcessIndex).ToHashSet();
var threads = new Dictionary<(int Pid, int Tid, int WindowMs), Samples>();
var graphics = new GraphicsModuleFrames();

using var source = trace.Events.GetSource();
source.Kernel.PerfInfoSample += sample =>
{
    if (!targetPids.Contains(sample.ProcessID) || !targetIndices.Contains(sample.Process().ProcessIndex))
        return;
    var offsetMs = (sample.TimeStamp.ToUniversalTime() - opened).TotalMilliseconds;
    if (offsetMs < 0 || offsetMs >= 36_000)
        return;

    var key = (sample.ProcessID, sample.ThreadID, 2_000 * (int)(offsetMs / 2_000));
    if (!threads.TryGetValue(key, out var bucket))
    {
        var name = sample.Thread()?.ThreadInfo;
        bucket = new Samples { ThreadName = name is not null && Regex.IsMatch(name, "^[A-Za-z][A-Za-z0-9_. -]{0,79}$") ? name : null };
        threads.Add(key, bucket);
    }
    bucket.Total++;
    var leaf = sample.IntructionPointerCodeAddress()?.ModuleName;
    Add(bucket.LeafModules, string.IsNullOrEmpty(leaf) ? "[unknown]" : leaf);

    var stack = sample.CallStack();
    if (stack is null)
        return;
    bucket.StacksAvailable++;
    var modules = new List<string>();
    var code = new List<string>();
    for (int depth = 0; stack is not null && depth < 128; depth++)
    {
        var address = stack.CodeAddress;
        var module = address.ModuleName;
        if (string.IsNullOrEmpty(module))
            module = "[unknown]";
        if (modules.Count < 24 && (modules.Count == 0 || modules[^1] != module))
            modules.Add(module);
        if (code.Count < 20 && graphics.Describe(address) is { } frame && (code.Count == 0 || code[^1] != frame))
            code.Add(frame);
        stack = stack.Caller;
    }
    Add(bucket.StackModules, string.Join(" <- ", modules));
    if (code.Count != 0)
        Add(bucket.GraphicsFrames, string.Join(" <- ", code));
};
source.Process();

var report = new
{
    windowMs = 2_000,
    cpuSampleIntervalMs = trace.SampleProfileInterval.TotalMilliseconds,
    traceEventsLost = trace.EventsLost,
    matchingGpuPids = targetPids.Order(),
    graphicsBuilds = graphics.Builds,
    threads = threads.GroupBy(x => (x.Key.Pid, x.Key.Tid))
        .OrderByDescending(g => g.Sum(x => x.Value.Total)).Take(8).Select(g => new
        {
            pid = g.Key.Pid,
            tid = g.Key.Tid,
            name = g.Select(x => x.Value.ThreadName).FirstOrDefault(name => name is not null),
            totalSamples = g.Sum(x => x.Value.Total),
            windows = g.OrderBy(x => x.Key.WindowMs).Select(x => new
            {
                afterOpenMs = x.Key.WindowMs,
                samples = x.Value.Total,
                stacksAvailable = x.Value.StacksAvailable,
                leafModules = Top(x.Value.LeafModules, 8),
                moduleStacks = Top(x.Value.StackModules, 5),
                graphicsFrames = Top(x.Value.GraphicsFrames, 4),
            }),
        }),
};
File.WriteAllText(args[2], JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
Console.WriteLine($"Filtered {targetPids.Count} Keyline GPU processes, {threads.Values.Sum(t => t.Total)} CPU samples and {threads.Values.Sum(t => t.StacksAvailable)} stacks.");
return threads.Count > 0 && threads.Values.Any(x => x.StacksAvailable > 0) ? 0 : 2;

static bool IsKeylineGpu(TraceProcess process)
{
    if (!process.Name.Equals("msedgewebview2", StringComparison.OrdinalIgnoreCase) ||
        process.CommandLine?.Contains("--type=gpu-process", StringComparison.OrdinalIgnoreCase) != true)
        return false;
    for (var candidate = process; candidate is not null; candidate = candidate.Parent)
    {
        if (candidate.Name.Equals("keyline", StringComparison.OrdinalIgnoreCase) ||
            candidate.CommandLine?.Contains("dev.keyline.launcher", StringComparison.OrdinalIgnoreCase) == true ||
            candidate.CommandLine?.Contains("--webview-exe-name=keyline.exe", StringComparison.OrdinalIgnoreCase) == true)
            return true;
    }
    return false;
}

static void Add(Dictionary<string, int> counts, string label) => counts[label] = counts.GetValueOrDefault(label) + 1;
static object Top(Dictionary<string, int> counts, int limit) => counts.OrderByDescending(x => x.Value)
    .ThenBy(x => x.Key, StringComparer.Ordinal).Take(limit).Select(x => new { modules = x.Key, samples = x.Value });

sealed class Samples
{
    public string? ThreadName { get; init; }
    public int Total;
    public int StacksAvailable;
    public Dictionary<string, int> LeafModules { get; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, int> StackModules { get; } = new(StringComparer.OrdinalIgnoreCase);
    public Dictionary<string, int> GraphicsFrames { get; } = new(StringComparer.OrdinalIgnoreCase);
}
