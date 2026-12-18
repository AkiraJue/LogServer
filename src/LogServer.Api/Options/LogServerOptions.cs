namespace LogServer.Api.Options;

public sealed class LogServerOptions
{
    public const string SectionName = "LogServer";

    public string DatabasePath { get; set; } = "data/logs.db";
    public int RetentionDays { get; set; } = 7;
    public int CleanupIntervalHours { get; set; } = 6;
    public int QueueCapacity { get; set; } = 100_000;
    public int BatchSize { get; set; } = 500;
    public int BatchFlushMs { get; set; } = 100;
}
