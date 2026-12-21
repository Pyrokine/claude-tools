import * as path from 'node:path'
import { escapeShellArg } from './tools/utils.js'
import type { CommandShell, RemotePathStyle, RemotePlatform } from './types.js'

export function remotePathModule(style: RemotePathStyle): typeof path.posix | typeof path.win32 {
    return style === 'win32' ? path.win32 : path.posix
}

export function remoteJoin(style: RemotePathStyle, parent: string, child: string): string {
    const joined = remotePathModule(style).join(parent, child)
    return style === 'sftp-posix' && parent.startsWith('//') ? `/${joined}` : joined
}

export function remoteDirname(style: RemotePathStyle, remotePath: string): string {
    const parent = remotePathModule(style).dirname(remotePath)
    return style === 'sftp-posix' && remotePath.startsWith('//') && parent.startsWith('/') && !parent.startsWith('//')
        ? `/${parent}`
        : parent
}

export function remoteNormalize(style: RemotePathStyle, remotePath: string): string {
    const normalized = remotePathModule(style).normalize(remotePath)
    return style === 'sftp-posix' && remotePath.startsWith('//') ? `/${normalized}` : normalized
}

export function remotePathStyle(platform: RemotePlatform, style?: RemotePathStyle): RemotePathStyle {
    return style ?? (platform === 'windows' ? 'win32' : 'posix')
}

export function sftpPath(remotePath: string, style: RemotePathStyle): string {
    if (style !== 'sftp-posix') {
        return remotePath
    }
    if (/^[a-zA-Z]:[\\/]/.test(remotePath)) {
        return `/${remotePath[0].toUpperCase()}:${remotePath.slice(2).replace(/\\/g, '/')}`
    }
    if (remotePath.startsWith('\\\\')) {
        return `//${remotePath.slice(2).replace(/\\/g, '/')}`
    }
    return remotePath.replace(/\\/g, '/')
}

export function remoteShellPath(remotePath: string, style: RemotePathStyle): string {
    if (style !== 'sftp-posix') {
        return remotePath
    }
    const drive = /^\/(?<drive>[a-zA-Z]):(?:\/(?<path>.*))?$/.exec(remotePath)
    if (drive) {
        return `${drive[1].toUpperCase()}:\\${(drive[2] ?? '').replace(/\//g, '\\')}`
    }
    if (/^\/\/[^/]+\/[^/]+/.test(remotePath)) {
        return `\\\\${remotePath.slice(2).replace(/\//g, '\\')}`
    }
    throw new Error('Windows shell path cannot be derived from this SFTP path; use a drive or UNC path')
}

export function quotePowershell(value: string): string {
    return `'${value.replace(/'/g, "''")}'`
}

export function encodedPowershell(script: string): string {
    return (
        'powershell.exe -NoProfile -NonInteractive -EncodedCommand ' +
        `${Buffer.from(script, 'utf16le').toString('base64')}`
    )
}

