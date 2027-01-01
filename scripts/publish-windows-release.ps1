$ErrorActionPreference = 'Stop'

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$tag = "v$version"
$checksumFile = "dist/LanChat-Windows-$version-SHA256.txt"
$assets = @(
  "dist/LanChat-Setup-$version.exe",
  "dist/LanChat-Portable-$version.exe",
  $checksumFile
)

$hashLines = foreach ($asset in $assets[0..1]) {
  $hash = (Get-FileHash -Algorithm SHA256 $asset).Hash.ToLower()
  "$hash  $(Split-Path $asset -Leaf)"
}
$hashLines | Set-Content -Encoding ascii $checksumFile
Get-Content $checksumFile

$published = $false
for ($attempt = 1; $attempt -le 3; $attempt++) {
  gh release view $tag --repo $env:GITHUB_REPOSITORY *> $null
  if ($LASTEXITCODE -eq 0) {
    gh release upload $tag @assets --repo $env:GITHUB_REPOSITORY --clobber
    if ($LASTEXITCODE -eq 0) {
      $published = $true
      break
    }
  } else {
    gh release create $tag @assets `
      --repo $env:GITHUB_REPOSITORY `
      --title "LanChat $tag（Windows 空格路径修复预发布）" `
      --notes-file "release-notes-$tag.md" `
      --prerelease
    if ($LASTEXITCODE -eq 0) {
      $published = $true
      break
    }
  }
  Start-Sleep -Seconds 10
}

if (-not $published) {
  throw "Failed to create or update GitHub release $tag after 3 attempts."
}
