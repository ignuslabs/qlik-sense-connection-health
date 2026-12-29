#requires -Version 7.2
<#
.SYNOPSIS
Inventories saved Qlik Sense Enterprise on Windows data connections and probes them through Qlik Engine.
.DESCRIPTION
Uses Windows authentication or a supplied Qlik session at a virtual proxy, or a Qlik client
certificate against named nodes. Active probes require an app the identity can open and reload.
See Qlik-connection-health.md for examples, connector profiles and exit codes.
#>
[CmdletBinding(DefaultParameterSetName = 'Proxy')]
param(
    [Parameter(Mandatory, ParameterSetName = 'Proxy')] [uri] $ProxyUrl,
    [Parameter(ParameterSetName = 'Proxy')] [string] $UserAgent = 'Windows QlikConnectionHealth',
    [Parameter(ParameterSetName = 'Proxy')] [ValidateNotNullOrEmpty()] [string] $SessionCookieName,
    [Parameter(Mandatory, ParameterSetName = 'Direct')] [string] $RepositoryHost,
    [Parameter(ParameterSetName = 'Direct')] [string[]] $EngineHost,
    [Parameter(ParameterSetName = 'Direct')] [ValidateRange(1,65535)] [int] $QrsPort = 4242,
    [Parameter(ParameterSetName = 'Direct')] [ValidateRange(1,65535)] [int] $EnginePort = 4747,
    [Parameter(Mandatory, ParameterSetName = 'Direct')] [Security.Cryptography.X509Certificates.X509Certificate2] $ClientCertificate,
    [Parameter(Mandatory, ParameterSetName = 'Direct')] [ValidatePattern('^[^;\x00-\x1f\x7f]+$')] [string] $UserDirectory,
    [Parameter(Mandatory, ParameterSetName = 'Direct')] [ValidatePattern('^[^;\x00-\x1f\x7f]+$')] [string] $UserId,
    [guid] $AppId,
    [switch] $InventoryOnly,
    [string] $NameLike = '*',
    [string] $ProfilePath,
    [ValidateSet('ProfilesOnly','IncludeGet','GetOnly')] [string] $RestMode = 'ProfilesOnly',
    [ValidateRange(1,600)] [int] $TimeoutSec = 30,
    [string] $OutCsv = ('qlik-connections-{0}.csv' -f [datetime]::UtcNow.ToString('yyyyMMdd-HHmmssfff'))
)

$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Utility
$direct = $PSCmdlet.ParameterSetName -eq 'Direct'
$webSession = [Microsoft.PowerShell.Commands.WebRequestSession]::new()

