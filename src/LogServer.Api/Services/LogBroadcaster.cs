using System.Threading.Channels;
using LogServer.Api.Models;

namespace LogServer.Api.Services;

/// <summary>
/// Fan-out newly persisted log entries to SSE subscribers.
/// </summary>
public sealed class LogBroadcaster
{
    private readonly object _gate = new();
    private readonly Dictionary<Guid, Channel<LogEntry>> _subscribers = new();

    public ChannelReader<LogEntry> Subscribe(out Guid subscriptionId)
    {
        var channel = Channel.CreateBounded<LogEntry>(new BoundedChannelOptions(20_000)
        {
            SingleReader = true,
            SingleWriter = false,
            FullMode = BoundedChannelFullMode.DropOldest
        });

        subscriptionId = Guid.NewGuid();
        lock (_gate)
            _subscribers[subscriptionId] = channel;

        return channel.Reader;
    }

    public void Unsubscribe(Guid subscriptionId)
    {
        lock (_gate)
        {
            if (_subscribers.Remove(subscriptionId, out var channel))
                channel.Writer.TryComplete();
        }
    }

    public void Publish(IReadOnlyList<LogEntry> entries)
    {
        if (entries.Count == 0) return;

        Channel<LogEntry>[] targets;
        lock (_gate)
            targets = _subscribers.Values.ToArray();

        foreach (var channel in targets)
        {
            foreach (var entry in entries)
                channel.Writer.TryWrite(entry);
        }
    }
}
