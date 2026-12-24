# The scheduled task runs this script (see "Backups" in the README). It starts `backup.mjs run`, and shows one Windows
# notification when the backup fails, or when the last good one is older than 48 hours.
#
# This is not in `backup.mjs`, so it also works when Node or a package is missing. The notification needs Windows
# PowerShell 5.1. PowerShell 7 cannot load its types.
$folder = Join-Path $env:USERPROFILE '.bonobo-senate-selfhost\backup'
$log = Join-Path $folder 'log.txt'
Set-Location (Split-Path $PSScriptRoot)

function Get-LastGoodRun {
	$state = Join-Path $folder 'state.json'
	if (Test-Path $state) { $time = (Get-Content -Raw $state | ConvertFrom-Json).lastGoodRun }
	if ($time) { ([datetime]$time).ToLocalTime() }
}

function Show-Notification($title) {
	$last = Get-LastGoodRun
	$text = if ($last) { "The last good backup is from $($last.ToString('d MMMM, HH:mm', [cultureinfo]'en-US'))." } else { 'There is no good backup yet.' }
	$null = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
	$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent('ToastText02')
	$lines = $xml.GetElementsByTagName('text')
	$null = $lines.Item(0).AppendChild($xml.CreateTextNode("Bonobo Senate: $title"))
	$null = $lines.Item(1).AppendChild($xml.CreateTextNode("$text Log: $log"))
	$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)
	# The same tag replaces the notification before, so there is only one.
	$toast.Tag = 'bonobo-senate-backup'
	# Windows shows a notification only for an app that it knows. This is the id of Windows PowerShell.
	$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
	[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)
}

# Look before the run too. A PC that goes off in the middle of every backup never gets to the end of this script.
$last = Get-LastGoodRun
if ($last -and $last -lt (Get-Date).AddHours(-48)) { Show-Notification 'the backup is old. A new one starts now' }

cmd /c "vp env exec node convex-self-hosted/backup.mjs run >> `"$log`" 2>&1"
if ($LASTEXITCODE -ne 0) {
	Show-Notification 'the backup failed'
	exit 1
}