function Set-ProxySessionCookie {
    $secret = Read-Host -Prompt "Session cookie value for $($ProxyUrl.Host) (masked)" -AsSecureString
    $pointer = [IntPtr]::Zero
    try {
        if (!$secret -or !$secret.Length) { throw 'Missing value.' }
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
        $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        if ($value -match '[\s;,\x00-\x1f\x7f]') { throw 'Expected one cookie value.' }
        $path = $ProxyUrl.AbsolutePath.TrimEnd('/') + '/'
        $cookie = [Net.Cookie]::new($SessionCookieName, $value, $path)
        $cookie.Secure = $true
        $cookie.HttpOnly = $true
        $webSession.Cookies.Add([uri]("$qrsBase/"), $cookie)
    } catch {
        throw 'Invalid session cookie. Supply the configured cookie name and one value at the masked prompt.'
    } finally {
        if ($pointer -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
        if ($secret) { $secret.Dispose() }
    }
}

function Get-RestMethod([string] $Definition) {
    if ([string]::IsNullOrWhiteSpace($Definition)) { return '' }
    $body = $Definition.Trim()
    if ($body -match '^CUSTOM\b') {
        if ($body -notmatch '^CUSTOM\s+CONNECT\s+TO\s+(?:"([\s\S]*)"|''([\s\S]*)''|\[([\s\S]*)\])\s*;?$') { return 'UNKNOWN' }
        $body = ([string]($Matches[1] ?? $Matches[2] ?? $Matches[3])).Trim()
    }
    # A quoted value may contain its own semicolons. Only top-level method keys count.
    $pair = [regex]'\G\s*([a-zA-Z][a-zA-Z0-9_. -]*?)\s*=\s*(?:"((?:[^"]|"")*)"|''((?:[^'']|'''')*)''|\{((?:[^}]|}})*)\}|([^;''"\r\n{}]*))\s*(?:;|$)'
    $method = ''
    $offset = 0
    while ($offset -lt $body.Length) {
        $field = $pair.Match($body,$offset)
        if (!$field.Success) { return 'UNKNOWN' }
        $offset += $field.Length
        $key = $field.Groups[1].Value
        if ($key -notin 'provider','method','queryHeaders') { continue }
        $value = ($field.Groups[2..5] | Where-Object Success | Select-Object -First 1).Value.Trim()
        if ($key -eq 'provider' -and $value -notin 'QvRestConnector','QvRestConnector.exe') { return 'UNKNOWN' }
        if ($key -eq 'queryHeaders' -and $value -match 'x-http-method|x-method-override') { return 'UNKNOWN' }
        if ($key -eq 'method') {
            if ($method -or $value -notin 'GET','POST') { return 'UNKNOWN' }
            $method = $value.ToUpperInvariant()
        }
    }
    if (!$method) { return 'UNKNOWN' }
    return $method
}

function Get-Inventory {
    $key = [guid]::NewGuid().ToString('N').Substring(0,16)
    $headers = @{ 'X-Qlik-Xrfkey' = $key; Accept = 'application/json' }
    $request = @{
        Uri = "$qrsBase/qrs/dataconnection/full?xrfkey=$key"
        Headers = $headers
        Method = 'Get'
        TimeoutSec = $TimeoutSec
        WebSession = $webSession
    }
    if ($direct) {
        $headers['X-Qlik-User'] = $identity
        $request.Certificate = $ClientCertificate
        $request.MaximumRedirection = 0
    } else {
        $request.UserAgent = $UserAgent
        if ($SessionCookieName) { $request.MaximumRedirection = 0 } else { $request.UseDefaultCredentials = $true }
    }
    try {
        $reply = Invoke-WebRequest @request
    } catch {
        $status = [int]$_.Exception.Response.StatusCode
        $reason = if ($status) { 'HTTP {0}' -f [int]$status } else { $_.Exception.GetBaseException().GetType().Name }
        if ($status -eq 403) { throw 'QRS inventory returned HTTP 403. Check data-connection read permissions for this account and proxy access.' }
        if ($status -eq 404) { throw 'QRS inventory returned HTTP 404. Check the external virtual proxy prefix and its /qrs/ route.' }
        if (!$direct -and ($status -eq 401 -or ($status -ge 300 -and $status -lt 400))) {
            throw "QRS requires sign-in ($reason). Open the Chrome checker in a signed-in Qlik tab or supply a fresh session for this virtual proxy."
        }
        throw "QRS inventory failed ($reason). Check the URL, identity, certificate trust and repository access."
    }
    $body = $reply.Content
    if ($body -is [byte[]]) { $body = [Text.Encoding]::UTF8.GetString($body) }
    $body = ([string]$body).TrimStart([char]0xFEFF)
    try {
        $items = ConvertFrom-Json -InputObject $body -AsHashtable -NoEnumerate
    } catch {
        $status = [int]$reply.StatusCode
        $mime = ($reply.Headers['Content-Type'] -join ',').Split(';')[0].Trim()
        if ($mime -eq 'text/html' -or $body -match '^\s*<') {
            $finalUri = $reply.BaseResponse.RequestMessage.RequestUri
            $requestedUri = [uri]$request.Uri
            $redirect = if ($finalUri -and ($finalUri.Authority -ne $requestedUri.Authority -or $finalUri.AbsolutePath -ne $requestedUri.AbsolutePath)) { ' after a redirect' } else { '' }
            $hint = if ($direct) { 'Check the direct QRS service route.' } else { 'For form sign-in, open the Chrome checker in the signed-in Qlik tab. Also verify that this proxy routes /qrs/.' }
            throw "QRS returned a web page$redirect (HTTP $status) where inventory JSON was expected. $hint"
        }
        throw "QRS returned invalid inventory JSON (HTTP $status). Check that the proxy routes /qrs/ to the repository service."
    }
    if ($items -isnot [array]) { throw 'QRS returned an unexpected inventory response.' }
    foreach ($item in $items) {
        if (!$item.id -or !$item.name -or !$item.type) { throw 'QRS returned an incomplete connection record.' }
        if ($item.name -notlike $NameLike) { continue }
        $isRest = $item.type -in 'QvRestConnector','QvRestConnector.exe'
        if (!$InventoryOnly -and $RestMode -eq 'GetOnly' -and !$isRest) { continue }
        $owner = if ($item.owner.userId) { '{0}\{1}' -f $item.owner.userDirectory, $item.owner.userId }
        [pscustomobject]@{
            Id = [guid]::Parse($item.id).ToString()
            EngineId = [string]$item.engineObjectId
            Name = [string]$item.name
            Type = [string]$item.type
            Owner = [string]$owner
            RestMethod = if ($isRest -and !$InventoryOnly -and $RestMode -ne 'ProfilesOnly') { Get-RestMethod $item.connectionstring }
        }
    }
}

function Read-Profiles {
    $profiles = @{}
    if (!$ProfilePath) { return $profiles }
    try {
        $entries = Get-Content -LiteralPath $ProfilePath -Raw | ConvertFrom-Json -AsHashtable -NoEnumerate
    } catch { throw 'Could not read the connector profile JSON file.' }
    if ($entries -isnot [array]) { throw 'The connector profile file must contain a JSON array.' }
    foreach ($entry in $entries) {
        if ($entry -isnot [Collections.IDictionary]) { throw 'Expected a connector profile object.' }
        if ($entry.Contains('scope')) {
            if ($entry.scope -cne 'rest-get' -or $entry.Contains('connectionId') -or
                $entry.provider -notin 'QvRestConnector','QvRestConnector.exe' -or $entry.parameters.Count) {
                throw 'A shared REST GET rule requires scope rest-get, a REST provider, empty parameters and no connectionId.'
            }
            $key = 'rest-get'
        } else { $key = [guid]::Parse($entry.connectionId).ToString() }
        if ($profiles.ContainsKey($key)) { throw "Duplicate connector profile for $key." }
        if (!$entry.provider -or $entry.parameters -isnot [array] -or !$entry.Contains('successValue')) {
            throw "Profile $key requires provider, parameters and successValue."
        }
        foreach ($arg in $entry.parameters) {
            if ($arg -isnot [string]) { throw "Profile $key parameters must be strings." }
        }
        $expected = $entry.successValue
        if ($null -eq $expected -or $expected -is [array] -or $expected -is [Collections.IDictionary]) {
            throw "Profile $key requires a scalar successValue."
        }
        if (!$entry.successField -and ($expected -isnot [string] -or [string]::IsNullOrWhiteSpace($expected))) {
            throw "Profile $key requires a nonempty text successValue or a JSON successField."
        }
        $profiles[$key] = $entry
    }
    return $profiles
}

# QIX sends notifications on the same socket as RPC replies. Read complete UTF-8 messages
# and wait for the ID of the current call, with a single deadline for the entire exchange.
function Invoke-Qix($Context, [int] $Handle, [string] $Method, [hashtable] $Arguments) {
    $Context.Sequence++
    $payload = @{ jsonrpc = '2.0'; id = $Context.Sequence; handle = $Handle; method = $Method; params = $Arguments }
    $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $payload -Depth 12 -Compress))
    $segment = [ArraySegment[byte]]::new($bytes)
    $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds($TimeoutSec))
    try {
        $socket = $Context.Socket
        [void]$socket.SendAsync($segment, [Net.WebSockets.WebSocketMessageType]::Text, $true, $deadline.Token).GetAwaiter().GetResult()
        $buffer = [byte[]]::new(16384)
        $incoming = [ArraySegment[byte]]::new($buffer)
        while ($true) {
            $message = [IO.MemoryStream]::new()
            try {
                do {
                    $part = $socket.ReceiveAsync($incoming, $deadline.Token).GetAwaiter().GetResult()
                    if ($part.MessageType -ne [Net.WebSockets.WebSocketMessageType]::Text) {
                        throw [IO.IOException]::new('Engine session closed or returned a non-text message.')
                    }
                    if ($message.Length + $part.Count -gt 64MB) { throw [IO.InvalidDataException]::new('Engine reply exceeds 64 MiB.') }
                    $message.Write($buffer, 0, $part.Count)
                } until ($part.EndOfMessage)
                $json = [Text.Encoding]::UTF8.GetString($message.GetBuffer(), 0, [int]$message.Length)
                $reply = ConvertFrom-Json -InputObject $json -AsHashtable
            } finally { $message.Dispose() }
            if ($reply.id -ne $Context.Sequence) { continue }
            if ($reply.error) {
                $exception = [InvalidOperationException]::new("QIX rejected $Method.")
                $exception.Data['QixCode'] = [int]$reply.error.code
                throw $exception
            }
            if ($reply.result -isnot [Collections.IDictionary]) { throw [IO.InvalidDataException]::new('Missing QIX result.') }
            return $reply.result
        }
    } catch {
        if ($deadline.IsCancellationRequested) { throw [TimeoutException]::new("Deadline exceeded for $Method.") }
        throw
    } finally { $deadline.Dispose() }
}

function Open-MonitoringApp($Context) {
    try {
        $opened = Invoke-Qix $Context -1 'OpenDoc' @{ qDocName = $AppId.ToString(); qNoData = $true }
        $handle = [int]$opened.qReturn.qHandle
        if ($handle -le 0) { throw [IO.InvalidDataException]::new('Missing document handle.') }
        return $handle
    } catch {
        $openFailure = $_.Exception.GetBaseException()
        if ($openFailure.Data['QixCode'] -notin 1002,1009) { throw }
        # A socket can share an existing Engine session. Confirm which app is already open.
        try {
            $active = Invoke-Qix $Context -1 'GetActiveDoc' @{}
            $handle = [int]$active.qReturn.qHandle
            if ($handle -gt 0) {
                $layout = Invoke-Qix $Context $handle 'GetAppLayout' @{}
                $activeId = ([string]$layout.qLayout.qFileName).Trim('{}')
                if ($activeId -eq $AppId.ToString()) { return $handle }
            }
        } catch {
            # Keep the initial OpenDoc code when there is no usable active document.
        }
        throw $openFailure
    }
}

function Open-EngineContext([uri] $Address) {
    $socket = [Net.WebSockets.ClientWebSocket]::new()
    $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds($TimeoutSec))
    $stage = 'WebSocket handshake'
    try {
        if ($direct) {
            [void]$socket.Options.ClientCertificates.Add($ClientCertificate)
            $socket.Options.SetRequestHeader('X-Qlik-User', $identity)
        } else {
            $socket.Options.Cookies = $webSession.Cookies
            $socket.Options.UseDefaultCredentials = !$SessionCookieName
            $socket.Options.SetRequestHeader('User-Agent', $UserAgent)
        }
        [void]$socket.ConnectAsync($Address, $deadline.Token).GetAwaiter().GetResult()
        $context = @{ Socket = $socket; Sequence = 0; Handle = 0; ById = @{}; NameCounts = @{} }
        $stage = 'OpenDoc'
        $context.Handle = Open-MonitoringApp $context
        $stage = 'GetConnections'
        $visible = Invoke-Qix $context $context.Handle 'GetConnections' @{}
        if ($visible.qConnections -isnot [array]) { throw [IO.InvalidDataException]::new('Missing Engine connection list.') }
        foreach ($entry in $visible.qConnections) {
            if ($entry.qName) { $context.NameCounts[$entry.qName]++ }
            if (!$entry.qId) { continue }
            $key = ([string]$entry.qId).Trim('{}')
            if ($context.ById.ContainsKey($key)) { throw [IO.InvalidDataException]::new('Duplicate Engine connection ID.') }
            $context.ById[$key] = @{
                Id = $entry.qId; Name = $entry.qName; Type = $entry.qType
                RestMethod = if ($RestMode -ne 'ProfilesOnly' -and $entry.qType -in 'QvRestConnector','QvRestConnector.exe') {
                    Get-RestMethod $entry.qConnectionString
                }
            }
        }
        return $context
    } catch {
        $_.Exception.GetBaseException().Data['QixStage'] = $stage
        $socket.Dispose()
        throw
    } finally { $deadline.Dispose() }
}

function Get-ProbeMethod($Connection, $Profile, [bool] $NativeRest) {
    if ($Profile -or $NativeRest) { return 'SendGenericCommandToCustomConnector' }
    if ($Connection.Type -eq 'folder' -and $Connection.Name -ne 'AttachedFiles') { return 'GetFolderItemsForConnection' }
    if ($Connection.Type -in 'ODBC','OLEDB','QvOdbcConnectorPackage.exe') { return 'GetDatabases' }
    return ''
}

function Test-ConnectorResult($Result, $Profile) {
    if ($Result.qResult -isnot [string]) { return $false }
    if (!$Profile.successField) { return $Result.qResult -ceq $Profile.successValue }
    try { $body = ConvertFrom-Json -InputObject $Result.qResult -AsHashtable -ErrorAction Stop } catch { return $false }
    if ($body -isnot [Collections.IDictionary] -or !$body.Contains($Profile.successField)) { return $false }
    # Compare JSON values so a string such as "false" cannot satisfy a Boolean success flag.
    $actual = ConvertTo-Json -InputObject $body[$Profile.successField] -Compress
    $expected = ConvertTo-Json -InputObject $Profile.successValue -Compress
    return $actual -ceq $expected
}

function Get-NativeRestVerdict($Raw) {
    if ($Raw -isnot [string]) { return $null }
    if ($Raw -cmatch '^\s*(true|false)\s*$') { return $Matches[1] -ceq 'true' }
    if ($Raw -cmatch '^\s*\{\s*"(?:success|qSuccess)"\s*:\s*(true|false)\s*\}\s*$') {
        return $Matches[1] -ceq 'true'
    }
    return $null
}

function Get-RestReplyHint($Raw) {
    if ($Raw -isnot [string] -or $Raw.Length -gt 4096) { return '' }
    $statusWord = '^(ok|success|successful|failed|failure|error|connected|disconnected|true|false|qvx_ok|qvx_connect_error)$'
    if ($Raw -match $statusWord) { return ' Observed the text ' + (ConvertTo-Json $Raw -Compress) + '.' }
    try { $body = ConvertFrom-Json -InputObject $Raw -AsHashtable -NoEnumerate } catch { return '' }
    if ($body -isnot [Collections.IDictionary]) { return '' }
    $indicators = foreach ($key in 'success','qSuccess','status','qStatus','qMessage','result','qResult') {
        $value = $body[$key]
        if ($value -is [bool] -or ($value -is [string] -and $value -match $statusWord)) {
            $key + '=' + (ConvertTo-Json -InputObject $value -Compress)
        }
    }
    if ($indicators) { return ' Observed ' + ($indicators -join ', ') + '.' }
    return ''
}

function Test-OneConnection($Connection, $Route) {
    $nativeRest = $RestMode -ne 'ProfilesOnly' -and $Connection.Type -in 'QvRestConnector','QvRestConnector.exe'
    $profile = $profiles[$Connection.Id]
    if ($nativeRest -and !$profile) { $profile = $profiles['rest-get'] }
    $row = [pscustomobject][ordered]@{
        CheckedUtc = [datetime]::UtcNow.ToString('o'); Target = $Route.Label
        ConnectionId = $Connection.Id; Name = $Connection.Name; Type = $Connection.Type; Owner = $Connection.Owner
        Probe = ''; Status = ''; ElapsedMs = $null; QixCode = $null; Detail = ''
    }
    if ($InventoryOnly) { $row.Status = 'INVENTORY_ONLY'; return $row }
    $row.Probe = Get-ProbeMethod $Connection $profile $nativeRest
    if ($nativeRest -and $Connection.RestMethod -eq 'POST') {
        $row.Status = 'REST_SKIPPED'; $row.Detail = 'The saved method is POST. No REST request was sent.'
        return $row
    }
    if (!$row.Probe) {
        $row.Status = 'NEEDS_PROBE'
        $row.Detail = if ($Connection.Type -in 'QvRestConnector','QvRestConnector.exe') {
            'Use -RestMode GetOnly to test saved REST GET connections.'
        } elseif ($Connection.Name -eq 'AttachedFiles' -and $Connection.Type -eq 'folder') {
            'Attachment access depends on the consuming app.'
        } else { 'Configure a connector-specific read-only check.' }
        return $row
    }
    if (!$Route.Context -and !$Route.Blocked) {
        try { $Route.Context = Open-EngineContext $Route.Address } catch {
            $cause = $_.Exception.GetBaseException()
            $stage = $cause.Data['QixStage']
            $Route.SetupCode = $cause.Data['QixCode']
            $reason = if ($null -ne $Route.SetupCode) { 'QIX {0}' -f $Route.SetupCode } else { $cause.GetType().Name }
            $hint = if ($stage -eq 'OpenDoc' -and $Route.SetupCode -in 1002,1009) {
                'Qlik reports the app is already open. Close its tabs and retry with the monitoring app GUID.'
            } elseif ($stage -eq 'OpenDoc' -and $Route.SetupCode -eq 1003) {
                'Qlik could not find the app. Use the GUID immediately after /sense/app/ on this site.'
            } elseif ($stage -eq 'OpenDoc' -and $Route.SetupCode -in 5,403,4000) {
                'Verify the monitoring identity can open this app on this site.'
            } elseif ($stage -eq 'GetConnections' -and $Route.SetupCode -in 5,403,4000) {
                'Verify the monitoring identity has reload permission on this app.'
            } elseif ($stage -eq 'WebSocket handshake') {
                'Check the target WebSocket route, TLS and authentication.'
            } else { 'Check the Engine log at the UTC time in the CSV.' }
            $Route.Blocked = '{0} failed ({1}). {2}' -f $stage,$reason,$hint
        }
    }
    if ($Route.Blocked) {
        $row.Status = 'CONTEXT_ERROR'; $row.Detail = $Route.Blocked; $row.QixCode = $Route.SetupCode
        return $row
    }
    $context = $Route.Context
    $entry = $context.ById[$Connection.EngineId.Trim('{}')]
    if (!$entry) { $entry = $context.ById[$Connection.Id] }
    if (!$entry) {
        $row.Status = 'NO_ENGINE_MATCH'; $row.Detail = 'No matching Engine connection ID for this app and user. The selected probe was not sent.'
        return $row
    }
    $custom = $row.Probe -eq 'SendGenericCommandToCustomConnector'
    if ($entry.Type -ne $Connection.Type -or ($profile -and $profile.provider -ne $entry.Type) -or
        ($custom -and (!$entry.Name -or $entry.Name -cne $Connection.Name -or $context.NameCounts[$Connection.Name] -ne 1))) {
        $row.Status = 'CONTEXT_MISMATCH'; $row.Detail = 'Repository, Engine or connector profile metadata differs. Refresh the inventory and check the mapping.'
        return $row
    }
    if ($nativeRest) {
        $methods = @(@($Connection.RestMethod,$entry.RestMethod) | Where-Object { $_ })
        if (!$methods.Count -or @($methods -ne 'GET').Count) {
            $row.Status = 'REST_SKIPPED'
            $row.Detail = if ('POST' -in $methods) { 'The saved method is POST. No REST request was sent.' }
                else { 'Could not verify a saved GET method. No REST request was sent.' }
            return $row
        }
        if ($profile.parameters.Count) {
            $row.Status = 'REST_SKIPPED'; $row.Detail = 'This profile supplies custom parameters. Use ProfilesOnly for an individually verified profile.'
            return $row
        }
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    try {
        if ($custom) {
            $arguments = @{
                qProvider = $entry.Type; qCommand = 'JsonRequest'; qMethod = 'testConnection'
                qParameters = $profile.parameters ?? @()
                qAppendConnection = $entry.Name
            }
            $result = Invoke-Qix $context $context.Handle $row.Probe $arguments
            if (!$profile) {
                $verdict = Get-NativeRestVerdict $result.qResult
                if ($null -eq $verdict) {
                    $row.Status = 'REST_UNCONFIRMED'
                    $row.Detail = 'REST testConnection replied without a recognized boolean verdict.' + (Get-RestReplyHint $result.qResult) +
                        ' Compare the reply from a known-good GET with a known failure and configure a shared REST GET response profile.'
                } elseif ($verdict) {
                    $row.Status = 'CONNECTOR_OK'; $row.Detail = 'REST testConnection returned an explicit true verdict.'
                } else {
                    $row.Status = 'PROBE_ERROR'; $row.Detail = 'REST testConnection returned an explicit false verdict.'
                }
            } elseif (Test-ConnectorResult $result $profile) {
                $row.Status = 'CONNECTOR_OK'; $row.Detail = 'Connector returned the configured success value.'
            } else {
                $row.Status = 'CHECK_NOT_CONFIRMED'; $row.Detail = 'Connector response did not match the configured success value.'
            }
        } else {
            $arguments = @{ qConnectionId = $entry.Id }
            $field = 'qDatabases'
            if ($row.Probe -eq 'GetFolderItemsForConnection') { $field = 'qFolderItems' }
            $result = Invoke-Qix $context $context.Handle $row.Probe $arguments
            $items = $result[$field]
            if ($items -isnot [array]) {
                $row.Status = 'UNEXPECTED_REPLY'; $row.Detail = 'Expected a metadata list from the Engine.'
            } elseif ($items.Count -eq 0) {
                $row.Status = 'EMPTY_RESULT'; $row.Detail = 'No visible items. An empty source or a provider without catalog support is possible.'
            } elseif (!($items | Where-Object { ![string]::IsNullOrWhiteSpace($_.qName) } | Select-Object -First 1)) {
                $row.Status = 'UNEXPECTED_REPLY'; $row.Detail = 'The metadata list contained no named entries.'
            } else {
                $row.Status = 'METADATA_OK'; $row.Detail = 'Engine returned metadata ({0} entries).' -f $items.Count
            }
        }
    } catch {
        $cause = $_.Exception.GetBaseException()
        if ($cause.Data.Contains('QixCode')) {
            $row.QixCode = $cause.Data['QixCode']
            $row.Status = 'PROBE_ERROR'; $row.Detail = 'Engine or provider rejected the probe. Check the Engine and connector logs at this time.'
            if ($row.QixCode -in 5,401,403,3000,4000) { $row.Status = 'ACCESS_DENIED'; $row.Detail = 'Access denied during the probe. Check the Qlik and source identities.' }
            if ($row.QixCode -eq 2005) { $row.Detail = 'Qlik reports missing connection credentials.' }
            if ($row.QixCode -eq 4) { $row.Detail = 'Qlik reports an invalid path. For a folder, check the saved path from the Engine node.' }
            if ($row.QixCode -eq 1008) { $row.Detail = 'Qlik failed to connect to the app during this probe. Retry this connection alone and check the Engine log at the CSV time.' }
        } else {
            $row.Status = 'SESSION_ERROR'; $row.Detail = 'The Engine exchange failed. The next probe opens a new session.'
            if ($cause -is [TimeoutException] -or $cause -is [OperationCanceledException]) { $row.Status = 'TIMEOUT'; $row.Detail = 'The probe exceeded the client deadline.' }
            $context.Socket.Dispose()
            $Route.Context = $null
        }
    } finally { $row.ElapsedMs = $timer.ElapsedMilliseconds }
    return $row
}

function Save-Report($Rows) {
    $path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutCsv)
    $directory = [IO.Path]::GetDirectoryName($path)
    $temp = [IO.Path]::Combine($directory, [IO.Path]::GetRandomFileName())
    try {
        foreach ($row in $Rows) {
            foreach ($column in 'Name','Type','Owner') {
                if ($row.$column -match '^\s*[=+@-]|^[\t\r\n]') { $row.$column = "'" + $row.$column }
            }
        }
        $Rows | Export-Csv -LiteralPath $temp -Encoding utf8BOM
        [IO.File]::Move($temp, $path, $true)
    } finally { if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) } }
    Write-Host "CSV saved to $path"
}

try {
    if (!$InventoryOnly -and (!$AppId -or $AppId -eq [guid]::Empty)) { throw 'Supply -AppId for active probes or use -InventoryOnly.' }
    $targets = @()
    if ($direct) {
        if (!$ClientCertificate.HasPrivateKey) { throw 'The Qlik client certificate must have an accessible private key.' }
        if (!$EngineHost) { $EngineHost = @($RepositoryHost) }
        foreach ($node in @($RepositoryHost) + $EngineHost) {
            if ([uri]::CheckHostName($node) -eq [UriHostNameType]::Unknown) { throw 'Direct mode expects host names without a scheme, port or path.' }
        }
        $identity = 'UserDirectory={0}; UserId={1}' -f $UserDirectory,$UserId
        $qrsBase = [UriBuilder]::new('https', $RepositoryHost, $QrsPort).Uri.GetLeftPart([UriPartial]::Authority)
        foreach ($node in ($EngineHost | Select-Object -Unique)) {
            $address = [UriBuilder]::new('wss', $node, $EnginePort, ('/app/{0}' -f $AppId)).Uri
            $targets += @{ Label = $node; Address = $address; Context = $null; Blocked = $null }
        }
    } else {
        if (!$ProxyUrl.IsAbsoluteUri -or $ProxyUrl.Scheme -ne 'https' -or $ProxyUrl.UserInfo -or $ProxyUrl.Query -or $ProxyUrl.Fragment) {
            throw 'Use an HTTPS proxy base URL with an optional virtual proxy prefix.'
        }
        $qrsBase = $ProxyUrl.AbsoluteUri.TrimEnd('/')
        if ($SessionCookieName) { Set-ProxySessionCookie }
        $builder = [UriBuilder]::new("$qrsBase/app/$AppId")
        $builder.Scheme = 'wss'
        $targets += @{ Label = "proxy $qrsBase"; Address = $builder.Uri; Context = $null; Blocked = $null }
    }
    if ($InventoryOnly) { $targets = @(@{ Label = "repository $qrsBase"; Context = $null }) }
    $profiles = Read-Profiles
    $inventory = @(Get-Inventory | Sort-Object Name,Id)
    if (!$inventory.Count -and !$InventoryOnly -and $RestMode -eq 'GetOnly') { throw 'No visible Qlik REST connections matched -NameLike.' }
    if (!$inventory.Count) { throw 'No visible QRS connections matched. Check the identity, security rules and -NameLike.' }
    $rows = [Collections.Generic.List[object]]::new()
    foreach ($route in $targets) {
        try {
            foreach ($connection in $inventory) { $rows.Add((Test-OneConnection $connection $route)) }
        } finally {
            if ($route.Context) {
                $socket = $route.Context.Socket
                $deadline = [Threading.CancellationTokenSource]::new([TimeSpan]::FromSeconds(2))
                try {
                    if ($socket.State -eq [Net.WebSockets.WebSocketState]::Open) {
                        [void]$socket.CloseOutputAsync([Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'Checks complete', $deadline.Token).GetAwaiter().GetResult()
                    }
                } catch {
                    # All probe replies for this route have already been collected.
                } finally {
                    $socket.Dispose()
                    $deadline.Dispose()
                }
            }
        }
    }
    Save-Report $rows
    foreach ($group in ($rows | Group-Object Status | Sort-Object Name)) { Write-Host ('{0,5}  {1}' -f $group.Count,$group.Name) }
    if (@($rows | Where-Object { $_.Status -in 'PROBE_ERROR','ACCESS_DENIED','CHECK_NOT_CONFIRMED' }).Count) { exit 1 }
    if (@($rows | Where-Object { $_.Status -notin 'METADATA_OK','CONNECTOR_OK','INVENTORY_ONLY' }).Count) { exit 2 }
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 2
}
