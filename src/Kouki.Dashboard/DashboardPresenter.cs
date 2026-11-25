using System.Text.Json.Nodes;
using Kouki.Kagedama.Contracts.Modules;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Kouki.Dashboard;

/// <summary>
/// Презентер дашборда (T164 П4): агрегирует карточки виджетов от модулей через внутреннюю шину хуков
/// и формирует презентационные данные для веб-интерфейса Kouki и конфигурации доски Homarr.
/// </summary>
public sealed class DashboardPresenter
{
    private readonly IHookRegistry? _registry;
    private readonly IHookReader? _reader;
    private readonly IReadOnlyList<HookDescriptor>? _descriptors;
    private readonly ILogger<DashboardPresenter>? _logger;

    /// <summary>
    /// Создаёт презентер дашборда с опциональным внедрением реестра или читалки хуков.
    /// </summary>
    /// <param name="registry">Реестр хуков хоста.</param>
    /// <param name="reader">Читалка хуков модуля.</param>
    /// <param name="descriptors">Явный список дескрипторов (для тестов).</param>
    /// <param name="logger">Логгер.</param>
    public DashboardPresenter(
        [FromKeyedServices(HookCallers.Host)] IHookRegistry? registry = null,
        [FromKeyedServices("dashboard")] IHookReader? reader = null,
        IReadOnlyList<HookDescriptor>? descriptors = null,
        ILogger<DashboardPresenter>? logger = null)
    {
        _registry = registry;
        _reader = reader;
        _descriptors = descriptors;
        _logger = logger;
    }

    /// <summary>
    /// Возвращает дескрипторы всех доступных хуков.
    /// </summary>
    public IReadOnlyList<HookDescriptor> GetDescriptors()
    {
        if (_descriptors != null)
        {
            return _descriptors;
        }

        if (_registry != null)
        {
            return _registry.Descriptors;
        }

        return Array.Empty<HookDescriptor>();
    }

    /// <summary>
    /// Возвращает дескрипторы активных виджетов (хуки с InitContext и карточкой Adaptive Card).
    /// </summary>
    public IReadOnlyList<HookDescriptor> GetWidgetDescriptors()
    {
        return GetDescriptors()
            .Where(d => d.InitContext is not null
                        && d.InitContext["card"] is not null
                        && !string.Equals(d.InitContext["target"]?.GetValue<string>(), "mcp", StringComparison.OrdinalIgnoreCase))
            .ToArray();
    }

    /// <summary>
    /// Агрегирует список активных виджетов с их схемами карточек и начальным снимком данных.
    /// </summary>
    /// <param name="force">Принудительное чтение в обход TTL-кэша.</param>
    /// <param name="ct">Токен отмены.</param>
    /// <returns>JSON-объект со списком виджетов.</returns>
    public async Task<JsonObject> GetWidgetsAsync(bool force = false, CancellationToken ct = default)
    {
        IReadOnlyList<HookDescriptor> widgetDescriptors = GetWidgetDescriptors();
        JsonArray widgets = new();

        foreach (HookDescriptor descriptor in widgetDescriptors)
        {
            JsonObject? data = await ReadHookDataAsync(descriptor.Name, force, ct).ConfigureAwait(false);
            var (size, width, height) = ResolveWidgetDimensions(descriptor.InitContext);

            widgets.Add(new JsonObject
            {
                ["id"] = descriptor.Name,
                ["title"] = descriptor.InitContext?["title"]?.GetValue<string>() ?? descriptor.Name,
                ["poll"] = descriptor.InitContext?["poll"]?.GetValue<bool>() ?? true,
                ["ttlMs"] = descriptor.TtlMs,
                ["size"] = size,
                ["width"] = width,
                ["height"] = height,
                ["card"] = descriptor.InitContext?["card"]?.DeepClone(),
                ["data"] = data?.DeepClone(),
            });
        }

        return new JsonObject
        {
            ["widgets"] = widgets,
        };
    }

    private static readonly Dictionary<string, string> LegacyWidgetAliases = new(StringComparer.Ordinal)
    {
        ["tasks.summary"] = "kuroishi.tasks.summary",
        ["tasks.board"] = "kuroishi.tasks.board",
        ["tasks.recent"] = "kuroishi.tasks.recent",
        ["tasks.vikunja"] = "kuroishi.tasks.vikunja",
        ["reminders.due"] = "kuroishi.reminders.due",
        ["questions.pending"] = "kuroishi.questions.pending",
        ["telemetry.wake.dataset"] = "ah.wake.dataset",
        ["journal.audit"] = "ah.journal.audit",
    };

