namespace LogServer.Api.Models;

public sealed class LogEntry
{
    public long Id { get; set; }
    public long TimestampMs { get; set; }
    public string Level { get; set; } = "Info";
    public string Source { get; set; } = "";
    public string Message { get; set; } = "";
    public string? StackTrace { get; set; }
    public string? Tags { get; set; }
}

public sealed class LogIngestDto
{
    public long? TimestampMs { get; set; }
    public string Level { get; set; } = "Info";
    public string? Source { get; set; }
    public string Message { get; set; } = "";
    public string? StackTrace { get; set; }
    public string? Tags { get; set; }
}

public sealed class LogBatchIngestDto
{
    public List<LogIngestDto> Entries { get; set; } = [];
}

public sealed class LogQueryResponse
{
    public List<LogEntry> Items { get; set; } = [];
    public long? NextBeforeId { get; set; }
    public bool HasMore { get; set; }
    /// <summary>仅当 includeTotal=true 时填充（全表 COUNT 较慢）。</summary>
    public long? TotalApprox { get; set; }
}

public sealed class SourcesResponse
{
    public List<string> Sources { get; set; } = [];
}

public sealed class StatsResponse
{
    public long TotalCount { get; set; }
    public long OldestTimestampMs { get; set; }
    public long NewestTimestampMs { get; set; }
}
