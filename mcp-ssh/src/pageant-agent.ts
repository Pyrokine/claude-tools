import { execFile, type ChildProcess } from 'node:child_process'
import { Duplex } from 'node:stream'
import ssh2 from 'ssh2'
import { getWindowsPowerShellEnv } from './windows-acl.js'

const MAX_AGENT_PACKET = 8192
const PAGEANT_BRIDGE = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
public static class PageantBridge {
    [StructLayout(LayoutKind.Sequential)]
    struct CopyData { public UIntPtr Tag; public int Length; public IntPtr Data; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr FindWindow(string className, string windowName);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr sender,
        ref CopyData data, uint flags, uint timeout, out UIntPtr result);
    static void Read(Stream stream, byte[] data) {
        int offset = 0;
        while (offset < data.Length) {
            int count = stream.Read(data, offset, data.Length - offset);
            if (count == 0) throw new IOException("Incomplete Pageant request");
            offset += count;
        }
    }
    static int Length(byte[] header) {
        uint length = ((uint)header[0] << 24) | ((uint)header[1] << 16)
            | ((uint)header[2] << 8) | header[3];
        if (length == 0 || length > 8188) throw new IOException("Invalid Pageant packet length");
        return (int)length;
    }
    public static void Exchange(uint timeout) {
        IntPtr window = FindWindow("Pageant", "Pageant");
        if (window == IntPtr.Zero) throw new IOException("Pageant is not running");
        Stream input = Console.OpenStandardInput();
        byte[] header = new byte[4];
        Read(input, header);
        byte[] request = new byte[Length(header)];
        Read(input, request);
        string name = "PageantRequest" + Guid.NewGuid().ToString("N");
        using (MemoryMappedFile map = MemoryMappedFile.CreateNew(name, 8192))
        using (MemoryMappedViewAccessor view = map.CreateViewAccessor()) {
            view.WriteArray(0, header, 0, header.Length);
            view.WriteArray(4, request, 0, request.Length);
            IntPtr namePtr = Marshal.StringToHGlobalAnsi(name);
            try {
                CopyData data = new CopyData { Tag = new UIntPtr(0x804e50baU), Length = name.Length + 1, Data = namePtr };
                UIntPtr result;
                if (SendMessageTimeout(window, 0x4a, IntPtr.Zero, ref data, 0x22, timeout, out result) == IntPtr.Zero)
                    throw new IOException("Pageant window request failed or timed out");
                if (result == UIntPtr.Zero) throw new IOException("Pageant refused the agent request");
                view.ReadArray(0, header, 0, header.Length);
                byte[] response = new byte[Length(header)];
                view.ReadArray(4, response, 0, response.Length);
                Stream output = Console.OpenStandardOutput();
                output.Write(header, 0, header.Length);
                output.Write(response, 0, response.Length);
                output.Flush();
            } finally { Marshal.FreeHGlobal(namePtr); }
        }
    }
}
'@
try { [PageantBridge]::Exchange(TIMEOUT_MS) } catch { [Console]::Error.WriteLine($_.Exception.GetBaseException().Message); exit 1 }
`

class PageantSocket extends Duplex {
    private packet = Buffer.alloc(0)
    private readonly cancellation = new AbortController()

    constructor(
        private readonly signal: AbortSignal,
        private readonly deadline: () => number,
        private readonly track: (child: ChildProcess) => void
    ) {
        super()
    }

    override _read(): void {}

    override _write(data: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        if (this.packet.length + data.length > MAX_AGENT_PACKET) {
            callback(new Error('Pageant agent request exceeds the packet limit'))
            return
        }
        this.packet = Buffer.concat([this.packet, data])
        if (this.packet.length >= 4 && this.packet.readUInt32BE(0) > MAX_AGENT_PACKET - 4) {
            callback(new Error('Pageant agent request exceeds the packet limit'))
            return
        }
        if (this.packet.length < 4 || this.packet.length < this.packet.readUInt32BE(0) + 4) {
            callback()
            return
        }
        if (this.packet.length !== this.packet.readUInt32BE(0) + 4) {
            callback(new Error('Unexpected multiple Pageant requests'))
            return
        }
        const timeout = this.deadline() - Date.now()
        if (this.signal.aborted || timeout <= 0) {
            callback(new Error('Pageant authentication was cancelled or timed out'))
            return
        }
        const script = PAGEANT_BRIDGE.replace('TIMEOUT_MS', String(Math.max(1, Math.ceil(timeout))))
        const child = execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
            {
                encoding: 'buffer',
                windowsHide: true,
                env: getWindowsPowerShellEnv(),
                timeout,
                maxBuffer: MAX_AGENT_PACKET,
                signal: AbortSignal.any([this.signal, this.cancellation.signal]),
            },
            (error, stdout) => {
                if (error) {
                    // execFile errors include argv and stderr; return only the transport outcome.
                    callback(new Error('Pageant window authentication failed, was cancelled, or timed out'))
                    return
                }
                if (
                    stdout.length < 5 ||
                    stdout.length > MAX_AGENT_PACKET ||
                    stdout.readUInt32BE(0) + 4 !== stdout.length
                ) {
                    callback(new Error('Pageant returned an invalid agent packet'))
                    return
                }
                this.push(stdout)
                callback()
            }
        )
        this.track(child)
        child.stdin!.on('error', () => this.cancellation.abort())
        child.stdin!.end(this.packet)
        this.packet = Buffer.alloc(0)
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        this.packet = Buffer.alloc(0)
        this.cancellation.abort()
        callback(error)
    }
}

export class PageantAgent extends ssh2.OpenSSHAgent {
    constructor(
        private readonly signal: AbortSignal,
        private readonly deadline: () => number,
        private readonly track: (child: ChildProcess) => void
    ) {
        super('pageant')
    }

    override getStream(callback: (error: Error | null, stream?: Duplex) => void): void {
        if (this.signal.aborted || this.deadline() <= Date.now()) {
            callback(new Error('Pageant authentication was cancelled or timed out'))
            return
        }
        callback(null, new PageantSocket(this.signal, this.deadline, this.track))
    }
}
