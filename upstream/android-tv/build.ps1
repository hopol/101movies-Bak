param(
  [switch]$DebugBuild
)

$ErrorActionPreference = "Stop"

$ProjectDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent $ProjectDir
$SdkEnv = Join-Path $RepoRoot ".android-sdk\env.ps1"
if (-not (Test-Path $SdkEnv)) {
  throw "Portable Android SDK not found at $SdkEnv"
}
. $SdkEnv

$BuildToolsDir = Join-Path $env:ANDROID_SDK_ROOT "build-tools\35.0.1"
$AndroidJar = Join-Path $env:ANDROID_SDK_ROOT "platforms\android-35\android.jar"
$Aapt2 = Join-Path $BuildToolsDir "aapt2.exe"
$ZipAlign = Join-Path $BuildToolsDir "zipalign.exe"
$D8 = Join-Path $BuildToolsDir "d8.bat"
$ApkSigner = Join-Path $BuildToolsDir "apksigner.bat"
$Javac = Join-Path $env:JAVA_HOME "bin\javac.exe"
$Jar = Join-Path $env:JAVA_HOME "bin\jar.exe"
$Keytool = Join-Path $env:JAVA_HOME "bin\keytool.exe"

$BuildDir = Join-Path $ProjectDir "build"
$GenDir = Join-Path $BuildDir "gen"
$ClassesDir = Join-Path $BuildDir "classes"
$DexDir = Join-Path $BuildDir "dex"
$ResDir = Join-Path $ProjectDir "res"
$SrcDir = Join-Path $ProjectDir "src"
$Manifest = Join-Path $ProjectDir "AndroidManifest.xml"
$ResZip = Join-Path $BuildDir "compiled_res.zip"
$UnalignedApk = Join-Path $BuildDir "unaligned.apk"
$AlignedApk = Join-Path $BuildDir "aligned.apk"

if (Test-Path $BuildDir) {
  Remove-Item $BuildDir -Recurse -Force
}
New-Item -ItemType Directory -Force -Path $BuildDir, $GenDir, $ClassesDir, $DexDir | Out-Null

# 1. Regenerate banner/icon PNGs if missing
$BannerCheck = Join-Path $ResDir "drawable-xhdpi\tv_banner.png"
if (-not (Test-Path $BannerCheck)) {
  node (Join-Path $ProjectDir "scripts\generate-assets.mjs")
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

# 2. Compile and link Android resources
& $Aapt2 compile --dir $ResDir -o $ResZip
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

& $Aapt2 link -I $AndroidJar --manifest $Manifest --java $GenDir -o $UnalignedApk $ResZip
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 3. Compile Java sources + generated R.java cleanly targeting Java 8 bytecode
$JavaFiles = @(
  @(Get-ChildItem $GenDir -Recurse -Filter "*.java" | ForEach-Object { $_.FullName }) +
  @(Get-ChildItem $SrcDir -Recurse -Filter "*.java" | ForEach-Object { $_.FullName })
)
& $Javac -encoding UTF-8 -source 1.8 -target 1.8 -Xlint:-options -classpath $AndroidJar -d $ClassesDir @JavaFiles
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 4. Dex all compiled classes (including anonymous/inner $ classes)
$ClassFiles = @(Get-ChildItem $ClassesDir -Recurse -Filter "*.class" | ForEach-Object { $_.FullName })
$D8Mode = if ($DebugBuild) { "--debug" } else { "--release" }
& $D8 $D8Mode --min-api 21 --lib $AndroidJar --output $DexDir @ClassFiles
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 5. Add classes.dex into the APK archive, then align on 4-byte boundary
Push-Location $DexDir
try {
  & $Jar uf $UnalignedApk "classes.dex"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  Pop-Location
}

& $ZipAlign -p -f 4 $UnalignedApk $AlignedApk
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# 6. Resolve signing keystore (.local/.env.android release keystore or fallback debug.keystore)
$KeystorePath = $null
$KeyAlias = "androiddebugkey"
$KeystorePass = "android"
$KeyPass = "android"
$IsReleaseSigned = $false

$LocalAndroidEnv = Join-Path $RepoRoot ".local\.env.android"
if (-not $DebugBuild -and (Test-Path $LocalAndroidEnv)) {
  $kv = @{}
  foreach ($line in Get-Content $LocalAndroidEnv) {
    if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.+?)\s*$') {
      $val = $matches[2].Trim()
      if (($val.StartsWith('"') -and $val.EndsWith('"')) -or ($val.StartsWith("'") -and $val.EndsWith("'"))) {
        if ($val.Length -ge 2) { $val = $val.Substring(1, $val.Length - 2) }
      }
      $kv[$matches[1]] = $val
    }
  }
  if ($kv["ANDROID_KEYSTORE_PATH"]) {
    $rawJks = $kv["ANDROID_KEYSTORE_PATH"]
    $candidateJks = if ([System.IO.Path]::IsPathRooted($rawJks)) { $rawJks } else { Join-Path $RepoRoot $rawJks }
    if (
      (Test-Path $candidateJks) -and
      $kv["ANDROID_KEYSTORE_ALIAS"] -and
      $kv["ANDROID_KEYSTORE_PASS"] -and
      $kv["ANDROID_KEY_PASS"]
    ) {
      $KeystorePath = $candidateJks
      $KeyAlias = $kv["ANDROID_KEYSTORE_ALIAS"]
      $KeystorePass = $kv["ANDROID_KEYSTORE_PASS"]
      $KeyPass = $kv["ANDROID_KEY_PASS"]
      $IsReleaseSigned = $true
    } else {
      Write-Warning "Release keystore entry in .local/.env.android is incomplete or missing; falling back to debug keystore"
    }
  }
}

if (-not $KeystorePath) {
  $KeystorePath = Join-Path $env:TEMP "101movies-tv-debug.keystore"
  if (-not (Test-Path $KeystorePath)) {
    & $Keytool -genkeypair -keystore $KeystorePath -alias $KeyAlias -keyalg RSA -keysize 2048 -validity 3650 -storepass $KeystorePass -keypass $KeyPass -dname "CN=Android Debug,O=Android,C=US" | Out-Null
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
  }
}

$OutName = if ($DebugBuild -or -not $IsReleaseSigned) { "101movies-tv-debug.apk" } else { "101movies-tv-release.apk" }
$FinalApk = Join-Path $BuildDir $OutName

$prevKsPass = $env:APKSIGNER_KS_PASS
$prevKeyPass = $env:APKSIGNER_KEY_PASS
try {
  $env:APKSIGNER_KS_PASS = $KeystorePass
  $env:APKSIGNER_KEY_PASS = $KeyPass
  & $ApkSigner sign --ks $KeystorePath --ks-key-alias $KeyAlias --ks-pass "env:APKSIGNER_KS_PASS" --key-pass "env:APKSIGNER_KEY_PASS" --out $FinalApk $AlignedApk
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
  $env:APKSIGNER_KS_PASS = $prevKsPass
  $env:APKSIGNER_KEY_PASS = $prevKeyPass
}

& $ApkSigner verify --verbose $FinalApk
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$ApkInfo = Get-Item $FinalApk
Write-Host ("Built signed APK: {0} ({1} bytes)" -f $ApkInfo.FullName, $ApkInfo.Length)