export function windowsRsyncCommand(
    executable: string,
    withJob = false,
    marker?: string,
    resolveWithPowerShell = false
): { shellCommand: string; args: string[] } {
    // 独立 stdout 管道提供 Cygwin 非阻塞写入所需的属性查询权限
    const script = [
        "$ErrorActionPreference = 'Stop'",
        '$started = $false',
        'try {',
        ...(withJob
            ? [
                  `Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class McpRsyncJob {
    [StructLayout(LayoutKind.Sequential)] public struct BasicLimits {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] public struct IoCounters {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount;
        public ulong ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] public struct ExtendedLimits {
        public BasicLimits BasicLimitInformation;
        public IoCounters IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
    private static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(IntPtr job, int informationClass, ref ExtendedLimits limits, uint length);
    [DllImport("kernel32.dll", SetLastError=true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError=true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseHandle(IntPtr handle);
    public static IntPtr Create() {
        var job = CreateJobObjectW(IntPtr.Zero, null);
        if (job == IntPtr.Zero) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
        var limits = new ExtendedLimits();
        limits.BasicLimitInformation.LimitFlags = 0x2000;
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(ExtendedLimits))) ||
            !AssignProcessToJobObject(job, GetCurrentProcess())) {
            int error = Marshal.GetLastWin32Error();
            CloseHandle(job);
            throw new Win32Exception(error);
        }
        return job;
    }
}
'@
# 句柄由启动器退出时关闭，保留实际退出码并结束本地后代
$job = [McpRsyncJob]::Create()`,
              ]
            : []),
        '$arguments = [Environment]::GetCommandLineArgs()',
        '$quotedArguments = for ($index = 5; $index -lt $arguments.Length; ++$index) {',
        '    $argument = $arguments[$index]',
        `    $value = [regex]::Replace([string]$argument, '(\\\\*)"', '$1$1\\"')`,
        `    '"' + [regex]::Replace($value, '(\\\\+)$', '$1$1') + '"'`,
        '}',
        '$startInfo = New-Object System.Diagnostics.ProcessStartInfo',
        `$startInfo.FileName = ${
            resolveWithPowerShell && path.win32.basename(executable) === executable
                ? `(Get-Command -ErrorAction Stop -Name ${quotePowershell(executable)}).Source`
                : quotePowershell(executable)
        }`,
        "$startInfo.Arguments = $quotedArguments -join ' '",
        '$startInfo.UseShellExecute = $false',
        '$startInfo.RedirectStandardOutput = $true',
        '$process = New-Object System.Diagnostics.Process',
        '$process.StartInfo = $startInfo',
        '$exitCode = 1',
        'try {',
        '    $started = $process.Start()',
        "    if (-not $started) { throw 'The child process did not start' }",
        ...(marker ? [`    [Console]::Error.Write(${quotePowershell(`\x1e${marker}:started\x1f`)})`] : []),
        ...(withJob
            ? [
                  '    $copy = $process.StandardOutput.BaseStream.CopyToAsync([Console]::OpenStandardOutput())',
                  '    $process.WaitForExit()',
                  '    $exitCode = $process.ExitCode',
                  ...(marker
                      ? [`    [Console]::Error.Write(${quotePowershell(`\x1e${marker}:exit:`)} + $exitCode + [char]31)`]
                      : []),
                  '    $null = $copy.GetAwaiter().GetResult()',
              ]
            : [
                  '    $process.StandardOutput.BaseStream.CopyTo([Console]::OpenStandardOutput())',
                  '    $process.WaitForExit()',
                  '    $exitCode = $process.ExitCode',
              ]),
        '} finally {',
        '    if ($started -and -not $process.HasExited) {',
        '        $process.Kill()',
        '        $process.WaitForExit()',
        '    }',
        '    $process.Dispose()',
        '}',
        ...(withJob ? ['[GC]::KeepAlive($job)'] : []),
        '} catch {',
        ...(marker
            ? [`    if (-not $started) { [Console]::Error.Write(${quotePowershell(`\x1e${marker}:failed\x1f`)}) }`]
            : []),
        '    throw',
        '}',
        'exit $exitCode',
    ].join('\n')
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    // 原生 argv 负责参数边界，命令尾部按注释处理
    const command = `& ([scriptblock]::Create([Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}')))); #`
    return {
        shellCommand: `powershell.exe -NoProfile -NonInteractive -Command "${command}"`,
        args: ['-NoProfile', '-NonInteractive', '-Command', command],
    }
}

