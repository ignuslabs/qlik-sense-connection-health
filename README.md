# Qlik Sense connection health

A PowerShell checker for the saved **Data connections** in the Qlik Management Console (QMC) on Qlik Sense Enterprise on Windows. It lists connections through the Qlik Repository Service (QRS), probes them through Qlik Engine, and writes a CSV with the target, connection name, owner, method, status, elapsed time, and Qlik error code.

## Quick start

Run the following in PowerShell 7.2 or later on Windows. Set `$site` to the base URL of a Windows-authenticated Qlik proxy, including its virtual proxy prefix if applicable.

```powershell
git clone https://github.com/ignuslabs/qlik-sense-connection-health.git
Set-Location qlik-sense-connection-health

$site = 'https://sense.example.com'
.\Test-QlikDataConnections.ps1 -ProxyUrl $site -InventoryOnly -OutCsv .\inventory.csv
```

For active probes, use the GUID of a small monitoring app that the account can open and has permission to reload. Replace the example GUID before running.

```powershell
$app = '11111111-1111-4111-8111-111111111111'
.\Test-QlikDataConnections.ps1 -ProxyUrl $site -AppId $app -OutCsv .\health.csv
Import-Csv .\health.csv | Group-Object Status | Select-Object Count, Name
```

## Coverage

- **Folders and network shares.** The Engine lists the root of the saved folder.
- **ODBC and OLE DB.** The Engine requests database catalog entries. A successful metadata check establishes that the provider returned a named entry. A production read can be verified with a dedicated reload task.
- **REST and custom connectors.** A per-connection profile can test a provider with a known success response. Unconfigured providers appear as `NEEDS_PROBE`.
- **Multi-node sites.** Direct certificate mode checks each named reload node so the CSV can identify a failure specific to one node.

The setup guide includes the API calls, a multi-node example, connector profiles, status definitions, scheduler exit codes, and a procedure for verifying an actual data read. [Setup and API guide](Qlik-connection-health.md)

Request handling and report classifications have been tested against simulated QRS and Engine endpoints. Use a small first run to validate your site's authentication and installed connectors.
