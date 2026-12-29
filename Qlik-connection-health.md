# Bulk data connection checks for Qlik Sense Enterprise on Windows

Use the Qlik Repository Service (QRS) to discover the saved data connections shown in QMC. Then ask the Qlik Engine on each relevant reload node to use those connections. The published QRS data-connection routes cover configuration and permissions. The Engine can open a folder or ask a database provider for its catalog using the saved connection ID. [QRS data-connection routes](https://help.qlik.com/en-US/sense-developer/May2026/APIs/repositoryserviceapi/index.html?page=1182) · [Qlik Engine folder example](https://help.qlik.com/en-US/sense-developer/May2025/Subsystems/EngineAPI/Content/Sense_EngineAPI/CreatingAppLoadingData/ViewDataToLoad/list-items-in-directory.htm) · [Database catalog method](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-doc-getdatabases.htm)

## Browser sessions and form sign-in

If the Qlik site displays a username and password form, sign in normally in Chrome and launch **Qlik Connection Health** from that same Hub, QMC or app tab. The browser sends its existing session on both the QRS request and the Engine WebSocket. A site at `https://qs.example.com/qs/hub` uses `/qs/qrs/dataconnection/full` and `/qs/app/<app-guid>` on the same host. The browser option supports folder and database metadata probes, the same optional JSON connector profiles as PowerShell, and CSV download. It reports the virtual proxy route. Use direct certificate mode for individual reload nodes. [Chrome setup](https://github.com/ignuslabs/qlik-sense-connection-health#use-your-signed-in-chrome-tab) · [Qlik sessions](https://help.qlik.com/en-US/sense-developer/November2025/Subsystems/Platform/Content/Sense_PlatformOverview/Integration/expose-qlik-sense.htm)

In PowerShell, an HTTP 200 containing HTML can be the sign-in form or a front-end page served on the API route. Sign in at the same virtual proxy and try **Inventory only** in the Chrome checker. If Chrome also gets HTML, check the reverse proxy's upstream mapping for `/qs/qrs/`. An HTTP 403 points to access controls. If inventory works but the WebSocket handshake fails, check `/qs/app/`, WebSocket upgrades and session routing.

For a PowerShell client that already has a valid Qlik session value, supply its exact cookie name and enter the value at the masked local prompt. The example uses `X-Qlik-Session`. Each virtual proxy can configure its own name. The script supplies the cookie through an in-memory cookie container scoped to HTTPS and the selected host and prefix. It shares that container with the Engine WebSocket. Session expiry and site policy still apply. [Qlik virtual proxy settings](https://help.qlik.com/en-US/sense-admin/November2026/Subsystems/DeployAdministerQSE/Content/Sense_DeployAdminister/QSEoW/Administer_QSEoW/Managing_QSEoW/virtual-proxies-overview.htm)

```powershell
.\Test-QlikDataConnections.ps1 -ProxyUrl 'https://qs.example.com/qs' -SessionCookieName 'X-Qlik-Session' -InventoryOnly
```

## Run the checker

Use `Test-QlikDataConnections.ps1` in PowerShell 7.2 or later. On Windows, the quickest first run uses your current Windows identity against a virtual proxy configured for Windows authentication. Supply the base URL you use for QMC, including any virtual proxy prefix, and omit the trailing `/qmc`. The inventory lists each visible connection's ID, name, type and owner. Compare its count and types with the QMC view you intend to monitor. [QRS authentication and proxy routing](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/RepositoryServiceAPI/Content/Sense_RepositoryServiceAPI/RepositoryServiceAPI-Getting-Started.htm)

```powershell
$site = 'https://sense.example.com'
.\Test-QlikDataConnections.ps1 -ProxyUrl $site -InventoryOnly -OutCsv .\inventory.csv
Import-Csv .\inventory.csv | Group-Object Type | Select-Object Count, Name
```

For active checks, use a small monitoring app in the same site. Copy its GUID from the hub's app URL. The monitoring identity needs access to open the app, the app's `reload` permission for the Engine methods, and read access to the intended connections. Qlik security rules determine visibility. The checker opens the app with `qNoData=true`. [OpenDoc](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-global-opendoc.htm) · [GetConnections and its required permission](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-doc-getconnections.htm) · [Data connection visibility](https://help.qlik.com/en-US/sense-admin/November2026/Subsystems/DeployAdministerQSE/Content/Sense_DeployAdminister/QSEoW/Administer_QSEoW/Managing_QSEoW/manage-data-connections-and-extensions.htm)

```powershell
$app = '11111111-1111-4111-8111-111111111111'   # Replace with the monitoring app GUID.
.\Test-QlikDataConnections.ps1 -ProxyUrl $site -AppId $app -OutCsv .\health.csv
Import-Csv .\health.csv | Where-Object Status -notin 'METADATA_OK','CONNECTOR_OK' |
    Format-Table Target, Name, Type, Status, QixCode -AutoSize
```

Use `-NameLike 'Finance*'` to pilot a subset. A proxy run reports the proxy route. For node-by-node coverage, use the direct mode below with the DNS name of every Engine that can run the reloads. This matters when one node lacks a driver, has a different DSN or cannot access a network share. The Qlik identity governs visibility. The source identity can also depend on the Engine service account, stored credentials or SSO. [Engine connections and multi-node routing](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineAPI/Content/Sense_EngineAPI/GettingStarted/connecting-to-engine-api.htm) · [ODBC credentials and DSNs](https://help.qlik.com/en-US/sense/May2026/Subsystems/Hub/Content/Sense_Hub/DataSource/ODBC.htm)

```powershell
$thumbprint = 'REPLACE_WITH_THE_QLIK_CLIENT_CERTIFICATE_THUMBPRINT'
$direct = @{
    RepositoryHost    = 'central.example.com'
    EngineHost        = @('reload01.example.com', 'reload02.example.com')
    ClientCertificate = Get-Item "Cert:\CurrentUser\My\$thumbprint"
    UserDirectory     = 'CORP'
    UserId            = 'svc_qlik_monitor'
    AppId             = $app
    OutCsv            = '.\health-by-node.csv'
}
.\Test-QlikDataConnections.ps1 @direct
```

Direct mode uses a Qlik client certificate with its private key, a trusted server certificate chain, HTTPS on QRS port 4242 and WSS on Engine port 4747 by default. The script supplies `X-Qlik-User` for the named account on both connections. Protect the client key on the monitoring host because it can assert a Qlik identity. Virtual proxy mode typically uses port 443 and reuses the authenticated proxy session for the WebSocket. [Qlik certificate authentication](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/RepositoryServiceAPI/Content/Sense_RepositoryServiceAPI/RepositoryServiceAPI-Example-Connect-DotNet-Certificates.htm) · [Engine authentication](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineAPI/Content/Sense_EngineAPI/GettingStarted/connecting-to-engine-api.htm)

## API calls and what they establish

| Call | Use |
| --- | --- |
| `GET /qrs/dataconnection/full` | List visible saved definitions with owner and type. `GET /qrs/dataconnection/{id}` retrieves one definition. QRS requests require the same 16 alphanumeric characters in the `xrfkey` query parameter and the `X-Qlik-Xrfkey` header. [Inventory](https://help.qlik.com/en-US/sense-developer/May2026/APIs/repositoryserviceapi/index.html?page=1182) · [Single connection](https://help.qlik.com/en-US/sense-developer/May2026/APIs/repositoryserviceapi/index.html?page=547) · [Xrfkey](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/RepositoryServiceAPI/Content/Sense_RepositoryServiceAPI/RepositoryServiceAPI-Connect-API-Using-Xrfkey-Headers.htm) |
| `Global.OpenDoc` → `Doc.GetConnections` | Open the app on a WebSocket and obtain the Engine-visible connection IDs. The checker matches QRS `engineObjectId` or `id` to the returned `qId`. It sends subsequent calls on the document handle returned by `OpenDoc`. [OpenDoc](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-global-opendoc.htm) · [GetConnections](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-doc-getconnections.htm) |
| `Doc.GetFolderItemsForConnection({qConnectionId})` | Enumerate the root of a saved folder from the Engine. `qRelativePath` can select a subfolder. A returned item establishes that the Engine could list it. Opening a particular file requires an additional read. [Folder method](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-doc-getfolderitemsforconnection.htm) |
| `Doc.GetDatabases({qConnectionId})` | Request catalog metadata. The checker tries native ODBC, OLE DB and `QvOdbcConnectorPackage.exe`. Some providers expose no catalog. For a specific schema or table, `GetDatabaseTableFields` can request its column metadata. [Database catalog](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-doc-getdatabases.htm) · [Table fields](https://help.qlik.com/en-US/sense-developer/May2026/Subsystems/EngineJSONAPI/Content/service-doc-getdatabasetablefields.htm) |
| `Doc.SendGenericCommandToCustomConnector` | The provider defines its available methods and reply. A profile can enable a verified `JsonRequest` / `testConnection` for one saved connection. [Windows Engine method](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-doc-sendgenericcommandtocustomconnector.htm) · [Qlik Community REST connector example](https://community.qlik.com/discussion/2152013/how-can-i-use-the-qlik-sense-engine-api-to-send-a-post-request-specifically-for-the-sendgenericcommandtocustomconnector-operation-within-the-custom) |

`GET /qrs/about/api/description` lists the QRS routes available on your installed build. Two other calls answer narrower questions. `GET /engine/healthcheck/` reports the Engine service's status and resource usage. `Global.IsValidConnectionString` validates a supplied connection definition. [Installed QRS routes](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/RepositoryServiceAPI/Content/Sense_RepositoryServiceAPI/RepositoryServiceAPI-About-Get-Description.htm) · [Engine health](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineAPI/Content/Sense_EngineAPI/GettingSystemInformation/HealthCheckStatus.htm) · [Connection string validation](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/EngineJSONAPI/Content/service-global-isvalidconnectionstring.htm)

## REST, SaaS and custom connectors

The default sweep reports `NEEDS_PROBE` for an unconfigured provider, a web-file connection, or the app-specific `AttachedFiles` connection. For a custom connector, confirm the installed version's **Test connection** method, its nonsecret parameters, and its success reply on a known-good and a known-failing test connection. Check the configured operation before enabling it across the site. A saved REST connection can issue an HTTP POST. [REST connector configuration and test behavior](https://help.qlik.com/en-US/connectors/Subsystems/REST_connector_help/Content/Connectors_REST/Create-REST-connection/Create-REST-connection.htm)

For a provider whose confirmed `qResult` contains the JSON object `{"success":true}`, a profile would look like this. The success field and value below illustrate the file format. Substitute the actual contract for your connector and the QRS ID from the inventory.

```json
[
  {
    "connectionId": "22222222-2222-4222-8222-222222222222",
    "provider": "QvRestConnector.exe",
    "parameters": [],
    "successField": "success",
    "successValue": true
  }
]
```

Pass the file with `-ProfilePath .\profiles.json`. The checker supplies the matched Engine connection name in `qAppendConnection`. It checks the selected top-level JSON field and its value type. For a provider with a plain-text success reply, omit `successField` and set `successValue` to the exact success text. A response with a different value is reported as `CHECK_NOT_CONFIRMED`. Providers that require a different command or fresh interactive sign-in need a dedicated check.

## Interpreting the CSV

| Status | What it tells you |
| --- | --- |
| `METADATA_OK` / `CONNECTOR_OK` | The Engine returned at least one named catalog or folder entry, or the configured connector success condition matched. The result applies to the reported target, identity and operation. |
| `EMPTY_RESULT` / `UNEXPECTED_REPLY` | The probe returned no visible entries or an unexpected response shape. A healthy empty directory and a database without catalog support are both possible. |
| `NO_ENGINE_MATCH` / `CONTEXT_MISMATCH` | QRS returned the connection. The Engine visibility, IDs, type or configured provider did not line up. Check the monitoring identity's hub access rules and the saved definition. |
| `ACCESS_DENIED` / `PROBE_ERROR` / `CHECK_NOT_CONFIRMED` | Inspect the QIX code, node and UTC time in the Engine or connector logs. Check source credentials, catalog permissions and the driver on that node. |
| `TIMEOUT` / `SESSION_ERROR` / `CONTEXT_ERROR` | The client deadline expired, the WebSocket failed, or the checker could not establish the app context. A failed app context can affect many rows at once. |
| `NEEDS_PROBE` / `INVENTORY_ONLY` | The connection was inventoried. An active check is still needed. |

The sweep runs serially. The default per-call deadline is 30 seconds (`-TimeoutSec`). After a transport failure it opens a fresh session for the next eligible connection. The report includes UTC time, target, QRS ID, name, type, owner, method, elapsed probe time and numeric QIX error where available. Connection strings, credentials, file names, database names and raw provider replies are excluded.

For Windows Task Scheduler, exit code `0` means all selected probes passed or inventory-only completed. Code `1` means at least one probe returned an error, access denial or unmatched connector success value. Code `2` means incomplete coverage, setup failure or no matches. Code `1` takes precedence when both conditions occur. Use a dated output path or keep the default timestamped filename so an older CSV cannot be mistaken for today's run.

## When a successful production read matters

For a critical connection, a small scheduled Qlik app can read one known row, a marker file on the actual share, or a read-only API resource through the saved connection. Have the app verify the expected value and fail the reload if it is missing. This also exercises the scheduler's runtime identity and node placement. A catalog listing alone establishes a lower level of access. [Using saved connections in load scripts](https://help.qlik.com/en-US/sense/May2025/Subsystems/Hub/Content/Sense_Hub/LoadData/connect-data-sources-data-load-editor.htm)

For an existing dedicated test task, `POST /qrs/task/{taskId}/start/synchronous` returns a session ID when the task starts. An all-zero ID means it did not start. Read the outcome with `GET /qrs/executionresult?filter=ExecutionId eq {sessionId}` after execution. Retries can produce multiple results for the same session, so check the final attempt, execution node and time. The included checker uses the Engine probes above. [QRS task start, polling and execution results](https://help.qlik.com/en-US/sense-developer/November2026/Subsystems/RepositoryServiceAPI/Content/Sense_RepositoryServiceAPI/RepositoryServiceAPI-Task-Start-Task.htm)

**Verification.** The PowerShell request handling and CSV classifications were exercised against simulated QRS and Engine responses. In Chrome for Testing, a form issued a Secure, HttpOnly cookie scoped to the test virtual proxy. Both the HTTPS inventory request and the Engine WebSocket received the session, and the extension exported the resulting CSV. Site-specific authentication, security rules and connector behavior require a run on your deployment.
