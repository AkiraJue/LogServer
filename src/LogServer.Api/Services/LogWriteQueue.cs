using System.Threading.Channels;
using LogServer.Api.Data;
using LogServer.Api.Models;
using LogServer.Api.Options;
using Microsoft.Extensions.Options;

namespace LogServer.Api.Services;

public sealed class LogWriteQueue : BackgroundService
{
    private readonly Channel<LogIngestDto> _channel;
    private readonly LogDatabase _db;
    private readonly LogBroadcaster _broadcaster;
    private readonly LogServerOptions _options;
    private readonly ILogger<LogWriteQueue> _logger;
    private long _dropped;

    public LogWriteQueue(
        LogDatabase db,
        LogBroadcaster broadcaster,
        IOptions<LogServerOptions> options,
        ILogger<LogWriteQueue> logger)
    {
        _db = db;
        _broadcaster = broadcaster;
        _options = options.Value;
        _logger = logger;
        _channel = Channel.CreateBounded<LogIngestDto>(new BoundedChannelOptions(_options.QueueCapacity)
        {
            FullMode = BoundedChannelFullMode.DropOldest,
            SingleReader = true,
            SingleWriter = false
        });
    }

    public bool TryEnqueue(LogIngestDto entry) => _channel.Writer.TryWrite(entry);

    public bool TryEnqueueBatch(IEnumerable<LogIngestDto> entries)
    {
        var ok = true;
        foreach (var e in entries)
        {
            if (!_channel.Writer.TryWrite(e))
                ok = false;
        }
        return ok;
    }

    public long DroppedCount => Interlocked.Read(ref _dropped);

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var buffer = new List<LogIngestDto>(_options.BatchSize);
        using var timer = new PeriodicTimer(TimeSpan.FromMilliseconds(_options.BatchFlushMs));

        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                buffer.Clear();
                var deadline = DateTime.UtcNow.AddMilliseconds(_options.BatchFlushMs);

                while (buffer.Count < _options.BatchSize && DateTime.UtcNow < deadline)
                {
                    if (_channel.Reader.TryRead(out var item))
                    {
                        buffer.Add(item);
                        continue;
                    }

                    var waitTask = _channel.Reader.WaitToReadAsync(stoppingToken).AsTask();
                    var delay = deadline - DateTime.UtcNow;
                    if (delay <= TimeSpan.Zero) break;

                    var completed = await Task.WhenAny(waitTask, Task.Delay(delay, stoppingToken));
                    if (completed == waitTask && await waitTask)
                    {
                        if (_channel.Reader.TryRead(out item))
                            buffer.Add(item);
                    }
                    else
                        break;
                }

                if (buffer.Count > 0)
                    await FlushAsync(buffer, stoppingToken);

                await timer.WaitForNextTickAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Log write batch failed");
                await Task.Delay(500, stoppingToken);
            }
        }

        while (_channel.Reader.TryRead(out var remaining))
            buffer.Add(remaining);

        if (buffer.Count > 0)
            await FlushAsync(buffer, CancellationToken.None);
    }

    private async Task FlushAsync(List<LogIngestDto> batch, CancellationToken ct)
    {
        try
        {
            var inserted = await _db.InsertBatchAsync(batch, ct);
            _broadcaster.Publish(inserted);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Failed to insert {Count} log entries", batch.Count);
            Interlocked.Add(ref _dropped, batch.Count);
        }
    }
}
