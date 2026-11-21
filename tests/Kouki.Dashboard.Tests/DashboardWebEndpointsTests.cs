using System.Net;
using System.Net.Sockets;
using System.Text;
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
/// Статика дашборда в модульном деплое: отдаётся эндпоинтами модуля, а не хоста.
/// </summary>
/// <remarks>
/// Регрессия T142 П2 (ревью): модуль загружался, но <c>/app.js</c>, <c>/styles.css</c> и
/// <c>/telemetry/*</c> отдавали 404 — <c>MapFallback</c> по умолчанию не матчит пути с
/// расширением, а <c>ResolveWebRoot</c> смотрел каталоги хоста, где <c>wwwroot</c> дашборда
/// больше нет. Тесты гоняют настоящий Kestrel и <see cref="DashboardModule.MapEndpoints"/>.
/// </remarks>
public sealed class DashboardWebEndpointsTests : IAsyncLifetime
{
    private WebApplication _app = null!;
    private HttpClient _client = null!;
    private string _address = null!;

    /// <summary>Поднимает реальный Kestrel с эндпоинтами модуля дашборда.</summary>
    public async Task InitializeAsync()
    {
        WebApplicationBuilder builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            EnvironmentName = "Test",
        });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");

        _app = builder.Build();
        new DashboardModule().MapEndpoints(_app);
        await _app.StartAsync();

        _address = _app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!
            .Addresses.First();
        _client = new HttpClient { BaseAddress = new Uri(_address) };
    }

    /// <summary>Останавливает хост.</summary>
    public async Task DisposeAsync()
    {
        _client.Dispose();
        await _app.StopAsync();
        await _app.DisposeAsync();
    }

    [Fact]
    public async Task Index_is_served_on_root()
    {
        using HttpResponseMessage response = await _client.GetAsync("/");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal(DashboardStaticFiles.CacheControl, response.Headers.CacheControl?.ToString());
        string html = await response.Content.ReadAsStringAsync();
        Assert.Contains("styles.css", html, StringComparison.Ordinal);
        Assert.Contains("app.js", html, StringComparison.Ordinal);
    }

    [Theory]
    [InlineData("/app.js", "text/javascript")]
    [InlineData("/styles.css", "text/css")]
    public async Task Static_files_with_extension_are_served_no_cache(string path, string mediaType)
    {
        using HttpResponseMessage response = await _client.GetAsync(path);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal(mediaType, response.Content.Headers.ContentType?.MediaType);
        Assert.Equal(DashboardStaticFiles.CacheControl, response.Headers.CacheControl?.ToString());
        Assert.True((await response.Content.ReadAsByteArrayAsync()).Length > 0, $"{path} пустой");
    }

    [Theory]
    [InlineData("/widget/tasks.summary")]
    [InlineData("/widget/tasks.vikunja")]
    [InlineData("/embed/reminders.due")]
    public async Task Widget_routes_serve_index_html_for_standalone_embedding(string path)
    {
        using HttpResponseMessage response = await _client.GetAsync(path);

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("text/html", response.Content.Headers.ContentType?.MediaType);
        Assert.Equal(DashboardStaticFiles.CacheControl, response.Headers.CacheControl?.ToString());
        string html = await response.Content.ReadAsStringAsync();
        Assert.Contains("styles.css", html, StringComparison.Ordinal);
        Assert.Contains("app.js", html, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Favicon_is_served_as_svg()
    {
        using HttpResponseMessage response = await _client.GetAsync("/favicon.ico");

        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        Assert.Equal("image/svg+xml", response.Content.Headers.ContentType?.MediaType);
    }

    [Fact]
    public async Task Unknown_file_gives_404()
    {
        using HttpResponseMessage response = await _client.GetAsync("/nope.js");

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Traversal_outside_web_root_gives_404()
    {
        // Путь отправляем как есть (path-as-is): HttpClient нормализует «..» до отправки,
        // а нам нужен именно сырой запрос, который может прислать браузер.
        using TcpClient client = new();
        await client.ConnectAsync(new Uri(_address).Host, new Uri(_address).Port);
        await using NetworkStream stream = client.GetStream();
        byte[] request = Encoding.ASCII.GetBytes(
            "GET /../module.json HTTP/1.1\r\nHost: " + new Uri(_address).Authority + "\r\nConnection: close\r\n\r\n");
        await stream.WriteAsync(request);
        await stream.FlushAsync();

        using StreamReader reader = new(stream, Encoding.ASCII);
        string statusLine = await reader.ReadLineAsync() ?? string.Empty;

        Assert.Contains(" 404 ", statusLine, StringComparison.Ordinal);
    }
}
