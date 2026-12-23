# Draws the app icon: two pause bars on a dark rounded square. Only needed when the icon changes.
Add-Type -AssemblyName System.Drawing
$sizes = 16, 24, 32, 48, 64, 256
$frames = foreach ($s in $sizes) {
    $b = New-Object System.Drawing.Bitmap $s, $s
    $g = [System.Drawing.Graphics]::FromImage($b)
    $g.SmoothingMode = 'AntiAlias'
    $r = $s * 0.22; $d = 2 * $r; $e = $s - 1 - $d
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $p.AddArc(0, 0, $d, $d, 180, 90); $p.AddArc($e, 0, $d, $d, 270, 90); $p.AddArc($e, $e, $d, $d, 0, 90); $p.AddArc(0, $e, $d, $d, 90, 90); $p.CloseFigure()
    $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(40, 38, 36))), $p)
    $bar = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(224, 123, 87))
    $w = [Math]::Max(2, [Math]::Round($s * 0.15)); $h = [Math]::Round($s * 0.5); $y = ($s - $h) / 2; $gap = [Math]::Max(2, [Math]::Round($s * 0.13))
    $x = ($s - 2 * $w - $gap) / 2
    $g.FillRectangle($bar, [float]$x, [float]$y, [float]$w, [float]$h)
    $g.FillRectangle($bar, [float]($x + $w + $gap), [float]$y, [float]$w, [float]$h)
    $g.Dispose()
    $m = New-Object IO.MemoryStream
    $b.Save($m, [System.Drawing.Imaging.ImageFormat]::Png)
    , $m.ToArray()
}
$out = New-Object IO.MemoryStream
$w = New-Object IO.BinaryWriter $out
$w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
    $n = if ($sizes[$i] -eq 256) { 0 } else { $sizes[$i] }
    $w.Write([byte]$n); $w.Write([byte]$n); $w.Write([uint16]0); $w.Write([uint16]1); $w.Write([uint16]32)
    $w.Write([uint32]$frames[$i].Length); $w.Write([uint32]$offset); $offset += $frames[$i].Length
}
foreach ($f in $frames) { $w.Write($f) }
[IO.File]::WriteAllBytes((Join-Path $PSScriptRoot 'icon.ico'), $out.ToArray())