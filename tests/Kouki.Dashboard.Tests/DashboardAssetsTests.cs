using System.Net;
using System.Text.RegularExpressions;
using Microsoft.Extensions.FileProviders;

using Kouki.Dashboard;

using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

using Xunit;

namespace Kouki.Tests;

/// <summary>
/// Дашборд — часть поставки: статика лежит в репозитории и не собирается компилятором,
/// поэтому единственная страховка от случайной поломки — эти проверки.
/// В T164 дашборд переведён на чистую колоду виджетов на базе Adaptive Cards 1.5.
/// </summary>
public sealed class DashboardAssetsTests
{
    private static readonly string WebRoot = Path.Combine(TestPaths.RepoRoot(), "src", "Kouki.Dashboard", "wwwroot");

    [Fact]
    public void Dashboard_files_are_present_and_not_empty()
    {
        foreach (string name in new[] { "index.html", "styles.css", "app.js", "favicon.svg" })
        {
            string path = Path.Combine(WebRoot, name);
            Assert.True(File.Exists(path), $"нет файла {path}");
            Assert.True(new FileInfo(path).Length > 200, $"файл {name} подозрительно мал");
        }
    }

    [Fact]
    public void Index_references_stylesheet_and_script()
    {
        string html = File.ReadAllText(Path.Combine(WebRoot, "index.html"));

        Assert.Contains("styles.css", html, StringComparison.Ordinal);
        Assert.Contains("app.js", html, StringComparison.Ordinal);
        Assert.Contains("favicon.svg", html, StringComparison.Ordinal);
        Assert.Contains("<div class=\"spine\"", html, StringComparison.Ordinal);
    }

    [Fact]
    public void Stylesheet_defines_the_ink_palette()
    {
        string css = File.ReadAllText(Path.Combine(WebRoot, "styles.css"));

        foreach (string token in new[] { "--ink:", "--sand:", "--vermilion:", "--serif:", "--mono:" })
        {
            Assert.Contains(token, css, StringComparison.Ordinal);
        }

        // Один порог мобильной вёрстки на весь дашборд — 768 px.
        Assert.Contains("768 px", css, StringComparison.Ordinal);
        Assert.Contains("@media (max-width: 767px)", css, StringComparison.Ordinal);
    }

    [Fact]
    public void Index_has_widgets_deck_and_no_legacy_panels()
    {
        string html = File.ReadAllText(Path.Combine(WebRoot, "index.html"));

        Assert.Contains("id=\"widgets-deck\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"token\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"save-token\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"refresh\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"server-status\"", html, StringComparison.Ordinal);
        Assert.Contains("id=\"banner\"", html, StringComparison.Ordinal);

        // Рукописные панели модулей удалены: модули сами отдают Adaptive Cards виджеты.
        Assert.DoesNotContain("id=\"board\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"panel-tasks\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"panel-questions\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"panel-telemetry\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"panel-review\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("id=\"status-filter\"", html, StringComparison.Ordinal);
        Assert.DoesNotContain("data-tab=", html, StringComparison.Ordinal);
    }

    [Fact]
    public void Stylesheet_draws_widgets_deck_and_adaptive_cards()
    {
        string css = File.ReadAllText(Path.Combine(WebRoot, "styles.css"));

        foreach (string token in new[]
                 {
                     ".widgets-deck", ".widget-item", ".widget-head", ".widget-title",
                     ".widget-refresh", ".ac-card", ".ac-textblock", ".ac-columnset",
                     ".ac-column", ".ac-factset", ".ac-fact-row", ".ac-fact-title",
                     ".ac-fact-value", ".ac-container", ".ac-actions", ".ac-action-btn",
                     ".size-compact", ".size-standard", ".size-wide", ".size-full",
                 })
        {
            Assert.Contains(token, css, StringComparison.Ordinal);
        }
    }

    [Fact]
    public void Script_implements_adaptive_cards_engine_and_deck_loader()
    {
        string app = File.ReadAllText(Path.Combine(WebRoot, "app.js"));

        foreach (string token in new[]
                 {
                     "function renderAdaptiveCard", "function evalTemplate",
                     "function evalCondition", "function renderElements",
                     "function renderAction", "function handleActionExecute",
                     "loadWidgetsDeck", "/api/dashboard/widgets",
                     "/api/command", "Action.Execute", "Action.OpenUrl",
                 })
        {
            Assert.Contains(token, app, StringComparison.Ordinal);
        }
    }

