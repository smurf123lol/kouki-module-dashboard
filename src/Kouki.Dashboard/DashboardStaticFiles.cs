// Статика дашборда: один источник настроек и проводки для боевого Program.cs и для
// тестов, которые поднимают настоящий Kestrel. Иначе тест проверяет копию настроек,
// а не то, что реально отдаётся браузеру (ревью хотфикса T78, 02.11).
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.AspNetCore.StaticFiles;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;

namespace Kouki.Dashboard;

/// <summary>Отдача <c>wwwroot</c> дашборда.</summary>
public static class DashboardStaticFiles
{
    /// <summary>
    /// Браузер обязан спрашивать сервер: у файлов нет хешей в имени, и эвристический
    /// кэш после деплоя исполняет старый <c>app.js</c> поверх нового HTML.
    /// </summary>
    public const string CacheControl = "no-cache";

    /// <summary>Провайдер файлов дашборда из его каталога.</summary>
    public static PhysicalFileProvider Provider(string webRoot) => new(webRoot);

    /// <summary>
    /// Боевая проводка: <c>index.html</c> на <c>/</c> и статика с <c>no-cache</c>.
    /// В <c>Program.cs</c> вызвать на этапе сборки конвейера, тестам — на своём хосте.
    /// </summary>
    public static void Use(WebApplication app, PhysicalFileProvider files)
    {
        app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = files });
        app.UseStaticFiles(new StaticFileOptions
        {
            FileProvider = files,
            OnPrepareResponse = context => context.Context.Response.Headers.CacheControl = CacheControl,
        });
    }
}

/// <summary>
/// Веб-модуль дашборда: статика отдаётся эндпоинтами модуля, а не хоста.
/// </summary>
public static class DashboardWebEndpoints
{
    /// <summary>Каталог со статикой дашборда: в первую очередь рядом со сборкой модуля.</summary>
    /// <returns>Абсолютный путь к <c>wwwroot</c>.</returns>
    /// <remarks>
    /// В модульном деплое хост не содержит <c>wwwroot</c> дашборда: publish кладёт его рядом
    /// с DLL модуля (<c>&lt;ModulesPath&gt;/dashboard/0.1.0/wwwroot</c>), и именно этот каталог
    /// надо отдавать. Каталоги хоста (<see cref="AppContext.BaseDirectory"/>) и текущий
    /// остаются фолбэком для запуска модуля из своего <c>bin</c>.
    /// </remarks>
    public static string ResolveWebRoot()
    {
        string? moduleDirectory = Path.GetDirectoryName(typeof(DashboardModule).Assembly.Location);
        string[] candidates =
        {
            Path.Combine(moduleDirectory ?? AppContext.BaseDirectory, "wwwroot"),
            Path.Combine(AppContext.BaseDirectory, "wwwroot"),
            Path.Combine(Directory.GetCurrentDirectory(), "wwwroot"),
        };

        return candidates.FirstOrDefault(Directory.Exists) ?? candidates[0];
    }

    /// <summary>Регистрирует эндпоинты дашборда: <c>/</c> и статику с <c>no-cache</c>.</summary>
    /// <param name="endpoints">Построитель эндпоинтов.</param>
    /// <param name="webRoot">Каталог статики; <c>null</c> — рядом со сборкой модуля.</param>
    /// <returns>Тот же построитель.</returns>
    public static Microsoft.AspNetCore.Routing.IEndpointRouteBuilder MapDashboardStaticFiles(
        this Microsoft.AspNetCore.Routing.IEndpointRouteBuilder endpoints,
        string? webRoot = null)
    {
        ArgumentNullException.ThrowIfNull(endpoints);

        string root = webRoot ?? ResolveWebRoot();

        endpoints.MapGet("/", () => Serve(root, "index.html"));
        endpoints.MapGet("/favicon.ico", () => Serve(root, "favicon.svg", "image/svg+xml"));

        // Маршруты для отдачи отдельных тайлов виджетов (для Homarr iframe и изолированного просмотра)
        endpoints.MapGet("/widget/{**id}", () => Serve(root, "index.html"));
        endpoints.MapGet("/embed/{**id}", () => Serve(root, "index.html"));

        // Эндпоинты презентера дашборда (T164 П4): агрегируют виджеты из внутренней шины хуков.
        endpoints.MapGet("/api/dashboard/widgets", async (
            Microsoft.AspNetCore.Http.HttpContext context,
            CancellationToken ct) =>
        {
            DashboardPresenter presenter = ResolvePresenter(context);
            bool force = context.Request.Query.ContainsKey("force") && bool.TryParse(context.Request.Query["force"], out bool f) && f
                         || string.Equals(context.Request.Headers.CacheControl, "no-cache", StringComparison.OrdinalIgnoreCase);

            var widgets = await presenter.GetWidgetsAsync(force, ct).ConfigureAwait(false);
            return Microsoft.AspNetCore.Http.Results.Ok(widgets);
        });

        endpoints.MapGet("/api/dashboard/tiles", async (
            Microsoft.AspNetCore.Http.HttpContext context,
            CancellationToken ct) =>
        {
            DashboardPresenter presenter = ResolvePresenter(context);
            var tiles = await presenter.GetTilesAsync(ct).ConfigureAwait(false);
            return Microsoft.AspNetCore.Http.Results.Ok(tiles);
        });

        endpoints.MapGet("/api/dashboard/widgets/{**id}", async (
            Microsoft.AspNetCore.Http.HttpContext context,
            string id,
            CancellationToken ct) =>
        {
            DashboardPresenter presenter = ResolvePresenter(context);
            bool force = context.Request.Query.ContainsKey("force") && bool.TryParse(context.Request.Query["force"], out bool f) && f
                         || string.Equals(context.Request.Headers.CacheControl, "no-cache", StringComparison.OrdinalIgnoreCase);

            var widget = await presenter.GetWidgetAsync(id, force, ct).ConfigureAwait(false);
            return widget is not null
                ? Microsoft.AspNetCore.Http.Results.Ok(widget)
                : Microsoft.AspNetCore.Http.Results.NotFound();
        });

        endpoints.MapGet("/api/dashboard/homarr/board", async (
            Microsoft.AspNetCore.Http.HttpContext context,
            CancellationToken ct) =>
        {
            DashboardPresenter presenter = ResolvePresenter(context);
            var board = await presenter.GetHomarrBoardAsync(ct).ConfigureAwait(false);
            return Microsoft.AspNetCore.Http.Results.Ok(board);
        });

        // Дашборд собран без хешей в именах файлов: браузер не должен держать их
        // в эвристическом кэше, иначе после деплоя новый HTML работает со старым скриптом.
        //
        // Паттерн задан явно: у fallback по умолчанию `{*path:nonfile}`, и пути с расширением
        // (`/app.js`, `/styles.css`) в него не попадают — в модульном
        // деплое они отдавались 404-й, хотя файлы лежат рядом со сборкой.
        endpoints.MapFallback("/{**path}", async context =>
        {
            string path = context.Request.Path.Value?.TrimStart('/') ?? string.Empty;
            if (path.Length == 0)
            {
                await Serve(root, "index.html").ExecuteAsync(context).ConfigureAwait(false);
                return;
            }

            string rootFull = Path.GetFullPath(root);
            string full = Path.GetFullPath(Path.Combine(rootFull, path));
            string rootPrefix = rootFull.EndsWith(Path.DirectorySeparatorChar)
                ? rootFull
                : rootFull + Path.DirectorySeparatorChar;
            if (!full.StartsWith(rootPrefix, StringComparison.Ordinal) || !File.Exists(full))
            {
                context.Response.StatusCode = Microsoft.AspNetCore.Http.StatusCodes.Status404NotFound;
                return;
            }

            context.Response.Headers.CacheControl = DashboardStaticFiles.CacheControl;
            context.Response.ContentType = FileContentType(full);
            await context.Response.SendFileAsync(full).ConfigureAwait(false);
        });

        return endpoints;
    }

