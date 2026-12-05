using System.Buffers.Binary;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Serialization;

var data = Environment.GetEnvironmentVariable("GEMINI_BALANCE_TEST_ROOT") ??
    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenCode", "GeminiBalance");
Directory.CreateDirectory(data);

FileStream instance;
try
{
    instance = new FileStream(Path.Combine(data, "native.lock"), FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
}
catch (IOException)
{
    return 0;
}

using (instance)
{
    var host = new BalanceHost(data, Console.OpenStandardInput(), Console.OpenStandardOutput());
    try
    {
        await host.Run();
        return 0;
    }
    catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException)
    {
        Console.Error.WriteLine("Gemini balance native host: " + e.GetType().Name);
        return 1;
    }
}

internal sealed class BalanceHost(string data, Stream input, Stream output)
{
    private const int MaxFrame = 8192;
    private static readonly TimeSpan BackgroundInterval = TimeSpan.FromMinutes(30);
    private static readonly TimeSpan RefreshTimeout = TimeSpan.FromSeconds(55);
    private static readonly TimeSpan HeartbeatInterval = TimeSpan.FromSeconds(10);
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private string StatePath => Path.Combine(data, "state.json");
    private BalanceSnapshot? snapshot;
    private BalanceAttempt? attempt;
    private DateTimeOffset lastRun;
    private DateTimeOffset lastHeartbeat;
    private bool refreshing;

    public async Task Run()
    {
        Restore();
        Publish();
        var incoming = ReadMessage();
        try
        {
            while (true)
            {
                if (incoming.IsCompleted)
                {
                    if (await incoming is not { } message) break;
                    await Handle(message);
                    incoming = ReadMessage();
                }

                var now = DateTimeOffset.UtcNow;
                if (refreshing && now - lastRun >= RefreshTimeout)
                    Finish("timeout");
                if (!refreshing && now - lastRun >= BackgroundInterval)
                    await Begin(Guid.NewGuid().ToString());

                foreach (var request in Directory.EnumerateFiles(data, "request-*.json"))
                {
                    var id = Consume(request);
                    if (id is not null && !refreshing)
                        await Begin(id);
                }

                if (now - lastHeartbeat >= HeartbeatInterval)
                    Publish();
                await Task.WhenAny(incoming, Task.Delay(650));
            }
        }
        finally
        {
            if (refreshing && attempt is not null)
                attempt = new BalanceAttempt(attempt.Id, "error", DateTimeOffset.UtcNow, "timeout");
            Publish(connected: false);
        }
    }

    private async Task Handle(JsonElement message)
    {
        switch (Text(message, "type"))
        {
            case "request" when !refreshing:
                await Begin(Guid.NewGuid().ToString());
                break;
            case "result" when refreshing && attempt?.Id == Text(message, "id"):
                var ok = message.TryGetProperty("ok", out var flag) && flag.ValueKind == JsonValueKind.True;
                if (ok && ParseSnapshot(message) is { } newSnapshot)
                {
                    snapshot = newSnapshot;
                    Finish(null);
                    break;
                }
                var error = Text(message, "error");
                Finish(error is "login" or "timeout" ? error : "not_found");
                break;
        }
    }

    private async Task Begin(string id)
    {
        lastRun = DateTimeOffset.UtcNow;
        attempt = new BalanceAttempt(id, "running", lastRun);
        refreshing = true;
        Publish();
        var body = JsonSerializer.SerializeToUtf8Bytes(new { type = "refresh", id }, Json);
        var header = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(header, body.Length);
        await output.WriteAsync(header);
        await output.WriteAsync(body);
        await output.FlushAsync();
    }

    private void Finish(string? error)
    {
        if (attempt is null) return;
        attempt = new BalanceAttempt(attempt.Id, error is null ? "ok" : "error", DateTimeOffset.UtcNow, error);
        refreshing = false;
        Publish();
    }

