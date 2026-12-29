# Qlik Sense connection health

Check the saved **Data connections** in the Qlik Management Console (QMC) on Qlik Sense Enterprise on Windows. Run interactive checks from a signed-in Chrome tab or use PowerShell for automation. Both list connections through the Qlik Repository Service (QRS), probe them through Qlik Engine, and produce a CSV with the target, connection name, owner, method, status, elapsed time and Qlik error code.

## Quick start

### Use your signed-in Chrome tab

1. [Download the repository ZIP](https://github.com/ignuslabs/qlik-sense-connection-health/archive/refs/heads/main.zip) and extract it, or use a local clone. In Chrome 116 or later, open `chrome://extensions`, enable **Developer mode**, select **Load unpacked**, and choose the [chrome-extension](chrome-extension/) folder containing `manifest.json`.
2. Sign in normally and open your Qlik Hub, QMC or monitoring app. For example, open `https://qs.example.com/qs/hub` and click **Qlik Connection Health** in Chrome's extensions menu. The checker takes the host and virtual proxy prefix from that tab.
3. Choose **Inventory only** to verify access. For live probes, enter your monitoring app GUID and choose **Check connections**. Opening the checker from the monitoring app fills in its GUID automatically. Keep the Qlik tab open, then choose **Download CSV**.

If several rows show `CONTEXT_ERROR`, the panel shows the shared failing step and any QIX error code. For `OpenDoc` codes `1002` or `1009`, Chrome tries to reuse the open app after verifying its GUID. If the error persists, copy the GUID, close the monitoring app tabs, then run the checker from the signed-in Hub with that GUID and filter to one known folder. For `NEEDS_PROBE`, the panel lists the affected connector types. [Qlik app-open errors](https://help.qlik.com/en-US/sense-admin/May2026/Subsystems/DeployAdministerQSE/Content/Sense_DeployAdminister/QSEoW/Administer_QSEoW/Troubleshooting_QSEoW/ServerLogTroubleshoot-Engine-Open-App.htm)

Chrome attaches the tab's first-party session cookies to the HTTPS inventory request and the secure Engine WebSocket. The extension asks for access to the selected tab when clicked. It has no cookie-reading permission. The check runs as the signed-in Qlik user. [Chrome active-tab access](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab) · [Qlik proxy sessions](https://help.qlik.com/en-US/sense-developer/November2025/Subsystems/Platform/Content/Sense_PlatformOverview/Integration/expose-qlik-sense.htm)

### Run from PowerShell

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

Use the Chrome option for interactive form sign-in. PowerShell also accepts an administrator-issued Qlik session at a masked prompt with `-SessionCookieName`. For scheduled jobs, use the Windows or certificate mode described in the guide.
