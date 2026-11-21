param(
    [string]$Command,
    [string]$SubCommand,
    [string]$Output,
    [string]$Url = "http://127.0.0.1:5300/api/dashboard/homarr/board",
    [string]$Token = "kouki-demo"
)

if ($Command -eq "homarr" -and $SubCommand -eq "export") {
    $apiUrl = if ($env:KOUKI_API_URL) { "$($env:KOUKI_API_URL)/api/dashboard/homarr/board" } else { $Url }
    $apiToken = if ($env:KOUKI_API_TOKEN) { $env:KOUKI_API_TOKEN } else { $Token }
    $headers = @{ "Authorization" = "Bearer $apiToken" }
    $json = Invoke-RestMethod -Uri $apiUrl -Headers $headers | ConvertTo-Json -Depth 10
    if ($Output) {
        Set-Content -Path $Output -Value $json -Encoding utf8
    } else {
        Write-Output $json
    }
    exit 0
}

Write-Error "Использование: kouki-dashboard homarr export"
exit 1