export function windowsCaseSemanticsScript(parent: string): string {
    // SMB shares can reject FileCaseSensitiveInfo even when ordinal comparison already rules out a collision.
    return (
        "$ErrorActionPreference = 'Stop'\n" +
        "Add-Type -TypeDefinition @'\n" +
        'using System;\n' +
        'using System.ComponentModel;\n' +
        'using System.Runtime.InteropServices;\n' +
        'using Microsoft.Win32.SafeHandles;\n' +
        'public static class McpCaseSemantics {\n' +
        '    [StructLayout(LayoutKind.Sequential)]\n' +
        '    public struct FILE_CASE_SENSITIVE_INFO { public uint Flags; }\n' +
        '    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = ' +
        'true, ExactSpelling = true)]\n' +
        '    public static extern SafeFileHandle CreateFileW(string path, uint ' +
        'access, uint share, IntPtr security, uint disposition, uint attributes, ' +
        'IntPtr template);\n' +
        '    [DllImport("kernel32.dll", SetLastError = true)]\n' +
        '    [return: MarshalAs(UnmanagedType.Bool)]\n' +
        '    public static extern bool ' +
        'GetFileInformationByHandleEx(SafeFileHandle handle, int infoClass, out ' +
        'FILE_CASE_SENSITIVE_INFO info, uint size);\n' +
        '    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = ' +
        'true, ExactSpelling = true)]\n' +
        '    public static extern int CompareStringOrdinal(string left, int ' +
        'leftLength, string right, int rightLength, ' +
        '[MarshalAs(UnmanagedType.Bool)] bool ignoreCase);\n' +
        '    private static int Compare(string left, string right) {\n' +
        '        int result = CompareStringOrdinal(left, left.Length, right, ' +
        'right.Length, true);\n' +
        '        if (result == 0) { throw new ' +
        'Win32Exception(Marshal.GetLastWin32Error()); }\n' +
        '        return result - 2;\n' +
        '    }\n' +
        '    public static uint DirectoryFlags(string parent) {\n' +
        '        // FILE_READ_ATTRIBUTES; FILE_SHARE_READ | WRITE | DELETE; ' +
        'OPEN_EXISTING; NORMAL | BACKUP_SEMANTICS.\n' +
        '        using (SafeFileHandle handle = CreateFileW(parent, 128, 7, ' +
        'IntPtr.Zero, 3, 128 | 33554432, IntPtr.Zero)) {\n' +
        '            if (handle.IsInvalid) { throw new ' +
        'Win32Exception(Marshal.GetLastWin32Error()); }\n' +
        '            FILE_CASE_SENSITIVE_INFO info;\n' +
        '            if (!GetFileInformationByHandleEx(handle, 23, out info, 4)) ' +
        '{ throw new Win32Exception(Marshal.GetLastWin32Error()); }\n' +
        '            return info.Flags;\n' +
        '        }\n' +
        '    }\n' +
        '    public static string[] Collision(string[] names) {\n' +
        '        Array.Sort(names, Compare);\n' +
        '        for (int i = 1; i < names.Length; ++i) {\n' +
        '            if (Compare(names[i - 1], names[i]) == 0) { return new ' +
        'string[] { names[i - 1], names[i] }; }\n' +
        '        }\n' +
        '        return null;\n' +
        '    }\n' +
        '}\n' +
        "'@\n" +
        '$parent = ' +
        `${quotePowershell(parent)}` +
        '\n' +
        "if (-not [System.IO.Directory]::Exists($parent)) { throw 'candidate " +
        "parent directory does not exist' }\n" +
        '$names = [string[]](ConvertFrom-Json ' +
        '([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String(' +
        '[Console]::In.ReadLine()))))\n' +
        '$collision = [McpCaseSemantics]::Collision($names)\n' +
        "if ($null -eq $collision) { return 'distinct' }\n" +
        '$caseSensitive = ([McpCaseSemantics]::DirectoryFlags($parent) -band 1) ' +
        '-ne 0\n' +
        'if ($caseSensitive) { $collision = $null }\n' +
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n' +
        '@{ caseSensitive = $caseSensitive; collision = $collision } | ' +
        'ConvertTo-Json -Compress'
    )
}

export function powershellCommandBlock(command: string): string {
    // Windows PowerShell 5.1 resets $? when a script block returns to its caller.
    return `& { ${command}\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }\n}`
}

export function buildRemoteCommand(
    command: string,
    shell: CommandShell,
    cwd: string | undefined,
    env: Record<string, string>
): string {
    const validKey = /^[a-zA-Z_][a-zA-Z0-9_]*$/
    for (const key of Object.keys(env)) {
        if (!validKey.test(key)) {
            throw new Error(`Invalid environment variable name: ${key}`)
        }
    }
    if (shell === 'powershell') {
        const setup = [
            ...(cwd ? [`Set-Location -LiteralPath ${quotePowershell(cwd)}; if (-not $?) { throw 'cwd failed' }`] : []),
            ...Object.entries(env).map(([key, value]) => `$env:${key} = ${quotePowershell(value)}`),
        ]
        return encodedPowershell([...setup, powershellCommandBlock(command)].join('; '))
    }
    if (shell === 'cmd') {
        if (!cwd && Object.keys(env).length === 0) {
            return `cmd.exe /D /V:OFF /S /C "${command}"`
        }
        const setup = [
            ...(cwd ? [`Set-Location -LiteralPath ${quotePowershell(cwd)}`] : []),
            ...Object.entries(env).map(([key, value]) => `$env:${key} = ${quotePowershell(value)}`),
        ]
        return encodedPowershell(
            "$ErrorActionPreference = 'Stop'; " +
                `${setup.join('; ')}` +
                '; & cmd.exe /D /V:OFF /S /C ' +
                `${quotePowershell(command)}` +
                '; exit $LASTEXITCODE'
        )
    }
    const setup = [
        ...(cwd ? [`cd ${escapeShellArg(cwd)}`] : []),
        ...Object.entries(env).map(([key, value]) => `export ${key}=${escapeShellArg(value)}`),
    ]
    return setup.length ? `${setup.join(' && ')} && eval ${escapeShellArg(command)}` : command
}