    [Fact]
    public void Every_element_looked_up_by_script_exists_in_markup()
    {
        string html = File.ReadAllText(Path.Combine(WebRoot, "index.html"));
        string app = File.ReadAllText(Path.Combine(WebRoot, "app.js"));

        var declared = Regex.Matches(html, "id=\"([^\"]+)\"").Select(m => m.Groups[1].Value).ToHashSet(StringComparer.Ordinal);
        var looked = Regex.Matches(app, "\\$\\('([^']+)'\\)").Select(m => m.Groups[1].Value)
            .ToHashSet(StringComparer.Ordinal);

        var missing = looked.Where(id => !declared.Contains(id)).ToArray();
        Assert.True(missing.Length == 0, "app.js обращается к отсутствующим id: " + string.Join(", ", missing));
    }

    [Fact]
    public async Task Static_files_are_served_without_heuristic_cache()
    {
        using PhysicalFileProvider files = DashboardStaticFiles.Provider(WebRoot);
        WebApplicationBuilder builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            EnvironmentName = "Test",
        });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");

        await using WebApplication app = builder.Build();
        DashboardStaticFiles.Use(app, files);
        await app.StartAsync();

        try
        {
            IServer server = app.Services.GetRequiredService<IServer>();
            IServerAddressesFeature addresses = server.Features.Get<IServerAddressesFeature>()
                ?? throw new InvalidOperationException("Kestrel не сообщил адрес запуска.");
            using var client = new HttpClient { BaseAddress = new Uri(addresses.Addresses.First()) };

            HttpResponseMessage page = await client.GetAsync("/");
            Assert.Equal(HttpStatusCode.OK, page.StatusCode);
            Assert.Equal("no-cache", page.Headers.CacheControl?.ToString());
            Assert.False(string.IsNullOrEmpty(page.Headers.ETag?.ToString()), "у index.html должен быть ETag");

            HttpResponseMessage script = await client.GetAsync("/app.js?v=2026-11-22.1");
            Assert.Equal(HttpStatusCode.OK, script.StatusCode);
            Assert.Equal("no-cache", script.Headers.CacheControl?.ToString());
            Assert.Equal("text/javascript", script.Content.Headers.ContentType?.MediaType);

            using var revalidate = new HttpRequestMessage(HttpMethod.Get, "/app.js?v=2026-11-22.1");
            revalidate.Headers.TryAddWithoutValidation("If-None-Match", script.Headers.ETag!.ToString());
            HttpResponseMessage notModified = await client.SendAsync(revalidate);
            Assert.Equal(HttpStatusCode.NotModified, notModified.StatusCode);
            Assert.Equal("no-cache", notModified.Headers.CacheControl?.ToString());

            HttpResponseMessage styles = await client.GetAsync("/styles.css?v=2026-11-22.1");
            Assert.Equal(HttpStatusCode.OK, styles.StatusCode);
            Assert.Equal("no-cache", styles.Headers.CacheControl?.ToString());
        }
        finally
        {
            await app.StopAsync();
        }
    }

    [Fact]
    public void Script_does_not_call_product_endpoints()
    {
        string app = File.ReadAllText(Path.Combine(WebRoot, "app.js"));

        string[] forbidden =
        [
            "/api/tasks",
            "/api/questions",
            "/api/reminders",
            "/api/actions",
            "/api/classifications",
            "/api/intake",
            "/api/classify",
            "/api/classifiers",
            "/api/telemetry",
            "/api/v1/telemetry",
            "/api/transcribe",
        ];

        foreach (string endpoint in forbidden)
        {
            Assert.DoesNotContain(endpoint, app, StringComparison.Ordinal);
        }

        Assert.Contains("/api/dashboard/widgets", app, StringComparison.Ordinal);
        Assert.Contains("/api/command", app, StringComparison.Ordinal);
        Assert.Contains("/api/health", app, StringComparison.Ordinal);
    }

    [Fact]
    public void Cascade_keeps_hidden_attribute_effective()
    {
        string css = File.ReadAllText(Path.Combine(WebRoot, "styles.css"));

        int rule = css.IndexOf("[hidden] {", StringComparison.Ordinal);
        Assert.True(rule > 0, "нет правила [hidden]");
        Assert.Equal(rule, css.LastIndexOf("[hidden] {", StringComparison.Ordinal));

        int end = css.IndexOf('}', rule);
        Assert.Contains("display: none !important", css[rule..end], StringComparison.Ordinal);
    }
}
