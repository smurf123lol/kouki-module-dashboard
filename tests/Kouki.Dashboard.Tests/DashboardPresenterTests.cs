using System.Net;
using System.Text.Json.Nodes;
using Kouki.Dashboard;
using Kouki.Kagedama.Contracts.Modules;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Xunit;

namespace Kouki.Tests;

public sealed class DashboardPresenterTests
{
    [Fact]
    public async Task GetWidgetsAsync_filters_non_dashboard_cards_and_returns_data()
    {
        var stubRegistry = new StubHookRegistry();
        var presenter = new DashboardPresenter(registry: stubRegistry);

        JsonObject result = await presenter.GetWidgetsAsync(force: false);
        JsonArray widgets = Assert.IsType<JsonArray>(result["widgets"]);

        // Должен вернуть только tasks.summary (с card), а не internal.state (без card) или mcp.tool (target=mcp)
        Assert.Single(widgets);
        JsonObject widget = Assert.IsType<JsonObject>(widgets[0]);
        Assert.Equal("tasks.summary", widget["id"]!.GetValue<string>());
        Assert.Equal("Сводка задач", widget["title"]!.GetValue<string>());
        Assert.True(widget["poll"]!.GetValue<bool>());
        Assert.Equal(5000, widget["ttlMs"]!.GetValue<int>());
        Assert.Equal("standard", widget["size"]!.GetValue<string>());
        Assert.Equal(4, widget["width"]!.GetValue<int>());
        Assert.Equal(4, widget["height"]!.GetValue<int>());
        Assert.NotNull(widget["card"]);
        Assert.NotNull(widget["data"]);
        Assert.Equal(42, widget["data"]!["total"]!.GetValue<int>());
    }

    [Fact]
    public async Task GetWidgetAsync_returns_requested_widget_and_passes_force()
    {
        var stubRegistry = new StubHookRegistry();
        var presenter = new DashboardPresenter(registry: stubRegistry);

        JsonObject? widget = await presenter.GetWidgetAsync("tasks.summary", force: true);
        Assert.NotNull(widget);
        Assert.Equal("tasks.summary", widget["id"]!.GetValue<string>());
        Assert.True(stubRegistry.LastQuery?.Force);

        JsonObject? missing = await presenter.GetWidgetAsync("non.existent");
        Assert.Null(missing);
    }

    [Fact]
    public async Task GetHomarrBoardAsync_generates_valid_board_json()
    {
        var stubRegistry = new StubHookRegistry();
        var presenter = new DashboardPresenter(registry: stubRegistry);

        JsonObject board = await presenter.GetHomarrBoardAsync();
        Assert.Equal("Kouki Dashboard", board["name"]!.GetValue<string>());
        Assert.Equal(1, board["version"]!.GetValue<int>());

        JsonArray items = Assert.IsType<JsonArray>(board["items"]);
        Assert.Single(items);
        JsonObject item = Assert.IsType<JsonObject>(items[0]);
        Assert.Equal("tasks.summary", item["id"]!.GetValue<string>());
        Assert.Equal("adaptive-card", item["kind"]!.GetValue<string>());
        Assert.Equal(4, item["width"]!.GetValue<int>());
        Assert.Equal(4, item["height"]!.GetValue<int>());
        Assert.Equal("/api/dashboard/widgets/tasks.summary", item["options"]!["endpoint"]!.GetValue<string>());
    }

    [Fact]
    public async Task Dashboard_endpoints_serve_widgets_and_homarr_board()
    {
        var stubRegistry = new StubHookRegistry();
        WebApplicationBuilder builder = WebApplication.CreateBuilder(new WebApplicationOptions
        {
            EnvironmentName = "Test",
        });
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");

        builder.Services.AddKeyedSingleton<IHookRegistry>(HookCallers.Host, stubRegistry);
        builder.Services.AddSingleton(new DashboardPresenter(registry: stubRegistry));

        await using WebApplication app = builder.Build();
        new DashboardModule().MapEndpoints(app);
        await app.StartAsync();

        string address = app.Services.GetRequiredService<IServer>()
            .Features.Get<IServerAddressesFeature>()!
            .Addresses.First();
        using var client = new HttpClient { BaseAddress = new Uri(address) };

        // 1. GET /api/dashboard/widgets
        using HttpResponseMessage widgetsRes = await client.GetAsync("/api/dashboard/widgets");
        Assert.Equal(HttpStatusCode.OK, widgetsRes.StatusCode);
        JsonObject? widgetsJson = JsonNode.Parse(await widgetsRes.Content.ReadAsStringAsync()) as JsonObject;
        Assert.NotNull(widgetsJson?["widgets"]);

        // 2. GET /api/dashboard/widgets/tasks.summary?force=true
        using HttpResponseMessage widgetRes = await client.GetAsync("/api/dashboard/widgets/tasks.summary?force=true");
        Assert.Equal(HttpStatusCode.OK, widgetRes.StatusCode);
        Assert.True(stubRegistry.LastQuery?.Force);

        // 3. GET /api/dashboard/homarr/board
        using HttpResponseMessage boardRes = await client.GetAsync("/api/dashboard/homarr/board");
        Assert.Equal(HttpStatusCode.OK, boardRes.StatusCode);
        JsonObject? boardJson = JsonNode.Parse(await boardRes.Content.ReadAsStringAsync()) as JsonObject;
        Assert.Equal("Kouki Dashboard", boardJson?["name"]!.GetValue<string>());

        // 4. GET /api/dashboard/tiles
        using HttpResponseMessage tilesRes = await client.GetAsync("/api/dashboard/tiles");
        Assert.Equal(HttpStatusCode.OK, tilesRes.StatusCode);
        JsonObject? tilesJson = JsonNode.Parse(await tilesRes.Content.ReadAsStringAsync()) as JsonObject;
        JsonArray tilesArr = Assert.IsType<JsonArray>(tilesJson?["tiles"]);
        Assert.Single(tilesArr);
        JsonObject tile = Assert.IsType<JsonObject>(tilesArr[0]);
        Assert.Equal("tasks.summary", tile["id"]!.GetValue<string>());
        Assert.Equal("/widget/tasks.summary", tile["tileUrl"]!.GetValue<string>());
        Assert.Equal("/?widget=tasks.summary", tile["queryUrl"]!.GetValue<string>());
    }

