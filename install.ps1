# Downloads the software factory and installs it into ~/.claude.
#   $env:FACTORY_REF        branch, tag or commit to install (default: main)
#   $env:FACTORY_REPO_URL   a fork or mirror to install from
#   $env:FACTORY_ARGS       passed on to install.mjs, such as --dry-run or --uninstall

# A function, so a cut-off download cannot run half a script and "irm | iex" leaves nothing behind.
function Install-SoftwareFactory {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $repo = if ($env:FACTORY_REPO_URL) { $env:FACTORY_REPO_URL } else { 'https://github.com/soCallmeAdityaKumar/Software-Factory' }
  $ref = if ($env:FACTORY_REF) { $env:FACTORY_REF } else { 'main' }
  # Typed as an array: a single argument would otherwise become a string and be passed letter by letter.
  [string[]]$extra = @("$env:FACTORY_ARGS" -split '\s+' | Where-Object { $_ })
  foreach ($tool in 'node', 'git') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "Please install $tool first, then run this again." }
  }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('factory-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading $repo ($ref)"
    Invoke-WebRequest -UseBasicParsing -Uri "$repo/archive/$ref.zip" -OutFile (Join-Path $tmp 'factory.zip')
    Expand-Archive -Path (Join-Path $tmp 'factory.zip') -DestinationPath (Join-Path $tmp 'src')
    $root = (Get-ChildItem -Directory (Join-Path $tmp 'src') | Select-Object -First 1).FullName
    & node (Join-Path $root 'install.mjs') @extra
    if ($LASTEXITCODE -ne 0) { throw 'The installation did not finish. See the message above.' }
  } finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  }
}

Install-SoftwareFactory
