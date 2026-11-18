# kouki-module-dashboard

Модуль Kouki: Модуль дашборда Kouki: статика веб-панели и её раздача.

Модуль живёт в отдельном репозитории и ссылается только на библиотеки ядра
(`../../Kouki/<lib>.csproj` из корня репозитория; в csproj проекта — на один уровень глубже).
Ядро на модуль не ссылается: хост подключает модуль через плагин-хост (`module.json`).

## Сборка и тесты

```bash
dotnet build kouki-module-dashboard.slnx --artifacts-path ../_scratch/artifacts-t142 -m:1 -nodeReuse:false
dotnet test tests/Kouki.Dashboard.Tests/Kouki.Dashboard.Tests.csproj --artifacts-path ../_scratch/artifacts-t142 -m:1 -nodeReuse:false
```

Из корня воркспейса: `dotnet build modules/kouki-module-dashboard/kouki-module-dashboard.slnx ...`.

## module.json

`module.json` лежит в корне и копируется в артефакт сборки (`CopyToOutputDirectory`).
Поля: `id`, `version` (0.1.0), `apiVersion` (1), `entryAssembly`.