    private void Restore()
    {
        try
        {
            if (new FileInfo(StatePath) is not { Exists: true, Length: <= MaxFrame }) return;
            var stored = JsonSerializer.Deserialize<HostState>(File.ReadAllBytes(StatePath), Json);
            if (stored?.Snapshot is { } previous && CheckMoney(previous.Promo, previous.Prepaid) &&
                CheckDate(previous.CheckedAt, out var checkedAt))
            {
                snapshot = previous;
                lastRun = checkedAt;
            }
            if (stored?.Attempt is { Status: "ok" or "error" } recent &&
                recent.At <= DateTimeOffset.UtcNow && recent.At > lastRun)
            {
                attempt = recent;
                lastRun = recent.At;
            }
        }
        catch (Exception error) when (error is IOException or JsonException)
        {
            // A partial or invalid cache cannot become a verified balance.
        }
    }

    private void Publish(bool connected = true)
    {
        lastHeartbeat = DateTimeOffset.UtcNow;
        var state = new HostState(snapshot, attempt, connected ? lastHeartbeat : null);
        var pending = Path.Combine(data, "state.tmp");
        File.WriteAllBytes(pending, JsonSerializer.SerializeToUtf8Bytes(state, Json));
        File.Move(pending, StatePath, overwrite: true);
    }

    private static string? Consume(string path)
    {
        var file = Path.GetFileNameWithoutExtension(path);
        var id = file["request-".Length..];
        try
        {
            if (!Guid.TryParseExact(id, "D", out _) || new FileInfo(path).Length > 2048)
                return null;
            using var doc = JsonDocument.Parse(File.ReadAllBytes(path));
            var request = doc.RootElement;
            return Text(request, "id") == id &&
                   CheckDate(Text(request, "createdAt"), out var created) &&
                   DateTimeOffset.UtcNow - created < TimeSpan.FromMinutes(2) ? id : null;
        }
        catch (Exception error) when (error is IOException or JsonException)
        {
            return null;
        }
        finally
        {
            try { File.Delete(path); }
            catch (IOException) { }
        }
    }

    private BalanceSnapshot? ParseSnapshot(JsonElement message)
    {
        var checkedAt = Text(message, "checkedAt");
        if (!CheckDate(checkedAt, out var time) ||
            time < lastRun.AddSeconds(-10) ||
            time > DateTimeOffset.UtcNow.AddSeconds(10) ||
            !Money(message, "promo", out var promo) ||
            !Money(message, "prepaid", out var prepaid) ||
            !CheckMoney(promo, prepaid))
            return null;
        return new BalanceSnapshot(promo, prepaid, checkedAt!);
    }

    private static bool CheckMoney(decimal promo, decimal prepaid) =>
        promo is >= 0 and <= 10000000 && prepaid is >= -10000000 and <= 10000000 &&
        promo == Math.Round(promo, 2) && prepaid == Math.Round(prepaid, 2);

    private static bool Money(JsonElement obj, string field, out decimal value)
    {
        value = 0;
        return obj.TryGetProperty(field, out var element) && element.ValueKind == JsonValueKind.Number &&
               element.TryGetDecimal(out value);
    }

    private static string? Text(JsonElement obj, string field) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(field, out var element) &&
        element.ValueKind == JsonValueKind.String ? element.GetString() : null;

    private static bool CheckDate(string? text, out DateTimeOffset time) =>
        DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out time) &&
        time <= DateTimeOffset.UtcNow.AddSeconds(10);

    private async Task<JsonElement?> ReadMessage()
    {
        var header = new byte[4];
        if (await input.ReadAtLeastAsync(header, header.Length, throwOnEndOfStream: false) != header.Length) return null;
        var length = BinaryPrimitives.ReadInt32LittleEndian(header);
        if (length is < 2 or > MaxFrame) throw new InvalidDataException("Invalid frame length.");
        var body = new byte[length];
        await input.ReadExactlyAsync(body);
        using var doc = JsonDocument.Parse(body);
        return doc.RootElement.Clone();
    }
}

internal sealed record BalanceSnapshot(decimal Promo, decimal Prepaid, string CheckedAt);
internal sealed record BalanceAttempt(string Id, string Status, DateTimeOffset At, string? Error = null);
internal sealed record HostState(BalanceSnapshot? Snapshot, BalanceAttempt? Attempt, DateTimeOffset? Heartbeat);
