param(
  [string]$ConfigPath = (Join-Path $PSScriptRoot "annotations.json"),
  [string]$RawDirectory = (Join-Path $PSScriptRoot "raw"),
  [string]$OutputDirectory = (Join-Path $PSScriptRoot "annotated")
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

$resolvedRoot = (Resolve-Path $PSScriptRoot).Path
$resolvedRaw = (Resolve-Path $RawDirectory).Path
$outputFull = [System.IO.Path]::GetFullPath($OutputDirectory)
$rawPrefix = $resolvedRaw.TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar

if (-not $outputFull.StartsWith($resolvedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Output directory must stay inside $resolvedRoot"
}

if (-not (Test-Path -LiteralPath $outputFull)) {
  New-Item -ItemType Directory -Path $outputFull | Out-Null
}

$config = Get-Content -Raw -LiteralPath $ConfigPath | ConvertFrom-Json
$accent = [System.Drawing.ColorTranslator]::FromHtml("#f5653a")
$ink = [System.Drawing.ColorTranslator]::FromHtml("#172033")
$muted = [System.Drawing.ColorTranslator]::FromHtml("#5b667a")
$surface = [System.Drawing.ColorTranslator]::FromHtml("#f7f9fc")
$line = [System.Drawing.ColorTranslator]::FromHtml("#dce3ee")

$titleFont = New-Object System.Drawing.Font("Segoe UI", 24, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$subtitleFont = New-Object System.Drawing.Font("Segoe UI", 15, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$legendFont = New-Object System.Drawing.Font("Segoe UI", 16, [System.Drawing.FontStyle]::Regular, [System.Drawing.GraphicsUnit]::Pixel)
$badgeFont = New-Object System.Drawing.Font("Segoe UI", 14, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Pixel)
$borderPen = New-Object System.Drawing.Pen($accent, 4)
$rulePen = New-Object System.Drawing.Pen($line, 1)
$surfaceBrush = New-Object System.Drawing.SolidBrush($surface)
$inkBrush = New-Object System.Drawing.SolidBrush($ink)
$mutedBrush = New-Object System.Drawing.SolidBrush($muted)
$accentBrush = New-Object System.Drawing.SolidBrush($accent)
$whiteBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::White)

try {
  foreach ($guide in $config.guides) {
    $sourcePath = Join-Path $resolvedRaw "$($guide.file).png"
    if (-not (Test-Path -LiteralPath $sourcePath)) {
      throw "Missing source screenshot: $sourcePath"
    }

    $source = [System.Drawing.Bitmap]::FromFile($sourcePath)
    try {
      $footerHeight = 104 + ($guide.boxes.Count * 30)
      $canvas = New-Object System.Drawing.Bitmap($source.Width, ($source.Height + $footerHeight))
      try {
        $graphics = [System.Drawing.Graphics]::FromImage($canvas)
        try {
          $graphics.Clear([System.Drawing.Color]::White)
          $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
          $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
          $graphics.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::ClearTypeGridFit
          $graphics.DrawImage($source, 0, 0, $source.Width, $source.Height)

          $footerTop = $source.Height
          $graphics.FillRectangle($surfaceBrush, 0, $footerTop, $source.Width, $footerHeight)
          $graphics.DrawLine($rulePen, 24, $footerTop, ($source.Width - 24), $footerTop)
          $graphics.DrawString($guide.title, $titleFont, $inkBrush, 32, ($footerTop + 18))
          $graphics.DrawString($guide.subtitle, $subtitleFont, $mutedBrush, 32, ($footerTop + 52))
          $legendTop = $footerTop + 84

          $number = 1
          foreach ($box in $guide.boxes) {
            $rectangle = New-Object System.Drawing.Rectangle([int]$box.x, [int]$box.y, [int]$box.width, [int]$box.height)
            $graphics.DrawRectangle($borderPen, $rectangle)

            $badgeSize = 28
            $badgeX = [Math]::Max(6, [int]$box.x + 8)
            $badgeY = [Math]::Max(6, [int]$box.y + 8)
            $graphics.FillEllipse($accentBrush, $badgeX, $badgeY, $badgeSize, $badgeSize)
            $badgeText = [string]$number
            $badgeMeasure = $graphics.MeasureString($badgeText, $badgeFont)
            $graphics.DrawString(
              $badgeText,
              $badgeFont,
              $whiteBrush,
              ($badgeX + (($badgeSize - $badgeMeasure.Width) / 2)),
              ($badgeY + (($badgeSize - $badgeMeasure.Height) / 2) - 1)
            )

            $legendY = $legendTop + (($number - 1) * 30)
            $graphics.DrawString("$number. $($box.label)", $legendFont, $inkBrush, 32, $legendY)
            $number++
          }

          $destinationPath = Join-Path $outputFull "$($guide.file).png"
          $canvas.Save($destinationPath, [System.Drawing.Imaging.ImageFormat]::Png)
          Write-Output "Annotated $destinationPath"
        }
        finally {
          $graphics.Dispose()
        }
      }
      finally {
        $canvas.Dispose()
      }
    }
    finally {
      $source.Dispose()
    }
  }
}
finally {
  $titleFont.Dispose()
  $subtitleFont.Dispose()
  $legendFont.Dispose()
  $badgeFont.Dispose()
  $borderPen.Dispose()
  $rulePen.Dispose()
  $surfaceBrush.Dispose()
  $inkBrush.Dispose()
  $mutedBrush.Dispose()
  $accentBrush.Dispose()
  $whiteBrush.Dispose()
}