    private sealed class StubHookRegistry : IHookRegistry
    {
        public HookQuery? LastQuery { get; private set; }

        public IReadOnlyList<HookDescriptor> Descriptors { get; } = new[]
        {
            new HookDescriptor(
                "tasks.summary",
                "tasks",
                1,
                HookMode.Snapshot,
                TtlMs: 5000,
                HookAuth.Host,
                new[] { HookCallers.Host },
                InitContext: new JsonObject
                {
                    ["title"] = "Сводка задач",
                    ["target"] = "dashboard",
                    ["poll"] = true,
                    ["card"] = new JsonObject
                    {
                        ["type"] = "AdaptiveCard",
                        ["version"] = "1.5",
                    },
                }),
            new HookDescriptor(
                "internal.state",
                "internal",
                1,
                HookMode.Snapshot,
                TtlMs: 1000,
                HookAuth.Host,
                new[] { HookCallers.Host }),
            new HookDescriptor(
                "mcp.tool",
                "mcp",
                1,
                HookMode.Snapshot,
                TtlMs: 1000,
                HookAuth.Host,
                new[] { HookCallers.Host },
                InitContext: new JsonObject
                {
                    ["target"] = "mcp",
                    ["card"] = new JsonObject { ["type"] = "AdaptiveCard" },
                }),
        };

        public ValueTask<HookEnvelope> ReadAsync(string hook, string caller, HookQuery query, CancellationToken cancellationToken)
        {
            LastQuery = query;
            var data = new JsonObject
            {
                ["total"] = 42,
            };

            var envelope = new HookEnvelope(
                hook,
                "tasks",
                1,
                HookMode.Snapshot,
                DateTimeOffset.UtcNow,
                Seq: 1,
                NextCursor: null,
                HasMore: false,
                TtlMs: 5000,
                Data: data);

            return ValueTask.FromResult(envelope);
        }
    }

    [Theory]
    [InlineData("compact", 4, 3)]
    [InlineData("standard", 4, 4)]
    [InlineData("wide", 6, 4)]
    [InlineData("full", 12, 6)]
    public async Task Widget_dimensions_are_derived_from_size_type(string sizeType, int expectedWidth, int expectedHeight)
    {
        var stubRegistry = new CustomSizeStubHookRegistry(sizeType);
        var presenter = new DashboardPresenter(registry: stubRegistry);

        JsonObject? widget = await presenter.GetWidgetAsync("custom.widget");
        Assert.NotNull(widget);
        Assert.Equal(sizeType, widget["size"]!.GetValue<string>());
        Assert.Equal(expectedWidth, widget["width"]!.GetValue<int>());
        Assert.Equal(expectedHeight, widget["height"]!.GetValue<int>());

        JsonObject board = await presenter.GetHomarrBoardAsync();
        JsonObject item = Assert.IsType<JsonObject>(Assert.IsType<JsonArray>(board["items"])[0]);
        Assert.Equal(expectedWidth, item["width"]!.GetValue<int>());
        Assert.Equal(expectedHeight, item["height"]!.GetValue<int>());
    }

    private sealed class CustomSizeStubHookRegistry(string size) : IHookRegistry
    {
        public IReadOnlyList<HookDescriptor> Descriptors { get; } = new[]
        {
            new HookDescriptor(
                "custom.widget",
                "custom",
                1,
                HookMode.Snapshot,
                TtlMs: 5000,
                HookAuth.Host,
                new[] { HookCallers.Host },
                InitContext: new JsonObject
                {
                    ["title"] = "Кастомный виджет",
                    ["target"] = "dashboard",
                    ["size"] = size,
                    ["card"] = new JsonObject { ["type"] = "AdaptiveCard" },
                }),
        };

        public ValueTask<HookEnvelope> ReadAsync(string hook, string caller, HookQuery query, CancellationToken cancellationToken)
        {
            var envelope = new HookEnvelope(
                hook, "custom", 1, HookMode.Snapshot, DateTimeOffset.UtcNow, 1, null, false, 5000, new JsonObject());
            return ValueTask.FromResult(envelope);
        }
    }
}
