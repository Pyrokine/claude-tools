import { Duplex } from 'node:stream'

interface ClosableStream {
    destroy(): unknown
    close?(): unknown
}

interface BufferedChannel extends Duplex {
    close(): void
    _chunk?: Buffer
    _chunkcb?: (error?: Error) => void
    _waitWindow: boolean
}

export function abortSshChannel(stream: ClosableStream | undefined): void {
    if (!stream) {
        return
    }
    if (
        stream instanceof Duplex &&
        '_chunk' in stream &&
        '_waitWindow' in stream &&
        'outgoing' in stream &&
        'close' in stream &&
        typeof stream.close === 'function'
    ) {
        const channel = stream as BufferedChannel
        // ssh2 2.x destroy() flushes ended input; discard its pending write before closing this channel.
        const callback = channel.writableLength > 0 ? channel._chunkcb : undefined
        channel._chunk = undefined
        channel._chunkcb = undefined
        channel._waitWindow = false
        try {
            channel.close()
        } finally {
            Duplex.prototype.destroy.call(channel)
            callback?.(new Error('SSH channel closed before input was delivered'))
        }
    } else {
        try {
            if ('close' in stream && typeof stream.close === 'function') {
                stream.close()
            }
        } finally {
            stream.destroy()
        }
    }
}
