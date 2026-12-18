using LogServer.Api.Data;
using LogServer.Api.Options;
using Microsoft.Extensions.Options;

namespace LogServer.Api.Services;

public sealed class LogRetentionService : BackgroundService
{
    private readonly LogDatabase _db;
    private readonly LogServerOptions _options;
    private readonly ILogger<LogRetentionService> _logger;

    public LogRetentionService(
        LogDatabase db,
        IOptions<LogServerOptions> options,
        ILogger<LogRetentionService> logger)
    {
        _db = db;
        _options = options.Value;
        _logger = logger;
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        if (_options.RetentionDays <= 0)
        {
            _logger.LogInformation("Log retention disabled (RetentionDays <= 0)");
            return;
        }

        var interval = TimeSpan.FromHours(Math.Max(1, _options.CleanupIntervalHours));

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                await CleanupAsync(stoppingToken);
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Log retention cleanup failed");
            }

            await Task.Delay(interval, stoppingToken);
        }
    }

    public async Task<int> CleanupAsync(CancellationToken ct = default)
    {
        var cutoff = DateTimeOffset.UtcNow
            .AddDays(-_options.RetentionDays)
            .ToUnixTimeMilliseconds();

        var deleted = await _db.DeleteOlderThanAsync(cutoff, ct);
        if (deleted > 0)
            _logger.LogInformation("Deleted {Count} logs older than {Days} days", deleted, _options.RetentionDays);

        return deleted;
    }
}