    private static DashboardPresenter ResolvePresenter(Microsoft.AspNetCore.Http.HttpContext context)
    {
        return Microsoft.Extensions.DependencyInjection.ServiceProviderServiceExtensions.GetService<DashboardPresenter>(context.RequestServices)
            ?? new DashboardPresenter(
                Microsoft.Extensions.DependencyInjection.ServiceProviderKeyedServiceExtensions.GetKeyedService<Kouki.Kagedama.Contracts.Modules.IHookRegistry>(context.RequestServices, Kouki.Kagedama.Contracts.Modules.HookCallers.Host),
                Microsoft.Extensions.DependencyInjection.ServiceProviderKeyedServiceExtensions.GetKeyedService<Kouki.Kagedama.Contracts.Modules.IHookReader>(context.RequestServices, "dashboard"));
    }

    private static Microsoft.AspNetCore.Http.IResult Serve(string root, string fileName, string? contentType = null)
    {
        string full = Path.Combine(root, fileName);
        if (!File.Exists(full))
        {
            return Microsoft.AspNetCore.Http.Results.NotFound();
        }

        string type = contentType ?? FileContentType(full);
        return new NoCacheFileResult(full, type);
    }

    private static string FileContentType(string path) => Path.GetExtension(path).ToLowerInvariant() switch
    {
        ".html" => "text/html; charset=utf-8",
        ".js" => "text/javascript; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".svg" => "image/svg+xml",
        ".json" => "application/json; charset=utf-8",
        ".png" => "image/png",
        ".ico" => "image/x-icon",
        _ => "application/octet-stream",
    };

    private sealed class NoCacheFileResult(string path, string contentType) : Microsoft.AspNetCore.Http.IResult
    {
        public async Task ExecuteAsync(Microsoft.AspNetCore.Http.HttpContext context)
        {
            context.Response.Headers.CacheControl = DashboardStaticFiles.CacheControl;
            context.Response.ContentType = contentType;
            await context.Response.SendFileAsync(path).ConfigureAwait(false);
        }
    }
}

/// <summary>
/// Веб-модуль дашборда: статика на <c>/</c> и <c>/telemetry/*</c>.
/// </summary>
public sealed class DashboardModule : Kouki.PluginHost.IKoukiWebModule
{
    /// <inheritdoc />
    public string Id => "dashboard";

    /// <inheritdoc />
    public Version Version => new(0, 1, 0);

    /// <inheritdoc />
    public int ApiVersion => Kouki.Kagedama.Contracts.Modules.KoukiModuleContract.Version;

    /// <inheritdoc />
    public IReadOnlyCollection<System.Reflection.Assembly> CommandAssemblies { get; } =
        Array.Empty<System.Reflection.Assembly>();

    /// <inheritdoc />
    public void ConfigureServices(Microsoft.Extensions.DependencyInjection.IServiceCollection services)
    {
        services.AddSingleton<DashboardPresenter>();
    }

    /// <inheritdoc />
    public void MapEndpoints(Microsoft.AspNetCore.Routing.IEndpointRouteBuilder endpoints)
        => endpoints.MapDashboardStaticFiles();
}
