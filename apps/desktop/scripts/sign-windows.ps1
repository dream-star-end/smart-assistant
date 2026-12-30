# Run in apps/desktop, only on the protected signing runner.
$ErrorActionPreference = 'Stop'
if (!$env:WIN_CSC_LINK -or !$env:WIN_CSC_KEY_PASSWORD -or $env:WIN_SIGNER_SHA256 -notmatch '^[0-9a-f]{64}$') {
  throw 'Missing Windows signing credentials or signer pin'
}
$tool = Get-ChildItem -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" -File |
  Sort-Object FullName -Descending | Select-Object -First 1
if (!$tool) { throw 'Missing Windows SDK signtool' }

& .\node_modules\.bin\electron-builder.cmd --config scripts/electron-signing.yml --win nsis --x64 --publish never
if ($LASTEXITCODE -ne 0) { throw 'Signing Windows installer failed' }
$env:WIN_CSC_LINK = $null
$env:WIN_CSC_KEY_PASSWORD = $null

& node scripts/verify-installers.mjs win
if ($LASTEXITCODE -ne 0) { throw 'Invalid Windows artifact set' }
$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
$name = "Clarvy-Setup-$version-x64.exe"
$installer = Get-Item -LiteralPath "release/$name"
foreach ($exe in @($installer.FullName, 'release/win-unpacked/Clarvy.exe')) {
  & $tool.FullName verify /pa /all /tw /v $exe
  if ($LASTEXITCODE -ne 0) { throw 'Authenticode or timestamp verification failed' }
  $signature = Get-AuthenticodeSignature -LiteralPath $exe
  if ($signature.Status -ne 'Valid' -or !$signature.TimeStamperCertificate -or
      $signature.SignerCertificate.GetCertHashString([System.Security.Cryptography.HashAlgorithmName]::SHA256) -ne $env:WIN_SIGNER_SHA256) {
    throw 'Windows publisher or timestamp mismatch'
  }
}
$sha = (Get-FileHash $installer.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
$sha512 = [Convert]::ToBase64String([Convert]::FromHexString((Get-FileHash $installer.FullName -Algorithm SHA512).Hash))
"$sha  $name" | Set-Content -LiteralPath release/SHA256SUMS.txt -Encoding ascii
@(
  "version: '$version'"
  'files:'
  "  - url: '$name'"
  "    sha512: '$sha512'"
  "    size: $($installer.Length)"
  "path: '$name'"
  "sha512: '$sha512'"
  "releaseDate: '$([DateTime]::UtcNow.ToString('o'))'"
) | Set-Content -LiteralPath release/latest.yml -Encoding utf8
"verified=$sha" >> $env:GITHUB_OUTPUT