    /// <summary>
    /// Возвращает свежие данные и схему конкретного виджета.
    /// </summary>
    /// <param name="id">Имя хука виджета (например, kuroishi.tasks.summary).</param>
    /// <param name="force">Принудительное чтение в обход TTL-кэша.</param>
    /// <param name="ct">Токен отмены.</param>
    /// <returns>JSON-объект виджета или null, если виджет не найден.</returns>
    public async Task<JsonObject?> GetWidgetAsync(string id, bool force = false, CancellationToken ct = default)
    {
        IReadOnlyList<HookDescriptor> descriptors = GetDescriptors();
        HookDescriptor? descriptor = descriptors.FirstOrDefault(d => string.Equals(d.Name, id, StringComparison.Ordinal))
            ?? (LegacyWidgetAliases.TryGetValue(id, out string? alias)
                ? descriptors.FirstOrDefault(d => string.Equals(d.Name, alias, StringComparison.Ordinal))
                : null);
        if (descriptor is null)
        {
            return null;
        }

        JsonObject? data = await ReadHookDataAsync(descriptor.Name, force, ct).ConfigureAwait(false);
        var (size, width, height) = ResolveWidgetDimensions(descriptor.InitContext);

        return new JsonObject
        {
            ["id"] = descriptor.Name,
            ["title"] = descriptor.InitContext?["title"]?.GetValue<string>() ?? descriptor.Name,
            ["poll"] = descriptor.InitContext?["poll"]?.GetValue<bool>() ?? true,
            ["ttlMs"] = descriptor.TtlMs,
            ["size"] = size,
            ["width"] = width,
            ["height"] = height,
            ["card"] = descriptor.InitContext?["card"]?.DeepClone(),
            ["data"] = data?.DeepClone(),
        };
    }

    /// <summary>
    /// Генерирует валидную конфигурацию доски Homarr на базе активных виджетов с Adaptive Cards.
    /// </summary>
    /// <param name="ct">Токен отмены.</param>
    /// <returns>JSON-объект конфигурации Homarr.</returns>
    public async Task<JsonObject> GetHomarrBoardAsync(CancellationToken ct = default)
    {
        JsonObject widgetsContainer = await GetWidgetsAsync(force: false, ct).ConfigureAwait(false);
        JsonArray widgets = widgetsContainer["widgets"] as JsonArray ?? new JsonArray();

        JsonArray items = new();
        foreach (JsonNode? node in widgets)
        {
            if (node is JsonObject widget)
            {
                string id = widget["id"]?.GetValue<string>() ?? string.Empty;
                int width = widget["width"]?.GetValue<int>() ?? 4;
                int height = widget["height"]?.GetValue<int>() ?? 4;
                items.Add(new JsonObject
                {
                    ["id"] = id,
                    ["kind"] = "adaptive-card",
                    ["width"] = width,
                    ["height"] = height,
                    ["tileUrl"] = $"/widget/{id}",
                    ["embedUrl"] = $"/widget/{id}",
                    ["options"] = new JsonObject
                    {
                        ["poll"] = widget["poll"]?.GetValue<bool>() ?? true,
                        ["card"] = widget["card"]?.DeepClone(),
                        ["endpoint"] = $"/api/dashboard/widgets/{id}",
                        ["embedUrl"] = $"/widget/{id}",
                    },
                });
            }
        }

        return new JsonObject
        {
            ["version"] = 1,
            ["name"] = "Kouki Dashboard",
            ["board"] = new JsonObject
            {
                ["title"] = "Kouki",
                ["icon"] = "/favicon.ico",
            },
            ["widgets"] = widgets.DeepClone(),
            ["items"] = items,
        };
    }

    /// <summary>
    /// Возвращает метаданные доступных тайлов (каждый хук как отдельный виджет) для встраивания.
    /// </summary>
    public async Task<JsonObject> GetTilesAsync(CancellationToken ct = default)
    {
        JsonObject widgetsContainer = await GetWidgetsAsync(force: false, ct).ConfigureAwait(false);
        JsonArray widgets = widgetsContainer["widgets"] as JsonArray ?? new JsonArray();
        JsonArray tiles = new();

        foreach (JsonNode? node in widgets)
        {
            if (node is JsonObject w)
            {
                string id = w["id"]?.GetValue<string>() ?? string.Empty;
                tiles.Add(new JsonObject
                {
                    ["id"] = id,
                    ["title"] = w["title"]?.GetValue<string>() ?? id,
                    ["size"] = w["size"]?.GetValue<string>() ?? "standard",
                    ["width"] = w["width"]?.GetValue<int>() ?? 4,
                    ["height"] = w["height"]?.GetValue<int>() ?? 4,
                    ["tileUrl"] = $"/widget/{id}",
                    ["embedUrl"] = $"/widget/{id}",
                    ["queryUrl"] = $"/?widget={id}",
                    ["endpoint"] = $"/api/dashboard/widgets/{id}",
                });
            }
        }

        return new JsonObject
        {
            ["tiles"] = tiles,
        };
    }

    private async Task<JsonObject?> ReadHookDataAsync(string hookName, bool force, CancellationToken ct)
    {
        try
        {
            HookQuery query = new(Force: force);
            if (_registry != null)
            {
                HookEnvelope envelope = await _registry.ReadAsync(hookName, HookCallers.Host, query, ct).ConfigureAwait(false);
                return envelope.Data?.DeepClone() as JsonObject;
            }

            if (_reader != null)
            {
                HookEnvelope envelope = await _reader.ReadAsync(hookName, query, ct).ConfigureAwait(false);
                return envelope.Data?.DeepClone() as JsonObject;
            }
        }
        catch (Exception ex)
        {
            _logger?.LogWarning(ex, "Не удалось прочитать хук {HookName} для виджета дашборда", hookName);
        }

        return null;
    }

    private static (string Size, int Width, int Height) ResolveWidgetDimensions(JsonObject? initContext)
    {
        string size = initContext?["size"]?.GetValue<string>() ?? "standard";
        int width = size switch
        {
            "compact" => 4,
            "wide" => 6,
            "full" => 12,
            _ => 4,
        };
        int height = size switch
        {
            "compact" => 3,
            "full" => 6,
            _ => 4,
        };
        return (size, width, height);
    }
}
