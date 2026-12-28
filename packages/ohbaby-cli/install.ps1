# ohbaby-prepare-v1
# Run in a child scope so Invoke-Expression leaves the caller's preferences alone.
& {
    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $false
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    $nodeVersion = '24.22.3'
    $firstPackagedVersion = '0.1.28'
    $cliEntry = 'node_modules\ohbaby-cli\dist\bin.js'
    $versionPattern = '^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?\z'
    $utf8NoBom = [Text.UTF8Encoding]::new($false)
    $newline = [Environment]::NewLine

    function Get-PathAttributes([string]$Path) {
        try { [IO.File]::GetAttributes($Path) }
        catch [IO.FileNotFoundException] { $null }
        catch [IO.DirectoryNotFoundException] { $null }
    }

    function Read-TextIfPresent([string]$Path) {
        try { [IO.File]::ReadAllText($Path) }
        catch [IO.FileNotFoundException] { $null }
        catch [IO.DirectoryNotFoundException] { $null }
    }

    function Read-VersionPointer([string]$Path, [string]$Pattern = $versionPattern) {
        $value = Read-TextIfPresent $Path
        if ($null -eq $value) { return $null }
        $value = $value.TrimEnd([char]13, [char]10)
        if ($value -cnotmatch $Pattern) { throw "Invalid version in $Path." }
        return $value
    }

    function Write-AtomicText([string]$Path, [string]$Value) {
        $temp = "$Path.tmp"
        try {
            [IO.File]::WriteAllText($temp, $Value, $utf8NoBom)
            if ($null -eq (Get-PathAttributes $Path)) {
                [IO.File]::Move($temp, $Path)
            } else {
                [IO.File]::Replace($temp, $Path, [NullString]::Value)
            }
        } finally {
            [IO.File]::Delete($temp)
        }
    }

    function Test-ProcessPresent([int]$ProcessId) {
        try {
            Get-Process -Id $ProcessId -ErrorAction Stop | Out-Null
            return $true
        } catch {
            if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId,*') { return $false }
            throw
        }
    }

    function Test-JsonNumber($Value) {
        return ($Value -is [int] -or $Value -is [long] -or $Value -is [double])
    }

    # Lists a digest of every record that exists. Comparing two results shows that
    # a service started, stopped or wrote its report in between.
    function Get-DaemonSnapshot([string]$ConfigHome) {
        $serverDir = Join-Path $ConfigHome 'server'
        try {
            if ($null -eq (Get-PathAttributes $serverDir)) { return '' }
            $paths = @('daemon-state.json', 'daemon.pid', 'daemon-shutdown.json' | ForEach-Object { Join-Path $serverDir $_ })
            $paths += @([IO.Directory]::GetFiles($serverDir, 'daemon-state.json.shutdown-*.json') | Sort-Object)
            $entries = foreach ($path in $paths) {
                if ($null -ne (Get-PathAttributes $path)) { "$path $(Get-Sha256 $path)" }
            }
            return ($entries -join "`n")
        } catch {
            # Reports in the older format carry the instance token in their name, so omit the original error.
            throw "Cannot read the service records in '$serverDir' (daemon-state.json, daemon.pid and shutdown reports). Check their permissions, then retry."
        }
    }

    # Runs a read-only check. Anything but a clean exit and a known answer blocks.
    function Invoke-DaemonReader([string]$Node, [string]$ConfigHome, [string[]]$Arguments) {
        $ErrorActionPreference = 'Continue'
        $originalHome = $env:OHBABY_HOME
        try {
            $env:OHBABY_HOME = $ConfigHome
            $output = & $Node $Arguments 2>$null
            $verdict = ($output -join $newline).Trim()
            if ($verdict -cin @('clear', 'notice', 'risk') -and $LASTEXITCODE -eq 0) { return $verdict }
        } catch {
            # A reader that cannot start gives no answer.
        } finally {
            $env:OHBABY_HOME = $originalHome
        }
        return 'blocked'
    }

    # Asks the checker of the first given release that ships one. Returns $null if none does.
    function Get-DaemonVerdict([string]$ConfigHome, [string]$InstallDir, [string[]]$Versions) {
        foreach ($candidate in $Versions) {
            if (-not $candidate) { continue }
            $release = Join-Path $InstallDir "releases\$candidate"
            $checker = Join-Path $release 'node_modules\ohbaby-cli\dist\daemon-check.js'
            if (-not [IO.File]::Exists($checker)) { continue }
            try { $releaseNode = Read-VersionPointer (Join-Path $release 'node-version') }
            catch { continue }
            $node = Join-Path $InstallDir "runtime\node-v$releaseNode\node.exe"
            if (-not [IO.File]::Exists($node)) { continue }
            return (Invoke-DaemonReader $node $ConfigHome @($checker))
        }
        return $null
    }

    # The versions name the releases whose checker may recognise a reused PID.
    function Assert-DaemonStopped([string]$ConfigHome, [string]$InstallDir, [string[]]$Versions) {
        $serverDir = Join-Path $ConfigHome 'server'
        $logHint = "Keep the file and check the logs in '$(Get-LogDirectory $ConfigHome)'."
        $suspect = $null
        $stateWithoutPid = $false
        # Startup takes the PID lock before publishing state, so read the lock last.
        foreach ($name in 'daemon-state.json', 'daemon.pid') {
            $path = Join-Path $serverDir $name
            try {
                $text = Read-TextIfPresent $path
                if ($null -eq $text) { continue }
                # The original error can quote the file, which holds credentials.
                try { $record = ConvertFrom-Json -InputObject $text }
                catch { throw 'The file is not valid JSON.' }
                if ($record -isnot [Management.Automation.PSCustomObject]) { throw 'The file is not a JSON object.' }
                if ($name -eq 'daemon.pid') {
                    if ($record.pid -isnot [int] -or $record.pid -le 0 -or
                        $record.token -isnot [string] -or [string]::IsNullOrWhiteSpace($record.token) -or
                        -not (Test-JsonNumber $record.startedAt)) {
                        throw 'Invalid daemon PID record.'
                    }
                } else {
                    if ($record.status -cnotin @('running', 'stopping', 'stopped', 'crashed') -or
                        -not (Test-JsonNumber $record.updatedAt)) {
                        throw 'Invalid daemon state record.'
                    }
                    if ($record.status -ceq 'running' -and
                        ($record.host -isnot [string] -or -not $record.host -or
                         $record.port -isnot [int] -or $record.port -lt 1 -or $record.port -gt 65535 -or
                         $record.authToken -isnot [string] -or -not $record.authToken)) {
                        throw 'Incomplete running daemon state.'
                    }
                    # Only a final state in the older format may omit the PID.
                    if ($record.status -cin @('stopped', 'crashed') -and $null -eq $record.PSObject.Properties['pid']) {
                        $stateWithoutPid = $true
                        continue
                    }
                    if ($record.pid -isnot [int] -or $record.pid -le 0) { throw 'Invalid daemon PID.' }
                }
                $marker = $record.PSObject.Properties['startToken']
                if ($null -ne $marker -and
                    ($marker.Value -isnot [string] -or [string]::IsNullOrWhiteSpace($marker.Value))) {
                    throw 'Invalid process creation marker.'
                }
                $running = Test-ProcessPresent $record.pid
                if (-not $running -and $stateWithoutPid) {
                    throw 'daemon-state.json does not name the service that wrote it.'
                }
            } catch {
                throw "Cannot verify daemon status at '$path'. $($_.Exception.Message) $logHint"
            }
            if ($running) {
                $suspect = "Daemon PID $($record.pid) is still present or cannot be verified (record: '$path'). Save your work, quit the ohbaby app or press Ctrl+C in the terminal running ohbaby serve, then retry."
                # Without a creation marker, a reused PID looks the same as the old service.
                if ($null -eq $marker) { throw $suspect }
            }
        }
        if ($suspect -and (Get-DaemonVerdict $ConfigHome $InstallDir $Versions) -cnotin @('clear', 'notice', 'risk')) {
            throw $suspect
        }
    }

    function Get-LogDirectory([string]$ConfigHome) {
        if ($env:OHBABY_LOG_DIR) { return $env:OHBABY_LOG_DIR }
        return (Join-Path $ConfigHome 'logs')
    }

    # Covers releases without a checker. install.sh holds the same program.
    # Windows PowerShell drops double quotes from native arguments, so it has none.
    $cleanupReader = @'
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const read = (name) => {
  try {
    return JSON.parse(readFileSync(join(process.env.OHBABY_HOME, 'server', name), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') process.exit(1);
  }
};
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const state = read('daemon-state.json');
const lock = read('daemon.pid');
const found = [read('daemon-shutdown.json')];
for (const token of [state?.pidToken, lock?.token].filter(text)) {
  // The older format names the file after its instance.
  const report = read('daemon-state.json.shutdown-' + encodeURIComponent(token) + '.json');
  if (report && report.pidToken !== token) process.exit(1);
  found.push(report);
}
const reports = found.filter((report) => report !== undefined);
const valid = (report) => Number.isSafeInteger(report?.pid) && report.pid > 0 && text(report.pidToken) &&
  Number.isFinite(report.recordedAt) &&
  ['confirmed', 'unconfirmed'].includes(report.cleanup?.status) &&
  Array.isArray(report.cleanup.errors) && report.cleanup.errors.every((error) => typeof error === 'string');
const named = (state?.pid ?? state?.pidToken) !== undefined;
if (!reports.every(valid) || (named && !text(state.pidToken))) process.exit(1);
// One instance cannot have two PIDs or two creation markers.
const runs = [...reports, state, lock && { ...lock, pidToken: lock.token }].filter((run) => run?.pidToken);
if (runs.some((one) => runs.some((other) => one.pidToken === other.pidToken && (one.pid !== other.pid ||
  (one.startToken && other.startToken && one.startToken !== other.startToken))))) process.exit(1);
const confirmed = (report) => report?.cleanup.status === 'confirmed';
const clean = state
  ? (!lock || lock.token === state.pidToken) &&
    confirmed(reports.find((report) => report.pidToken === state.pidToken))
  : !lock && reports.every(confirmed);
console.log(clean ? 'clear' : 'notice');
'@

    # Runs right before switching, once the private Node can read the report. An
    # unclean exit is only worth a reminder here. Damaged or changed records stop.
    function Assert-DaemonRecords([string]$ConfigHome, [string]$InstallDir, [string[]]$Versions, [string]$Node, [string]$Before) {
        $serverDir = Join-Path $ConfigHome 'server'
        $verdict = 'clear'
        if ($Before) {
            $verdict = Get-DaemonVerdict $ConfigHome $InstallDir $Versions
            if ($null -eq $verdict) { $verdict = Invoke-DaemonReader $Node $ConfigHome @('-e', $cleanupReader) }
            if ($verdict -ceq 'blocked') {
                throw "Cannot verify the last ohbaby service from daemon-state.json, daemon.pid and daemon-shutdown.json in '$serverDir'. The new version was not activated. Keep these files, check the logs in '$(Get-LogDirectory $ConfigHome)', then retry."
            }
        }
        if ((Get-DaemonSnapshot $ConfigHome) -cne $Before) {
            throw "The service records in '$serverDir' changed during the installation. The new version was not activated. Quit ohbaby, then retry."
        }
        if ($verdict -cne 'clear') {
            Write-Warning 'The last ohbaby service did not confirm its cleanup. Tasks may still be running, and this installation does not stop them.'
        }
    }

    function Remove-TreeIfPresent([string]$Path) {
        $attributes = Get-PathAttributes $Path
        if ($null -ne $attributes) {
            # Never recurse through a junction at the root of a staging or cleanup directory.
            [IO.Directory]::Delete($Path, -not ($attributes -band [IO.FileAttributes]::ReparsePoint))
        }
    }

    function Try-NewInstallLock([string]$Path) {
        # Directory.CreateDirectory also succeeds for an existing directory.
        # Moving a prepared directory publishes both the lock and its PID exclusively.
        $candidate = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
        [void][IO.Directory]::CreateDirectory($candidate)
        try {
            [IO.File]::WriteAllText((Join-Path $candidate 'pid'), "$PID$newline", $utf8NoBom)
            try {
                [IO.Directory]::Move($candidate, $Path)
                return $true
            } catch [IO.IOException] {
                if ($null -ne (Get-PathAttributes $Path)) { return $false }
                throw
            }
        } finally {
            Remove-TreeIfPresent $candidate
        }
    }

    function Assert-InstallLockExpired([string]$Path) {
        $attributes = Get-PathAttributes $Path
        if ($null -eq $attributes) { return }
        if (-not ($attributes -band [IO.FileAttributes]::Directory) -or
            ($attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Unrecognized install lock at '$Path'. Check that no installation is running before removing it."
        }
        try {
            $text = [IO.File]::ReadAllText((Join-Path $Path 'pid')).TrimEnd([char]13, [char]10)
            $owner = 0
            if ($text -cnotmatch '^[1-9][0-9]*\z' -or -not [int]::TryParse($text, [ref]$owner)) {
                throw 'Invalid install lock PID.'
            }
            $running = Test-ProcessPresent $owner
        } catch {
            throw "Cannot verify the owner of '$Path'. Check that no installation is running before removing it. $($_.Exception.Message)"
        }
        if ($running) { throw "An install or uninstall is already running (PID $owner, lock '$Path')." }
    }

    function Enter-InstallLock([string]$Path) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
        $reclaim = "$Path.reclaim"
        $reclaimHint = "Install lock recovery is in progress or left a lock at '$reclaim'. Remove it only after confirming no install or uninstall is running."
        if ($null -ne (Get-PathAttributes $reclaim)) { throw $reclaimHint }
        if (Try-NewInstallLock $Path) { return }

        Assert-InstallLockExpired $Path
        if (-not (Try-NewInstallLock $reclaim)) { throw $reclaimHint }
        try {
            Assert-InstallLockExpired $Path
            Remove-TreeIfPresent $Path
            if (-not (Try-NewInstallLock $Path)) { throw "Another installer acquired '$Path'. Try again later." }
        } finally {
            try { Remove-TreeIfPresent $reclaim }
            catch { Write-Warning "Unable to clear recovery lock '$reclaim'. $($_.Exception.Message)" }
        }
    }

    function Exit-InstallLock([string]$Path) {
        try { Remove-TreeIfPresent $Path }
        catch { Write-Warning "Could not remove install lock '$Path'. $($_.Exception.Message)" }
    }

    function Write-Stage([int]$Number, [string]$Text) {
        if ($useColor) {
            Write-Host "[$Number/4]" -ForegroundColor DarkYellow -NoNewline
            Write-Host " $Text"
        } else {
            Write-Host "[$Number/4] $Text"
        }
    }

    # 1 MB is 1,048,576 bytes, shown with one decimal place in any culture.
    function Format-Megabytes([long]$Bytes) {
        $tenths = [long][Math]::Floor(($Bytes * 10 + 524288) / 1048576)
        return '{0}.{1}' -f [long][Math]::Floor($tenths / 10), ($tenths % 10)
    }

    function Write-DownloadProgress([long]$Received, [long]$Total, [int]$Columns, $Color) {
        $err = [Console]::Error
        if ($Total -le 0) {
            $err.Write("`r      $(Format-Megabytes $Received) MB  ")
            return
        }
        $percent = [Math]::Min(100, [long][Math]::Floor($Received * 100 / $Total))
        $text = '{0,3}%  {1} / {2} MB  ' -f $percent, (Format-Megabytes $Received), (Format-Megabytes $Total)
        if ($Columns -lt 60) {
            $err.Write("`r      $text")
            return
        }
        $filled = [int][Math]::Floor($percent * 24 / 100)
        $err.Write("`r      ")
        if ($useColor) { [Console]::ForegroundColor = [ConsoleColor]::DarkYellow }
        $err.Write($barDone * $filled)
        if ($useColor) { [Console]::ForegroundColor = [ConsoleColor]::DarkGray }
        $err.Write($barTodo * (24 - $filled))
        if ($useColor) { [Console]::ForegroundColor = $Color }
        $err.Write(" $text")
    }

    # Invoke-WebRequest in Windows PowerShell 5.1 is built on HttpWebRequest and
    # slows large downloads when it reports progress. Reading the response here
    # keeps the same proxy, PAC and TLS behaviour and draws a lighter bar.
    function Get-Download([string]$Url, [string]$Destination, [string]$MirrorVariable, [switch]$ShowProgress) {
        $drawing = $ShowProgress -and $drawProgress
        $drawn = $false
        $color = [Console]::ForegroundColor
        $columns = 80
        $response = $null
        $source = $null
        $target = $null
        try {
            $request = [Net.WebRequest]::Create($Url)
            # Invoke-WebRequest always sent a User-Agent. Some proxies and mirrors require one.
            $request.UserAgent = 'ohbaby-installer'
            $response = $request.GetResponse()
            $total = [long]$response.ContentLength
            $source = $response.GetResponseStream()
            $target = [IO.File]::Create($Destination)
            $buffer = New-Object byte[] 65536
            $received = [long]0
            if ($drawing) {
                try { $columns = [Console]::WindowWidth } catch { $columns = 80 }
                if ($columns -le 0) { $columns = 80 }
            }
            $clock = [Diagnostics.Stopwatch]::StartNew()
            while (($read = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
                $target.Write($buffer, 0, $read)
                $received += $read
                if ($drawing -and $clock.ElapsedMilliseconds -ge 250) {
                    Write-DownloadProgress $received $total $columns $color
                    $drawn = $true
                    $clock.Restart()
                }
            }
        } catch {
            throw "Could not download '$Url'. Check your proxy settings or set $MirrorVariable. $($_.Exception.Message)"
        } finally {
            if ($target) { $target.Dispose() }
            if ($source) { $source.Dispose() }
            if ($response) { $response.Dispose() }
            if ($drawing) {
                [Console]::ForegroundColor = $color
                if ($drawn) { [Console]::Error.Write("`r" + (' ' * ($columns - 1)) + "`r") }
            }
        }
    }

    function Get-Sha256([string]$Path) {
        $stream = [IO.File]::OpenRead($Path)
        try {
            $hash = [Security.Cryptography.SHA256]::Create()
            try { [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '') }
            finally { $hash.Dispose() }
        } finally {
            $stream.Dispose()
        }
    }

    # Downloads a ZIP archive, checks it against a SHA-256 list and extracts it.
    function Expand-VerifiedArchive([string]$Url, [string]$Checksums, [string]$Destination, [string]$Label, [string]$MirrorVariable) {
        $archive = $Url.Substring($Url.LastIndexOf('/') + 1)
        $pattern = '^([0-9a-fA-F]{64})\s+\*?' + [regex]::Escape($archive) + '\z'
        $expectedHash = @([IO.File]::ReadLines($Checksums) | ForEach-Object {
            if ($_ -match $pattern) { $Matches[1] }
        })
        if ($expectedHash.Count -ne 1) { throw "The checksum list must name '$archive' exactly once." }
        $zipPath = Join-Path $Destination $archive
        Get-Download $Url $zipPath $MirrorVariable -ShowProgress
        if ((Get-Sha256 $zipPath) -ine $expectedHash[0]) {
            throw "SHA-256 verification failed for '$archive'."
        }
        Write-Host "      $Label  $(Format-Megabytes (Get-Item -LiteralPath $zipPath).Length) MB  verified"

        $tar = Join-Path $env:SystemRoot 'System32\tar.exe'
        # Windows tar builds can convert non-ASCII arguments to the system code page.
        if ([IO.File]::Exists($tar) -and $Destination -cmatch '^[\x00-\x7F]+\z') {
            & $tar -xf $zipPath -C $Destination
            if ($LASTEXITCODE -ne 0) { throw "Could not extract '$zipPath' (tar exit code $LASTEXITCODE)." }
        } else {
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $Destination)
        }
        [IO.File]::Delete($zipPath)
    }

    function Test-ExecutableVersion([string]$Executable, [string]$Expected, [string]$Program) {
        if (-not [IO.File]::Exists($Executable)) { return $false }
        $ErrorActionPreference = 'Continue'
        if ($env:OHBABY_PREPARE_ONLY -eq '1' -and $env:OHBABY_INSTALL_ARCH) {
            $arch = & $Executable -p process.arch 2>$null
            if ($LASTEXITCODE -ne 0 -or $arch -cne $env:OHBABY_INSTALL_ARCH) { return $false }
        }
        if ($Program) { $output = & $Executable $Program --version 2>$null }
        else { $output = & $Executable --version 2>$null }
        return ($LASTEXITCODE -eq 0 -and ($output -join $newline).Trim() -ceq $Expected)
    }

    function Resolve-InstallVersion([string]$Node, [string]$Npm, [string]$Requested) {
        $ErrorActionPreference = 'Continue'
        $versions = & $Node $Npm view "ohbaby-cli@$Requested" version --json=false --color=false
        $version = ($versions -join $newline).Trim()
        if ($LASTEXITCODE -ne 0 -or $version -cnotmatch $versionPattern -or
            ($Requested -cne 'latest' -and $Requested -cne $version)) {
            throw "Could not resolve ohbaby-cli@$Requested in the configured npm registry. If you use a mirror, it may not have synced yet. Try again later."
        }
        return $version
    }

    # Returns the installed runtime, or a verified copy in $Staging that is ready to move.
    function Get-NodeRuntime([string]$Destination, [string]$Staging, [string]$Architecture, [string]$Mirror) {
        if ($null -ne (Get-PathAttributes $Destination)) {
            Write-Stage 2 "Node.js $nodeVersion is already present"
            if (-not (Test-ExecutableVersion (Join-Path $Destination 'node.exe') "v$nodeVersion")) {
                throw "Existing Node.js runtime at '$Destination' failed its version check."
            }
            return $Destination
        }

        Remove-TreeIfPresent $Staging
        [void][IO.Directory]::CreateDirectory($Staging)
        $name = "node-v$nodeVersion-win-$Architecture"
        $checksums = Join-Path $Staging 'SHASUMS256.txt'
        $from = "$($Mirror.TrimEnd('/'))/v$nodeVersion"
        Write-Stage 2 "Downloading Node.js $nodeVersion for win-$Architecture"
        Get-Download "$from/SHASUMS256.txt" $checksums 'OHBABY_NODE_MIRROR'
        Expand-VerifiedArchive "$from/$name.zip" $checksums $Staging "Node.js $nodeVersion" 'OHBABY_NODE_MIRROR'
        $extracted = Join-Path $Staging $name
        if (-not (Test-ExecutableVersion (Join-Path $extracted 'node.exe') "v$nodeVersion")) {
            throw "The downloaded Node.js runtime failed its version check."
        }
        return $extracted
    }

    function Initialize-Node([string]$RuntimeDir, [string]$Architecture, [string]$Mirror) {
        $destination = Join-Path $RuntimeDir "node-v$nodeVersion"
        $partial = Join-Path $RuntimeDir ".node-v$nodeVersion.partial"
        $verified = Get-NodeRuntime $destination $partial $Architecture $Mirror
        if ($verified -cne $destination) {
            [IO.Directory]::Move($verified, $destination)
            try { Remove-TreeIfPresent $partial }
            catch { Write-Warning "Could not remove temporary directory '$partial'. $($_.Exception.Message)" }
        }
        return $destination
    }

    # Ranks a prerelease below its release. Prereleases of one version rank equal.
    function Get-VersionRank([string]$Version) {
        $number, $label = $Version -split '-', 2
        $final = if ($label) { 0 } else { 1 }
        return [version]"$number.$final"
    }

    # Other releases and platforms still install from npm.
    function Test-PackagedRelease([string]$Version, [string]$Architecture) {
        return ($Architecture -ceq 'x64' -and (Get-VersionRank $Version) -ge (Get-VersionRank $firstPackagedVersion))
    }

    function Expand-ReleasePackage([string]$Destination, [string]$Version, [string]$Architecture) {
        $base = $env:OHBABY_RELEASE_BASE_URL
        if (-not $base) { $base = 'https://github.com/diverHansun/ohbaby-agent/releases/download' }
        $from = "$($base.TrimEnd('/'))/v$Version"
        $downloaded = Join-Path $Destination 'SHA256SUMS'
        $checksums = $env:OHBABY_RELEASE_SUMS
        if (-not $checksums) {
            $checksums = $downloaded
            Get-Download "$from/SHA256SUMS" $checksums 'OHBABY_RELEASE_BASE_URL'
        }
        Expand-VerifiedArchive "$from/ohbaby-cli-$Version-win32-$Architecture.zip" $checksums $Destination "ohbaby $Version" 'OHBABY_RELEASE_BASE_URL'
        [IO.File]::Delete($downloaded)
    }

    # Fills $Directory with a release and runs it once. Only releases without a package use npm.
    function New-Release([string]$Directory, [string]$Version, [string]$Architecture, [string]$Node, [string]$Npm) {
        Remove-TreeIfPresent $Directory
        [void][IO.Directory]::CreateDirectory($Directory)
        if (Test-PackagedRelease $Version $Architecture) {
            Expand-ReleasePackage $Directory $Version $Architecture
        } else {
            $ErrorActionPreference = 'Continue'
            & $Node $Npm install --global=false --prefix $Directory --ignore-scripts --omit=dev --include=optional --no-audit --no-fund "ohbaby-cli@$Version"
            if ($LASTEXITCODE -ne 0) { throw "npm could not install ohbaby-cli@$Version (exit code $LASTEXITCODE)." }
            $ErrorActionPreference = 'Stop'
        }
        [IO.File]::WriteAllText((Join-Path $Directory 'node-version'), "$nodeVersion$newline", $utf8NoBom)
        if (-not (Test-ExecutableVersion $Node $Version (Join-Path $Directory $cliEntry))) {
            throw "ohbaby-cli@$Version failed its version check."
        }
    }

    function Test-Release([string]$ReleaseDir, [string]$RuntimeDir, [string]$Version) {
        try {
            $releaseNode = Read-VersionPointer (Join-Path $ReleaseDir 'node-version') '^[0-9]+\.[0-9]+\.[0-9]+\z'
            if (-not $releaseNode) { return $false }
            return (Test-ExecutableVersion (Join-Path $RuntimeDir "node-v$releaseNode\node.exe") $Version (Join-Path $ReleaseDir $cliEntry))
        } catch {
            return $false
        }
    }

    function Install-Release([string]$ReleaseDir, [string]$RuntimeDir, [string]$Architecture, [string]$Node, [string]$Npm, [string]$Version) {
        if ($null -ne (Get-PathAttributes $ReleaseDir)) {
            Write-Stage 3 "ohbaby $Version is already installed"
            if (Test-Release $ReleaseDir $RuntimeDir $Version) { return }
            throw "Existing release at '$ReleaseDir' failed its version check. Keep any working release and remove the broken release before retrying."
        }

        Write-Stage 3 "Installing ohbaby $Version"
        $partial = "$ReleaseDir.partial"
        New-Release $partial $Version $Architecture $Node $Npm
        [IO.Directory]::Move($partial, $ReleaseDir)
    }

    function Install-Launcher([string]$BinDir) {
        $launcher = Join-Path $BinDir 'ohbaby.cmd'
        $existing = Read-TextIfPresent $launcher
        if ($null -ne $existing) {
            $lines = $existing -split '\r?\n', 3
            if ($lines.Count -gt 1 -and $lines[1] -ceq 'rem ohbaby-launcher 1') { return }
        }
        $body = @'
@echo off
rem ohbaby-launcher 1
setlocal
for %%I in ("%~dp0..") do set "OHBABY_INSTALL_DIR=%%~fI"
set /p V=<"%OHBABY_INSTALL_DIR%\current"
set "R=%OHBABY_INSTALL_DIR%\releases\%V%"
set /p N=<"%R%\node-version"
set "D=%OHBABY_INSTALL_DIR%\runtime\node-v%N%"
set "PATH=%PATH%;%D%"
"%D%\node.exe" "%R%\node_modules\ohbaby-cli\dist\bin.js" %* & call exit /b %%errorlevel%%
'@
        [void][IO.Directory]::CreateDirectory($BinDir)
        Write-AtomicText $launcher ((($body -split '\r?\n') -join $newline) + $newline)
    }

    function Send-EnvironmentChange {
        try {
            $typeName = 'OhbabyInstaller.NativeEnvironmentBroadcast'
            if (-not ([System.Management.Automation.PSTypeName]$typeName).Type) {
                Add-Type -Namespace 'OhbabyInstaller' -Name 'NativeEnvironmentBroadcast' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.IntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);
'@
            }
            $result = [UIntPtr]::Zero
            [void][OhbabyInstaller.NativeEnvironmentBroadcast]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [IntPtr]::Zero, 'Environment', 0x0002, 5000, [ref]$result)
        } catch {
            Write-Warning "Could not notify other Windows processes of the PATH change. Open a new terminal to refresh PATH."
        }
    }

    function Add-PathEntryFirst([string]$PathValue, [string]$Entry) {
        if (-not $PathValue) { return $Entry }
        $rest = @($PathValue.Split(';') | Where-Object {
            $expanded = [Environment]::ExpandEnvironmentVariables($_.Trim().Trim('"'))
            $expanded.Replace('/', '\').TrimEnd('\') -ine $Entry.TrimEnd('\')
        })
        return (@($Entry) + $rest) -join ';'
    }

    # Returns $true when the user PATH in the registry was rewritten.
    function Add-InstallPath([string]$BinDir) {
        if ($BinDir.Contains(';')) { throw "Cannot add '$BinDir' to PATH because it contains a semicolon. Set OHBABY_NO_MODIFY_PATH=1 to skip this step." }
        $changed = $false
        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
        try {
            $rawPath = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $newPath = Add-PathEntryFirst $rawPath $BinDir
            if ($newPath -cne $rawPath -or $key.GetValueKind('Path') -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) {
                $key.SetValue('Path', $newPath, [Microsoft.Win32.RegistryValueKind]::ExpandString)
                Send-EnvironmentChange
                $changed = $true
            }
        } finally {
            $key.Dispose()
        }
        $env:Path = Add-PathEntryFirst $env:Path $BinDir
        return $changed
    }

    function Move-ToTrash([string]$Path) {
        $trash = Join-Path ([IO.Path]::GetDirectoryName($Path)) ".trash-$([IO.Path]::GetFileName($Path))-$PID"
        Remove-TreeIfPresent $trash
        [IO.Directory]::Move($Path, $trash)
    }

    function Move-OldDirectories([string]$Root, [string]$Pattern, [string[]]$Keep) {
        foreach ($path in [IO.Directory]::GetDirectories($Root)) {
            $name = [IO.Path]::GetFileName($path)
            if ($name -cnotmatch $Pattern -or $Keep -contains $name) { continue }
            try { Move-ToTrash $path }
            catch { Write-Warning "Could not clean up '$path'. A later update can retry. $($_.Exception.Message)" }
        }
    }

    # Only renames, which keeps the install lock short. Get-Trash lists what to delete.
    function Move-OldReleases([string]$Releases, [string]$Runtime, [string[]]$Keep) {
        Move-OldDirectories $Releases ($versionPattern.Replace('\z', '(?:\.partial)?\z')) $Keep
        $nodes = foreach ($release in $Keep) {
            try {
                $record = Read-VersionPointer (Join-Path $Releases "$release\node-version") '^[0-9]+\.[0-9]+\.[0-9]+\z'
            } catch {
                Write-Warning "Could not read which Node.js runtime release '$release' uses. Skipping runtime cleanup."
                return
            }
            if ($record) { "node-v$record" }
        }
        Move-OldDirectories $Runtime '^node-v[0-9]+\.[0-9]+\.[0-9]+\z' (@("node-v$nodeVersion") + @($nodes))
    }

    # Lists renamed directories and the staging of preparations that no longer run.
    function Get-Trash([string[]]$Roots) {
        foreach ($root in $Roots) {
            foreach ($path in [IO.Directory]::GetDirectories($root)) {
                $name = [IO.Path]::GetFileName($path)
                if ($name -clike '.trash-*' -or
                    ($name -cmatch '^\.prepare-([1-9][0-9]{0,8})\z' -and -not (Test-ProcessPresent $Matches[1]))) {
                    $path
                }
            }
        }
    }

    # The pointer does not record the previous release. Assume the newest one below
    # the current version. A higher version kept after a downgrade may also be in use.
    function Get-ReleasesToKeep([string]$Releases, [string]$Current, [string]$Target) {
        $names = @([IO.Directory]::GetDirectories($Releases) |
            ForEach-Object { [IO.Path]::GetFileName($_) } |
            Where-Object { $_ -cmatch $versionPattern })
        $rank = Get-VersionRank $Current
        $previous = $names | ForEach-Object { Get-VersionRank $_ } | Where-Object { $_ -lt $rank } |
            Sort-Object -Descending | Select-Object -First 1
        $switched = [IO.File]::GetLastWriteTimeUtc((Join-Path $Releases '..\current'))
        $names = @($names | Where-Object {
            $v = Get-VersionRank $_
            $v -in @($rank, $previous) -or
                ($v -gt $rank -and [IO.File]::GetLastWriteTimeUtc((Join-Path $Releases "$_\node-version")) -le $switched)
        })
        return @($Current, $Target) + $names
    }

    # Deletes old files beside the download, so the result does not wait for a slow disk.
    function Start-TrashRemoval([string[]]$Paths) {
        $quoted = @($Paths | Where-Object {
            $_ -and -not ((Get-PathAttributes $_) -band [IO.FileAttributes]::ReparsePoint)
        } | Select-Object -First 8 | ForEach-Object { '"' + $_ + '"' })
        if (-not $quoted) { return }
        $start = New-Object Diagnostics.ProcessStartInfo
        $start.FileName = Join-Path $env:SystemRoot 'System32\cmd.exe'
        # An environment variable keeps special characters in the paths out of cmd.exe parsing.
        $start.Arguments = '/d /v:off /c rd /s /q %OHBABY_TRASH% >nul 2>nul'
        $start.WorkingDirectory = $env:SystemRoot
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        try {
            $env:OHBABY_TRASH = $quoted -join ' '
            return [Diagnostics.Process]::Start($start)
        } finally {
            $env:OHBABY_TRASH = $null
        }
    }

    # Call this with the install lock held.
    function Assert-CurrentVersion([string]$InstallDir, [string]$Expected) {
        $actual = Read-VersionPointer (Join-Path $InstallDir 'current')
        if ($actual -cne $Expected -or -not [IO.File]::Exists((Join-Path $InstallDir "releases\$Expected\$cliEntry"))) {
            throw "The installation at '$InstallDir' is no longer ohbaby $Expected. Nothing was prepared."
        }
    }

    # Stages, checks and publishes a release while the installed one stays in use.
    # Must not write the current pointer, the launcher or PATH.
    function Invoke-OhbabyPrepare([string]$InstallDir, [string]$Architecture, [string]$NodeMirror, [string]$Version) {
        $expected = $env:OHBABY_EXPECTED_CURRENT
        if ($Version -cnotmatch $versionPattern -or $expected -cnotmatch $versionPattern) {
            throw 'To prepare a release, set OHBABY_INSTALL_VERSION and OHBABY_EXPECTED_CURRENT to exact versions.'
        }
        if ($env:OHBABY_INSTALL_ARCH -and $env:OHBABY_INSTALL_ARCH -cne $Architecture) {
            throw 'The installed CLI uses a different architecture.'
        }
        if ($Version -ceq $expected) { throw "ohbaby $Version is already the current version." }
        if (-not (Test-PackagedRelease $Version $Architecture)) {
            throw "ohbaby $Version has no package for win32-$Architecture."
        }
        $lock = "$InstallDir.lock"
        $releases = Join-Path $InstallDir 'releases'
        $runtime = Join-Path $InstallDir 'runtime'
        $releaseDir = Join-Path $releases $Version
        $nodeDir = Join-Path $runtime "node-v$nodeVersion"
        # Uninstall can remove the installation while the lock is free.
        # Unpacking beside the installation cannot recreate it.
        $work = "$InstallDir.prepare-$PID-$([IO.Path]::GetRandomFileName())"
        $stagedRelease = Join-Path $work 'release'
        $stagedNode = Join-Path $work 'node'
        $cleaner = $null
        try {
            # Refuse a busy or changed installation before downloading anything.
            Enter-InstallLock $lock
            try {
                Assert-CurrentVersion $InstallDir $expected
                [void][IO.Directory]::CreateDirectory($runtime)
                try { Move-OldReleases $releases $runtime (Get-ReleasesToKeep $releases $expected $Version) }
                catch { Write-Warning "Could not clean up old releases. $($_.Exception.Message)" }
            } finally {
                Exit-InstallLock $lock
            }
            try {
                # Only collect our own abandoned siblings. A live PID or a link is left alone.
                $parent = [IO.Path]::GetDirectoryName($InstallDir)
                $leaf = [IO.Path]::GetFileName($InstallDir)
                $pattern = '^' + [regex]::Escape($leaf) + '\.prepare-([1-9][0-9]{0,8})-[a-z0-9]{8}\.[a-z0-9]{3}\z'
                $abandoned = foreach ($path in [IO.Directory]::GetDirectories($parent, "$leaf.prepare-*")) {
                    if ([IO.Path]::GetFileName($path) -cmatch $pattern -and -not (Test-ProcessPresent $Matches[1])) { $path }
                }
                $cleaner = Start-TrashRemoval (@($abandoned) + @(Get-Trash @($releases, $runtime)))
            }
            catch { Write-Warning "Could not clean up old releases. $($_.Exception.Message)" }

            $ready = Test-Release $releaseDir $runtime $Version
            if ($ready) {
                Write-Stage 3 "ohbaby $Version is already prepared"
            } else {
                $verifiedNode = Get-NodeRuntime $nodeDir $stagedNode $Architecture $NodeMirror
                Write-Stage 3 "Preparing ohbaby $Version"
                New-Release $stagedRelease $Version $Architecture (Join-Path $verifiedNode 'node.exe')
            }

            Enter-InstallLock $lock
            try {
                Assert-CurrentVersion $InstallDir $expected
                if ($ready) {
                    if ($null -eq (Get-PathAttributes $releaseDir)) { throw "'$releaseDir' was removed. Try again." }
                } else {
                    if ($null -eq (Get-PathAttributes $nodeDir)) { [IO.Directory]::Move($verifiedNode, $nodeDir) }
                    # Another preparation may have published the same release in the meantime.
                    if ($null -ne (Get-PathAttributes $releaseDir) -and -not (Test-Release $releaseDir $runtime $Version)) {
                        Move-ToTrash $releaseDir
                    }
                    if ($null -eq (Get-PathAttributes $releaseDir)) { [IO.Directory]::Move($stagedRelease, $releaseDir) }
                }
            } finally {
                Exit-InstallLock $lock
            }
            Write-Host "Prepared ohbaby $Version. ohbaby $expected is still the current version."
        } finally {
            if ($cleaner) {
                # The next preparation deletes what is left.
                try { if (-not $cleaner.HasExited) { $cleaner.Kill() } } catch { }
                $cleaner.Dispose()
            }
            try { Remove-TreeIfPresent $work }
            catch { Write-Warning "Could not remove temporary directory '$work'. $($_.Exception.Message)" }
        }
    }

    function Find-NpmOhbabyPrefix {
        foreach ($command in Get-Command ohbaby -All -CommandType Application,ExternalScript -ErrorAction SilentlyContinue) {
            $prefix = [IO.Path]::GetDirectoryName($command.Path)
            $shim = Read-TextIfPresent (Join-Path $prefix 'ohbaby.cmd')
            if ($shim -match '(?m)^:find_dp0\r?$' -and
                $shim -match '(?i)%dp0%\\node_modules\\ohbaby-cli\\dist\\bin\.js"') {
                return $prefix
            }
        }
    }

    function Remove-OldNpmInstall([string]$Prefix, [string]$ConfigHome, [string]$InstallDir, [string[]]$Versions, [string]$Node, [string]$Npm) {
        if (-not $Prefix) { return }
        $answer = if ($env:OHBABY_NON_INTERACTIVE -ne '1' -and [Environment]::UserInteractive) {
            Read-Host "Uninstall the npm copy at '$Prefix'? [y/N]"
        }
        if ($answer -in @('y', 'yes')) {
            Assert-DaemonStopped $ConfigHome $InstallDir $Versions
            $shim = Join-Path $Prefix 'npm.cmd'
            if (-not [IO.File]::Exists($shim)) {
                $shim = (Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Path
            }
            if ($shim) {
                # Invoke npm through Node, keeping custom prefixes out of cmd.exe parsing.
                $npmDir = [IO.Path]::GetDirectoryName($shim)
                $localNpm = Join-Path $npmDir 'node_modules\npm\bin\npm-cli.js'
                $localNode = Join-Path $npmDir 'node.exe'
                if ([IO.File]::Exists($localNpm) -and [IO.File]::Exists($localNode)) {
                    $Npm = $localNpm
                    $Node = $localNode
                }
            }
            & {
                $ErrorActionPreference = 'Continue'
                & $Node $Npm uninstall -g --prefix $Prefix ohbaby-cli
                if ($LASTEXITCODE -ne 0) {
                    throw "Could not uninstall the npm copy (exit code $LASTEXITCODE). Close other ohbaby windows and retry the npm uninstall command."
                }
            }
        } else {
            $first = Get-Command ohbaby -ErrorAction SilentlyContinue | Select-Object -First 1
            $message = "Kept the npm copy at '$Prefix'."
            if ($first) { $message += " In this shell, 'ohbaby' resolves to '$($first.Definition)'." }
            Write-Host $message
        }
    }

    function Invoke-OhbabyInstall {
        # Display state is read once by the helpers above. Progress is drawn on
        # stderr only when stderr is the console.
        $useColor = -not $env:NO_COLOR -and $env:TERM -ne 'dumb'
        $drawProgress = -not [Console]::IsErrorRedirected -and $env:TERM -ne 'dumb'
        # Code pages other than UTF-8 may lack these glyphs or draw them double-width.
        if ([Console]::OutputEncoding.CodePage -eq 65001) {
            $barDone = [string][char]0x2501
            $barTodo = [string][char]0x2500
        } else {
            $barDone = '#'
            $barTodo = '-'
        }
        Write-Stage 1 'Checking the current installation'
        $architecture = $env:PROCESSOR_ARCHITEW6432
        if (-not $architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
        $architecture = switch ($architecture) {
            'AMD64' { 'x64' }
            'ARM64' { 'arm64' }
            default { throw 'Unsupported Windows architecture. Install a supported Node.js version and use npm install -g ohbaby-cli.' }
        }
        $userHome = $env:USERPROFILE
        if (-not $userHome) { $userHome = $HOME }
        $configHome = $env:OHBABY_HOME
        if ([string]::IsNullOrWhiteSpace($configHome)) { $configHome = Join-Path $userHome '.ohbaby' }
        $configHome = $configHome.Trim()
        if ($configHome -notmatch '^(?:[A-Za-z]:)?[\\/]') { throw 'OHBABY_HOME must be an absolute directory path.' }
        $configHome = [IO.Path]::GetFullPath($configHome)
        $installDir = $env:OHBABY_INSTALL_DIR
        if (-not $installDir) { $installDir = Join-Path $userHome '.ohbaby\install' }
        if ($installDir -notmatch '^(?:[A-Za-z]:[\\/]|\\\\)') {
            throw 'OHBABY_INSTALL_DIR must be an absolute directory path.'
        }
        # GetFullPath expands Windows short names before comparison.
        $installDir = [IO.Path]::GetFullPath($installDir).TrimEnd('\', '/')
        $homeDir = [IO.Path]::GetFullPath($userHome).TrimEnd('\', '/')
        if (-not [IO.Path]::GetDirectoryName($installDir) -or
            $installDir -ieq $homeDir) {
            throw 'Choose a separate installation directory.'
        }
        $installAttributes = Get-PathAttributes $installDir
        if ($null -ne $installAttributes) {
            # The uninstall command resolves the real installation path before
            # computing its sibling lock. A linked root could split those locks.
            if ($installAttributes -band [IO.FileAttributes]::ReparsePoint) {
                throw "Install directory '$installDir' is a junction or symbolic link. Set OHBABY_INSTALL_DIR to the real directory and retry."
            }
            if (-not ($installAttributes -band [IO.FileAttributes]::Directory)) {
                throw "Install path '$installDir' is not a directory."
            }
        }
        $mirror = $env:OHBABY_NODE_MIRROR
        if (-not $mirror) { $mirror = 'https://nodejs.org/dist' }
        $requested = $env:OHBABY_INSTALL_VERSION
        if (-not $requested) { $requested = 'latest' }
        if ($requested -cne 'latest' -and $requested -cnotmatch $versionPattern) {
            throw 'OHBABY_INSTALL_VERSION must be an exact version or latest.'
        }
        if ($env:OHBABY_PREPARE_ONLY) {
            if ($env:OHBABY_PREPARE_ONLY -cne '1') { throw 'OHBABY_PREPARE_ONLY must be 1 or unset.' }
            Invoke-OhbabyPrepare $installDir $architecture $mirror $requested
            return
        }

        $daemonRecords = Get-DaemonSnapshot $configHome
        Assert-DaemonStopped $configHome $installDir @(Read-VersionPointer (Join-Path $installDir 'current'))
        $npmPrefix = Find-NpmOhbabyPrefix
        $lock = "$installDir.lock"
        Enter-InstallLock $lock
        $switched = $false
        $stage = 'prepare the installation'
        try {
            $runtime = Join-Path $installDir 'runtime'
            $releases = Join-Path $installDir 'releases'
            $current = Join-Path $installDir 'current'
            $binDir = Join-Path $installDir 'bin'
            $previous = Read-VersionPointer $current
            $privateNode = Initialize-Node $runtime $architecture $mirror
            $node = Join-Path $privateNode 'node.exe'
            $npm = Join-Path $privateNode 'node_modules\npm\bin\npm-cli.js'
            $version = $requested
            if ($requested -ceq 'latest' -or -not (Test-PackagedRelease $requested $architecture)) {
                $version = Resolve-InstallVersion $node $npm $requested
            }
            Install-Release (Join-Path $releases $version) $runtime $architecture $node $npm $version
            Write-Stage 4 "Activating ohbaby $version"
            Install-Launcher $binDir
            if ($version -cne $previous) {
                $stage = 'switch the current version'
                Assert-DaemonStopped $configHome $installDir @($version, $previous)
                Assert-DaemonRecords $configHome $installDir @($version, $previous) $node $daemonRecords
                Write-AtomicText $current "$version$newline"
                $switched = $true
            }

            $pathNote = "Not changed. Add $binDir to PATH, or run the launcher directly."
            if ($env:OHBABY_NO_MODIFY_PATH -ne '1') {
                $stage = 'update the user PATH'
                if (Add-InstallPath $binDir) {
                    $pathNote = 'Added to your user PATH. Open a new terminal to use the updated PATH.'
                } else {
                    $pathNote = "$binDir is already in your user PATH."
                }
            }
            if ($switched) {
                $stage = 'clean up previous releases'
                Move-OldReleases $releases $runtime @(@($version, $previous) | Where-Object { $_ })
                foreach ($path in Get-Trash @($releases, $runtime)) {
                    try { Remove-TreeIfPresent $path }
                    catch { Write-Warning "Could not clean up '$path'. A later update can retry. $($_.Exception.Message)" }
                }
            }
            $stage = 'handle the existing npm installation'
            Remove-OldNpmInstall $npmPrefix $configHome $installDir @($version, $previous) $node $npm

            if (-not $previous) { $headline = "Installed ohbaby $version." }
            elseif ($previous -cne $version) { $headline = "Updated ohbaby from $previous to $version." }
            else { $headline = "ohbaby $version is already installed." }
            $launcher = Join-Path $binDir 'ohbaby.cmd'
            $quotedLauncher = $launcher.Replace("'", "''")
            Write-Host ''
            Write-Host $headline
            Write-Host "  Launcher  $launcher"
            Write-Host "  PATH      $pathNote"
            Write-Host "  Start     & '$quotedLauncher'"
        } catch {
            if ($switched) {
                throw "ohbaby switched to $version, but could not $stage. Rerun the installer for $version to retry. $($_.Exception.Message)"
            }
            throw
        } finally {
            Exit-InstallLock $lock
        }
    }

    Invoke-OhbabyInstall
}
