# DC-009 evidence collector.
#
# Run from the repository root (after the DC-009 code is committed):
#   powershell -ExecutionPolicy Bypass -File docs/evidence/dc009/collect-evidence.ps1
#
# Runs every verification command for real and writes the actual output to
# docs/evidence/dc009/*.log, plus a machine-readable summary in verification.json.
# Nothing in the logs is hand-written.

$ErrorActionPreference = "Continue"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$env:NO_COLOR = "1"
$env:FORCE_COLOR = "0"

$root = (git rev-parse --show-toplevel).Trim()
Set-Location $root
$dir = Join-Path $root "docs/evidence/dc009"
New-Item -ItemType Directory -Force -Path $dir | Out-Null
$esc = [char]27
$script:checks = @()

function Invoke-Check([string]$name, [string]$command, [string]$logName) {
    Write-Host "==> $name" -ForegroundColor Cyan
    $started = Get-Date
    $output = cmd /c "chcp 65001>nul & $command 2>&1"
    $code = $LASTEXITCODE
    $text = (($output | Out-String) -replace "$esc\[[0-9;]*[A-Za-z]", "")
    $header = @(
        "# DC-009 evidence: $name",
        "# command:   $command",
        "# started:   $($started.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))",
        "# exit code: $code",
        ""
    )
    Set-Content -Path (Join-Path $dir $logName) -Value ($header + $text) -Encoding utf8
    $status = if ($code -eq 0) { "PASS" } else { "FAIL" }
    $color = if ($code -eq 0) { "Green" } else { "Red" }
    Write-Host "    $status -> docs/evidence/dc009/$logName" -ForegroundColor $color
    $script:checks += [ordered]@{
        name      = $name
        command   = $command
        exit_code = $code
        status    = $status
        log       = "docs/evidence/dc009/$logName"
    }
    return $text
}

function Get-TestCount([string]$text, [string]$what) {
    if ($text -match "Tests\s+[^\r\n]*?\b(\d+) $what") { return [int]$Matches[1] }
    return 0
}

# --- the checks --------------------------------------------------------------
$null      = Invoke-Check "Clean install"            "npm ci --no-fund"                                                              "install.log"
$null      = Invoke-Check "Typecheck"                "npm run typecheck"                                                             "typecheck.log"
$null      = Invoke-Check "Lint"                     "npm run lint"                                                                  "lint.log"
$full      = Invoke-Check "Full test suite"          "npm test"                                                                      "tests.log"
$dc009     = Invoke-Check "DC-009 tests (verbose)"   "npx vitest run tests/integration/classification --reporter=verbose"           "classification-tests.log"
$cases     = Invoke-Check "Review cases (verbose)"   "npx vitest run tests/integration/classification -t reported.case --reporter=verbose" "review-cases.log"
$live      = Invoke-Check "Live provider evaluation" "npx vitest run tests/evaluation/classification --reporter=verbose"            "live-evaluation.log"

if (Test-Path "dc009-demo.mts") {
    $null = Invoke-Check "Outcome demonstration (scripted provider)" "node --import tsx dc009-demo.mts" "outcome-demonstration.log"
} else {
    Write-Host "==> Outcome demonstration skipped: dc009-demo.mts not found in the repository root" -ForegroundColor Yellow
}

# --- summary -----------------------------------------------------------------
$versions = Get-Content "apps/api/src/modules/classification/versions.ts" -Raw
$prompt = if ($versions -match 'PROMPT_VERSION = "([^"]+)"') { $Matches[1] } else { $null }
$schema = if ($versions -match 'SCHEMA_VERSION = "([^"]+)"') { $Matches[1] } else { $null }
$uncommitted = git status --porcelain -- apps/api/src/modules/classification tests/integration/classification tests/evaluation/classification
$liveStatus = if ((Get-TestCount $live "skipped") -gt 0 -and (Get-TestCount $live "passed") -eq 0) { "skipped (OPENAI_API_KEY / CLASSIFIER_MODEL not set)" } else { "ran" }
$allPass = -not ($script:checks | Where-Object { $_.status -ne "PASS" })

$summary = [ordered]@{
    ticket                  = "DC-009"
    title                   = "Classification / evidence adapter"
    generated_at            = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    branch                  = (git rev-parse --abbrev-ref HEAD).Trim()
    commit                  = (git rev-parse HEAD).Trim()
    dc009_code_uncommitted  = [bool]$uncommitted
    node                    = (node -v).Trim()
    npm                     = (npm -v).Trim()
    os                      = [System.Environment]::OSVersion.VersionString
    prompt_version          = $prompt
    schema_version          = $schema
    results                 = [ordered]@{
        dc009_tests_passed      = Get-TestCount $dc009 "passed"
        dc009_tests_failed      = Get-TestCount $dc009 "failed"
        review_cases_passed     = Get-TestCount $cases "passed"
        review_cases_failed     = Get-TestCount $cases "failed"
        full_suite_passed       = Get-TestCount $full "passed"
        full_suite_failed       = Get-TestCount $full "failed"
        full_suite_skipped      = Get-TestCount $full "skipped"
        live_provider           = $liveStatus
    }
    checks                  = $script:checks
    overall                 = $(if ($allPass) { "PASS" } else { "FAIL" })
}
$summary | ConvertTo-Json -Depth 6 | Set-Content -Path (Join-Path $dir "verification.json") -Encoding utf8

Write-Host ""
Write-Host "===== DC-009 EVIDENCE SUMMARY =====" -ForegroundColor Cyan
foreach ($c in $script:checks) {
    $color = if ($c.status -eq "PASS") { "Green" } else { "Red" }
    Write-Host ("{0,-5} {1}" -f $c.status, $c.name) -ForegroundColor $color
}
Write-Host ("DC-009 tests: {0} passed, {1} failed | review cases: {2} passed | full suite: {3} passed, {4} failed" -f `
    $summary.results.dc009_tests_passed, $summary.results.dc009_tests_failed, $summary.results.review_cases_passed, `
    $summary.results.full_suite_passed, $summary.results.full_suite_failed)
Write-Host "Commit: $($summary.commit)   Live provider: $liveStatus"
if ($uncommitted) { Write-Host "WARNING: DC-009 code has uncommitted changes. Commit the code first, then re-run this script." -ForegroundColor Yellow }
Write-Host ("OVERALL: " + $summary.overall) -ForegroundColor $(if ($allPass) { "Green" } else { "Red" })
