param(
 [Parameter(Mandatory)][string]$Skill,
 [Parameter(Mandatory)][string]$Dependencies
)
$ErrorActionPreference = 'Stop'
$workspace = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$scriptFile = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot 'replay.py')).Path
$modules = (Resolve-Path -LiteralPath (Join-Path $Skill 'modules')).Path
$deps = (Resolve-Path -LiteralPath $Dependencies).Path
$cli = Join-Path $modules 'cli.py'
$hook = Join-Path $modules 'formula_replay_hook.py'
$report = Join-Path $modules 'daily_selection_report.py'
if ((Get-Item -LiteralPath $modules).Attributes -band [IO.FileAttributes]::ReparsePoint) {throw 'Skill module directory is a link'}
if (!(Test-Path -LiteralPath (Join-Path $deps 'rqalpha/__init__.py')) -or !$scriptFile.StartsWith($workspace + '\')) {throw 'Invalid replay runtime paths'}
$base = Get-Content -LiteralPath $cli -Raw -Encoding utf8
$entry = '        return _generate_report(args, out_dir)'
$updated = @"
        result = _generate_report(args, out_dir)
        if not args.no_sync:
            from .formula_replay_hook import refresh_formula_replay

            refresh_formula_replay(out_dir)
        return result
"@
if ($base.Contains('from .formula_replay_hook import refresh_formula_replay')) {
 $newCli = $base.Replace('if result in (None, 0) and not args.no_sync:', 'if not args.no_sync:')
} else {
 if (!$base.Contains($entry)) {throw 'Installed report entry point has changed'}
 $newCli = $base.Replace($entry,$updated)
}
$template = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'report_hook.py') -Raw -Encoding utf8
$newHook = $template.Replace('@REPLAY_SCRIPT@',$scriptFile.Replace('\','/')).Replace('@RQALPHA_DEPENDENCIES@',$deps.Replace('\','/'))
$reportSource = Get-Content -LiteralPath $report -Raw -Encoding utf8
$captureAnchor = '        picks.sort(key=lambda p: (-len(p["sources"]), -p["b1_streak"], -p["b1_score"]))'
$reportAnchor = '        "dropped": dropped,'
$capture = @'

        from modules.formula_replay_hook import capture_gold_amounts

        gold_amounts = capture_gold_amounts(data_dir, client, sources, data_date, today, now)
'@
if (!$reportSource.Contains('from modules.formula_replay_hook import capture_gold_amounts')) {
 if (!$reportSource.Contains($captureAnchor) -or !$reportSource.Contains($reportAnchor)) {throw 'Installed report capture point has changed'}
 $reportSource = $reportSource.Replace($captureAnchor,$captureAnchor + [Environment]::NewLine + $capture)
 $reportSource = $reportSource.Replace($reportAnchor,$reportAnchor + [Environment]::NewLine + '        "gold_observation_amounts": gold_amounts,')
}
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
$stageCli = Join-Path $modules "cli.replay-stage-$stamp.py"
$stageHook = Join-Path $modules "formula_replay_hook.replay-stage-$stamp.py"
$stageReport = Join-Path $modules "daily_selection_report.replay-stage-$stamp.py"
Set-Content -LiteralPath $stageCli -Value $newCli -Encoding utf8
Set-Content -LiteralPath $stageHook -Value $newHook -Encoding utf8
Set-Content -LiteralPath $stageReport -Value $reportSource -Encoding utf8
$python = Join-Path $Skill '.venv/Scripts/python.exe'
& $python -I -c 'import ast,pathlib,sys; [ast.parse(pathlib.Path(p).read_bytes()) for p in sys.argv[1:]]' $stageCli $stageHook $stageReport
if ($LASTEXITCODE) {throw 'Replay integration did not parse'}

if (Test-Path -LiteralPath $hook) {
 [IO.File]::Replace($stageHook,$hook,"$hook.before-replay-$stamp")
} else {
 Move-Item -LiteralPath $stageHook -Destination $hook
}
[IO.File]::Replace($stageCli,$cli,"$cli.before-replay-$stamp")
[IO.File]::Replace($stageReport,$report,"$report.before-replay-$stamp")
Write-Output "Daily report replay hook installed. Backup: $cli.before-replay-$stamp"
