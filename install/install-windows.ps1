#Requires -Version 5.1
<#
.SYNOPSIS
    把 Multi-Liquify 的两个脚本安装到 Photoshop 的 Presets/Scripts 目录。

.DESCRIPTION
    默认扫描 C:\Program Files\Adobe\Adobe Photoshop*，找到几个版本就装几个。
    安装后重启 Photoshop，在「文件 > 脚本」中使用。

    写 C:\Program Files 需要管理员权限；请用“以管理员身份运行”的 PowerShell。

.PARAMETER PhotoshopRoot
    Adobe 安装根目录，默认 C:\Program Files\Adobe。

.PARAMETER Uninstall
    删除已安装的两个脚本。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install-windows.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install-windows.ps1 -PhotoshopRoot "D:\Adobe"

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File install-windows.ps1 -Uninstall
#>
param(
    [string]$PhotoshopRoot = "C:\Program Files\Adobe",
    [switch]$Uninstall
)

$ErrorActionPreference = "Stop"

$files = @("Multi-Liquify.jsx", "Multi-Liquify-Undo.jsx")
$scripts = Join-Path $PSScriptRoot "..\scripts"

if (-not (Test-Path -LiteralPath $scripts)) {
    Write-Host "找不到 scripts 目录：$scripts" -ForegroundColor Red
    exit 1
}
$scripts = (Resolve-Path -LiteralPath $scripts).Path

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)

$targets = @(Get-ChildItem -LiteralPath $PhotoshopRoot -Directory -Filter "Adobe Photoshop*" -ErrorAction SilentlyContinue)

if ($targets.Count -eq 0) {
    Write-Host "没有在 $PhotoshopRoot 下找到 Adobe Photoshop* 目录。" -ForegroundColor Yellow
    Write-Host "可以用 -PhotoshopRoot 指定安装根目录，或手动复制 scripts 下的 .jsx 文件。"
    exit 1
}

$installed = 0

foreach ($ps in $targets) {
    $dst = Join-Path $ps.FullName "Presets\Scripts"

    if (-not (Test-Path -LiteralPath $dst)) {
        Write-Host ("跳过（没有 Presets\Scripts）：" + $ps.FullName) -ForegroundColor Yellow
        continue
    }

    if ($Uninstall) {
        foreach ($f in $files) {
            $p = Join-Path $dst $f
            if (Test-Path -LiteralPath $p) {
                Remove-Item -LiteralPath $p -Force
                Write-Host ("已删除 " + $p)
            }
        }
        continue
    }

    foreach ($f in $files) {
        Copy-Item -LiteralPath (Join-Path $scripts $f) -Destination (Join-Path $dst $f) -Force
    }
    Write-Host ("已安装到 " + $dst) -ForegroundColor Green
    $installed++
}

if (-not $Uninstall -and $installed -gt 0) {
    Write-Host ""
    Write-Host "重启 Photoshop，然后在「文件 > 脚本」里找到："
    Write-Host "  Multi-Liquify.jsx        液化并批量套用"
    Write-Host "  Multi-Liquify-Undo.jsx   撤回上一次批量液化"
    Write-Host ""
    Write-Host "快捷键：编辑 > 键盘快捷键 > 应用程序菜单 > 文件 > 脚本。"
}

if (-not $Uninstall -and -not $isAdmin) {
    Write-Host ""
    Write-Host "提示：当前不是管理员权限；如果上面出现“访问被拒绝”，请用管理员 PowerShell 重新运行。" -ForegroundColor Yellow
}
