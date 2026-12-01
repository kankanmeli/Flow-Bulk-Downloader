# Regenerates extension/icons/*.png (rounded square with a download arrow).
Add-Type -AssemblyName System.Drawing
$outDir = Join-Path $PSScriptRoot '..\extension\icons'
New-Item -ItemType Directory -Force $outDir | Out-Null

foreach ($s in 16, 32, 48, 128) {
    $bmp = New-Object System.Drawing.Bitmap $s, $s
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.Clear([System.Drawing.Color]::Transparent)

    $r = [single]($s * 0.22)
    $path = New-Object System.Drawing.Drawing2D.GraphicsPath
    $path.AddArc(0, 0, 2 * $r, 2 * $r, 180, 90)
    $path.AddArc($s - 2 * $r - 1, 0, 2 * $r, 2 * $r, 270, 90)
    $path.AddArc($s - 2 * $r - 1, $s - 2 * $r - 1, 2 * $r, 2 * $r, 0, 90)
    $path.AddArc(0, $s - 2 * $r - 1, 2 * $r, 2 * $r, 90, 90)
    $path.CloseFigure()
    $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush (New-Object System.Drawing.Point 0, 0), (New-Object System.Drawing.Point $s, $s), ([System.Drawing.Color]::FromArgb(255, 91, 108, 255)), ([System.Drawing.Color]::FromArgb(255, 168, 85, 247))
    $g.FillPath($brush, $path)

    $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), ([single][Math]::Max(1.5, $s * 0.1))
    $pen.StartCap = 'Round'; $pen.EndCap = 'Round'; $pen.LineJoin = 'Round'
    $cx = [single]($s / 2)
    $g.DrawLine($pen, $cx, [single]($s * 0.2), $cx, [single]($s * 0.6))
    $g.DrawLines($pen, [System.Drawing.PointF[]]@(
        (New-Object System.Drawing.PointF ([single]($s * 0.3)), ([single]($s * 0.42))),
        (New-Object System.Drawing.PointF $cx, ([single]($s * 0.62))),
        (New-Object System.Drawing.PointF ([single]($s * 0.7)), ([single]($s * 0.42)))))
    $g.DrawLine($pen, [single]($s * 0.24), [single]($s * 0.8), [single]($s * 0.76), [single]($s * 0.8))

    $bmp.Save((Join-Path $outDir "icon$s.png"), [System.Drawing.Imaging.ImageFormat]::Png)
    $g.Dispose(); $bmp.Dispose()
}
Write-Output "Icons written to $outDir"
