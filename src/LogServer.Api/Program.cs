using System.Text.Json;
using LogServer.Api.Data;
using LogServer.Api.Models;
using LogServer.Api.Options;
using LogServer.Api.Services;
using Microsoft.AspNetCore.Http.Features;
using Microsoft.AspNetCore.Http.Json;

var builder = WebApplication.CreateBuilder(args);

builder.Services.Configure<LogServerOptions>(
    builder.Configuration.GetSection(LogServerOptions.SectionName));
builder.Services.Configure<JsonOptions>(o =>
{
    o.SerializerOptions.PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase;
});

builder.Services.AddSingleton<LogDatabase>();
builder.Services.AddSingleton<LogBroadcaster>();
builder.Services.AddSingleton<LogWriteQueue>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<LogWriteQueue>());
builder.Services.AddSingleton<LogRetentionService>();
builder.Services.AddHostedService(sp => sp.GetRequiredService<LogRetentionService>());
builder.Services.AddCors(o => o.AddDefaultPolicy(p =>
    p.AllowAnyOrigin().AllowAnyMethod().AllowAnyHeader()));

var app = builder.Build();

app.UseCors();
app.UseDefaultFiles();
app.UseStaticFiles();

var db = app.Services.GetRequiredService<LogDatabase>();
await db.InitializeAsync();

app.MapPost("/log", async (HttpRequest request, LogWriteQueue queue) =>
{
    var contentType = request.ContentType ?? "";

    if (contentType.Contains("application/json", StringComparison.OrdinalIgnoreCase))
    {
        if (request.HttpContext.Request.ContentLength == 0)
            return Results.BadRequest(new { error = "Empty body" });

        using var reader = new StreamReader(request.Body);
        var body = await reader.ReadToEndAsync();

        if (body.TrimStart().StartsWith('['))
        {
            var batch = System.Text.Json.JsonSerializer.Deserialize<List<LogIngestDto>>(
                body, AppJson.Options);
            if (batch is null || batch.Count == 0)
                return Results.BadRequest(new { error = "Invalid batch" });

            var ok = queue.TryEnqueueBatch(batch);
            return Results.Accepted(value: new { accepted = batch.Count, queued = ok });
        }

        var single = System.Text.Json.JsonSerializer.Deserialize<LogIngestDto>(body, AppJson.Options);
        if (single is null || string.IsNullOrEmpty(single.Message))
            return Results.BadRequest(new { error = "Invalid log entry; message required" });

        queue.TryEnqueue(single);
        return Results.Accepted();
    }

    return Results.BadRequest(new { error = "Content-Type must be application/json" });
});

app.MapPost("/log/batch", (LogBatchIngestDto batch, LogWriteQueue queue) =>
{
    if (batch.Entries.Count == 0)
        return Results.BadRequest(new { error = "No entries" });

    var ok = queue.TryEnqueueBatch(batch.Entries);
    return Results.Json(new { accepted = batch.Entries.Count, queued = ok }, statusCode: StatusCodes.Status202Accepted);
});

app.MapGet("/api/logs/stream", async (HttpContext http, LogBroadcaster broadcaster, CancellationToken ct) =>
{
    http.Response.Headers.CacheControl = "no-cache";
    http.Response.Headers.Connection = "keep-alive";
    http.Response.ContentType = "text/event-stream";
    http.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

    var subscriptionId = Guid.Empty;
    var reader = broadcaster.Subscribe(out subscriptionId);

    try
    {
        await http.Response.WriteAsync(": connected\n\n", ct);
        await http.Response.Body.FlushAsync(ct);

        await foreach (var entry in reader.ReadAllAsync(ct))
        {
            var json = JsonSerializer.Serialize(entry, AppJson.Options);
            await http.Response.WriteAsync($"data: {json}\n\n", ct);
            await http.Response.Body.FlushAsync(ct);
        }
    }
    catch (OperationCanceledException) when (ct.IsCancellationRequested)
    {
        // client disconnected
    }
    finally
    {
        broadcaster.Unsubscribe(subscriptionId);
    }
});

app.MapGet("/api/logs", async (
    LogDatabase database,
    long? beforeId,
    long? afterId,
    int? limit,
    string? level,
    string? source,
    string? search,
    long? from,
    long? to,
    bool includeTotal = false,
    bool includeStack = false,
    CancellationToken ct = default) =>
{
    var result = await database.QueryAsync(
        beforeId,
        afterId,
        limit ?? 200,
        level,
        source,
        search,
        from,
        to,
        includeTotal,
        includeStack,
        ct);
    return Results.Ok(result);
});

app.MapGet("/api/logs/export", async (string? source, LogDatabase database, HttpContext http, CancellationToken ct) =>
{
    if (string.IsNullOrWhiteSpace(source))
    {
        http.Response.StatusCode = StatusCodes.Status400BadRequest;
        await http.Response.WriteAsJsonAsync(new { error = "source is required" }, cancellationToken: ct);
        return;
    }

    var trimmed = source.Trim();
    var fileName = AppJson.SanitizeExportFileName(trimmed) + ".log";
    http.Response.ContentType = "text/plain; charset=utf-8";
    http.Response.Headers.ContentDisposition =
        $"attachment; filename=\"{fileName}\"; filename*=UTF-8''{Uri.EscapeDataString(fileName)}";
    http.Features.Get<IHttpResponseBodyFeature>()?.DisableBuffering();

    await database.ExportSourceLogsAsync(trimmed, http.Response.Body, ct);
});

app.MapGet("/api/sources", async (LogDatabase database, CancellationToken ct) =>
{
    var sources = await database.GetSourcesAsync(ct);
    return Results.Ok(new SourcesResponse { Sources = sources });
});

app.MapGet("/api/stats", async (LogDatabase database, LogWriteQueue queue, CancellationToken ct) =>
{
    var stats = await database.GetStatsAsync(ct);
    return Results.Ok(new
    {
        stats.TotalCount,
        stats.OldestTimestampMs,
        stats.NewestTimestampMs,
        queueDropped = queue.DroppedCount
    });
});

app.MapPost("/api/cleanup", async (LogRetentionService retention, CancellationToken ct) =>
{
    var deleted = await retention.CleanupAsync(ct);
    return Results.Ok(new { deleted });
});

app.MapGet("/health", () => Results.Ok(new { status = "ok" }));

app.Run();

file static class AppJson
{
    public static readonly System.Text.Json.JsonSerializerOptions Options = new()
    {
        PropertyNameCaseInsensitive = true,
        PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase
    };

    public static string SanitizeExportFileName(string source)
    {
        var invalid = Path.GetInvalidFileNameChars();
        var sb = new System.Text.StringBuilder(source.Length);
        foreach (var c in source)
            sb.Append(invalid.Contains(c) ? '_' : c);

        var name = sb.ToString().Trim();
        return string.IsNullOrEmpty(name) ? "logs" : name;
    }
}
