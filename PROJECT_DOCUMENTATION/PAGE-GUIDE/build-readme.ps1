param(
  [string]$ConfigPath = (Join-Path $PSScriptRoot "annotations.json"),
  [string]$OutputPath = (Join-Path $PSScriptRoot "README.md")
)

$ErrorActionPreference = "Stop"

$config = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
$guides = @{}
foreach ($guide in $config.guides) {
  $guides[$guide.file] = $guide
}

$sections = @(
  @{
    Title = "Workspace and Live Work"
    Description = "The task surface and the overlays used while work is running."
    Files = @(
      "01-workspace-tasks",
      "16-command-palette",
      "17-live-team-panel",
      "18-account-menu"
    )
  },
  @{
    Title = "Shared Context"
    Description = "Projects and the knowledge sources that agents can retrieve, cite, and remember."
    Files = @(
      "02-projects",
      "03-project-create-dialog",
      "09-knowledge"
    )
  },
  @{
    Title = "Agents, Workers, and Workflows"
    Description = "The specialist team, distributed execution fleet, and durable automation surfaces."
    Files = @(
      "04-agent-team",
      "05-workers",
      "06-workflows",
      "07-workflow-history",
      "08-workflow-editor"
    )
  },
  @{
    Title = "Workspace Trust and Controls"
    Description = "Owner-visible defaults, runtime policy, approvals, membership, audit activity, and usage."
    Files = @(
      "10-settings-general",
      "11-settings-models-runtime",
      "12-settings-approvals",
      "13-settings-members",
      "14-settings-activity",
      "15-settings-usage"
    )
  },
  @{
    Title = "Account Entry and Workspace Setup"
    Description = "Authentication plus tenant and workspace selection flows."
    Files = @(
      "19-sign-in",
      "20-create-account",
      "21-workspace-menu",
      "22-create-workspace-dialog"
    )
  }
)

$expectedFiles = @($sections | ForEach-Object { $_.Files } | ForEach-Object { $_ })
if ($expectedFiles.Count -ne $config.guides.Count) {
  throw "Section mapping contains $($expectedFiles.Count) files, but annotations.json contains $($config.guides.Count)."
}

foreach ($file in $expectedFiles) {
  if (-not $guides.ContainsKey($file)) {
    throw "Section mapping references an unknown guide: $file"
  }
}

$builder = [System.Text.StringBuilder]::new()
function Add-Line([string]$Text = "") {
  [void]$builder.AppendLine($Text)
}

Add-Line "# Tandem Product Page Guide"
Add-Line
Add-Line "This guide documents the primary product surfaces in Tandem Agent Workspace. Every page image includes numbered orange regions, and the legend directly below the image explains what each marked region does and the content visible in it."
Add-Line
Add-Line "The captures use the local demo workspace at a 1440-pixel viewport. They contain demonstration records rather than real customer data or credentials."
Add-Line
Add-Line "## How to Read the Diagrams"
Add-Line
Add-Line "1. Match an orange number in the screenshot to the same number in the footer."
Add-Line "2. Use the legend in this Markdown file for a searchable version of the same explanation."
Add-Line "3. Read a section from the outer navigation shell toward the page-specific controls and content."
Add-Line "4. Treat empty, loading, and error states as evidence of the state shown, not proof that every deeper workflow has run."
Add-Line
Add-Line "## Coverage"
Add-Line
Add-Line "The 22 annotated screenshots cover the main work surface, shared-context pages, execution and workflow pages, every settings tab, global overlays, authentication, and workspace-selection flows."
Add-Line
Add-Line "The guide does not claim a populated trace viewer or generated-output drawer. Those detail views require durable run or artifact records that were not present in the demo workspace; their parent execution surfaces are included."
Add-Line
Add-Line "| Section | Views |"
Add-Line "| --- | ---: |"
foreach ($section in $sections) {
  Add-Line "| $($section.Title) | $($section.Files.Count) |"
}
Add-Line

$guideNumber = 0
foreach ($section in $sections) {
  Add-Line "## $($section.Title)"
  Add-Line
  Add-Line $section.Description
  Add-Line

  foreach ($file in $section.Files) {
    $guideNumber++
    $guide = $guides[$file]
    Add-Line "### $('{0:D2}' -f $guideNumber). $($guide.title)"
    Add-Line
    Add-Line $guide.subtitle
    Add-Line
    Add-Line "![Annotated screenshot: $($guide.title)](annotated/$($guide.file).png)"
    Add-Line
    $number = 1
    foreach ($box in $guide.boxes) {
      Add-Line "$number. $($box.label)"
      $number++
    }
    Add-Line
  }
}

Add-Line "## Regenerating the Annotations"
Add-Line
Add-Line "Place the raw captures in a local ``raw/`` directory, run ``annotate.ps1``, and then run ``build-readme.ps1``. Raw captures and browser-measurement JSON files are intentionally not committed; the annotated PNGs and synchronized Markdown are the reviewable artifacts."

$outputDirectory = Split-Path -Parent $OutputPath
if (-not (Test-Path -LiteralPath $outputDirectory)) {
  New-Item -ItemType Directory -Path $outputDirectory | Out-Null
}

[System.IO.File]::WriteAllText(
  [System.IO.Path]::GetFullPath($OutputPath),
  $builder.ToString(),
  [System.Text.UTF8Encoding]::new($false)
)

Write-Output "Wrote $((Resolve-Path $OutputPath).Path)"
