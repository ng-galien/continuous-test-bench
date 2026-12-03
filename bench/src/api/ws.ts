import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Taille maximale par défaut d'un message WebSocket entrant (2 Mio). */
export const defaultMaxWsBytes = 2 * 1024 * 1024;

export type WsState = 'open' | 'closing' | 'closed';

/** Clé Sec-WebSocket-Accept conforme RFC 6455 §4.2.2. */
export function acceptKey(clientKey: string): string {
  return crypto.createHash('sha1').update(clientKey + WS_GUID, 'latin1').digest('base64');
}

/** Encode une trame RFC 6455 (client masqué, serveur non masqué). */
export function encodeFrame(opcode: number, payload: Buffer, masked: boolean): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 65535) headerLen += 2;
  else if (len > 65535) headerLen += 8;
  if (masked) headerLen += 4;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  const maskBit = masked ? 0x80 : 0x00;

  let offset = 2;
  if (len < 126) {
    out[1] = maskBit | len;
  } else if (len <= 65535) {
    out[1] = maskBit | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = maskBit | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  if (masked) {
    const mask = crypto.randomBytes(4);
    mask.copy(out, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      out[offset + i] = payload[i]! ^ mask[i & 3]!;
    }
  } else {
    payload.copy(out, offset);
  }
  return out;
}

/** Connexion WebSocket RFC 6455 sur un socket Node (serveur ou client). */
export class WsConnection extends EventEmitter {
  private socket: Duplex;
  private isServer: boolean;
  private maxBytes: number;
  private buffer: Buffer = Buffer.alloc(0);
  private fragments: Buffer[] = [];
  private fragmentBytes = 0;
  private fragmentOpcode: number | null = null;
  private state: WsState = 'open';
  private closedEmitted = false;
  private closeCode = 1006;
  private closeReason = '';

  constructor(socket: Duplex, options: { isServer: boolean; maxBytes?: number; head?: Buffer }) {
    super();
    this.socket = socket;
    this.isServer = options.isServer;
    this.maxBytes = options.maxBytes ?? defaultMaxWsBytes;

    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (err: Error) => {
      if (this.listenerCount('error') > 0) this.emit('error', err);
    });
    socket.on('close', () => this.finishClose());
    socket.on('end', () => this.finishClose());

    if (options.head && options.head.length > 0) {
      queueMicrotask(() => this.onData(options.head!));
    }
  }

  get readyState(): WsState {
    return this.state;
  }

  sendText(text: string): boolean {
    if (this.state !== 'open') return false;
    const payload = Buffer.from(text, 'utf8');
    try {
      this.socket.write(encodeFrame(0x01, payload, !this.isServer));
      return true;
    } catch {
      return false;
    }
  }

  ping(payload: Buffer | string = Buffer.alloc(0)): boolean {
    if (this.state !== 'open') return false;
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    try {
      this.socket.write(encodeFrame(0x09, buf.subarray(0, 125), !this.isServer));
      return true;
    } catch {
      return false;
    }
  }

  close(code = 1000, reason = ''): void {
    if (this.state === 'closed') return;
    const wasOpen = this.state === 'open';
    this.state = 'closing';
    this.closeCode = code;
    this.closeReason = reason;
    if (wasOpen) {
      const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 123);
      const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      try {
        this.socket.write(encodeFrame(0x08, payload, !this.isServer));
      } catch {}
    }
    try {
      this.socket.end();
    } catch {}
  }

  destroy(): void {
    this.state = 'closed';
    try {
      this.socket.destroy();
    } catch {}
    this.finishClose();
  }

  private finishClose(): void {
    this.state = 'closed';
    if (this.closedEmitted) return;
    this.closedEmitted = true;
    this.emit('close', this.closeCode, this.closeReason);
  }

  private failProtocol(code: number, reason: string): void {
    this.close(code, reason);
    try {
      this.socket.destroy();
    } catch {}
  }

  private onData(chunk: Buffer): void {
    if (this.state === 'closed') return;
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;

    while (this.buffer.length >= 2 && this.readyState !== 'closed') {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      if (rsv !== 0) return this.failProtocol(1002, 'Bits RSV non supportés.');
      if (this.isServer && !masked) return this.failProtocol(1002, 'Trame client non masquée.');
      if (!this.isServer && masked) return this.failProtocol(1002, 'Trame serveur masquée.');

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(this.maxBytes)) return this.failProtocol(1009, 'Message trop volumineux.');
        payloadLen = Number(big);
        offset = 10;
      }

      if (payloadLen > this.maxBytes) return this.failProtocol(1009, 'Message trop volumineux.');
      const total = offset + (masked ? 4 : 0) + payloadLen;
      if (this.buffer.length < total) return;

      let payload: Buffer;
      if (masked) {
        const mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
        payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = this.buffer[offset + i]! ^ mask[i & 3]!;
        }
      } else {
        payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      }
      this.buffer = this.buffer.subarray(total);

      if (opcode >= 0x08) {
        if (!fin || payloadLen > 125) return this.failProtocol(1002, 'Trame de contrôle invalide.');
        this.handleControl(opcode, payload);
      } else {
        this.handleDataFrame(opcode, fin, payload);
      }
    }
  }

  private handleControl(opcode: number, payload: Buffer): void {
    if (opcode === 0x09) {
      // Ping -> Pong
      try {
        this.socket.write(encodeFrame(0x0a, payload, !this.isServer));
      } catch {}
      return;
    }
    if (opcode === 0x0a) {
      this.emit('pong', payload);
      return;
    }
    if (opcode === 0x08) {
      if (payload.length === 1) return this.failProtocol(1002, 'Trame de fermeture invalide.');
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
      const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
      this.closeCode = code;
      this.closeReason = reason;
      if (this.state === 'open') {
        this.state = 'closing';
        try {
          this.socket.write(encodeFrame(0x08, payload.subarray(0, 2), !this.isServer));
        } catch {}
      }
      try {
        this.socket.end();
      } catch {}
      this.finishClose();
      return;
    }
    this.failProtocol(1002, 'Opcode de contrôle inconnu.');
  }

  private handleDataFrame(opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode === 0x01 || opcode === 0x02) {
      if (this.fragmentOpcode !== null) return this.failProtocol(1002, 'Nouveau message pendant une fragmentation.');
      if (fin) {
        if (opcode !== 0x01) return this.failProtocol(1003, 'Seules les trames texte UTF-8 sont admises.');
        this.emitText(payload);
      } else {
        if (opcode !== 0x01) return this.failProtocol(1003, 'Seules les trames texte UTF-8 sont admises.');
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        this.fragmentBytes = payload.length;
      }
      return;
    }
    if (opcode === 0x00) {
      if (this.fragmentOpcode === null) return this.failProtocol(1002, 'Continuation sans message initial.');
      this.fragmentBytes += payload.length;
      if (this.fragmentBytes > this.maxBytes) return this.failProtocol(1009, 'Message fragmenté trop volumineux.');
      this.fragments.push(payload);
      if (fin) {
        const joined = Buffer.concat(this.fragments);
        this.fragments = [];
        this.fragmentBytes = 0;
        this.fragmentOpcode = null;
        this.emitText(joined);
      }
      return;
    }
    this.failProtocol(1002, 'Opcode inconnu.');
  }

  private emitText(buf: Buffer): void {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return this.failProtocol(1007, 'UTF-8 invalide.');
    }
    this.emit('message', text);
  }
}

/** Répond à un upgrade HTTP refusé par une réponse HTTP complète puis ferme le socket. */
export function rejectUpgrade(socket: Duplex, status: number, body: unknown): void {
  const reason = http.STATUS_CODES[status] ?? 'Error';
  const json = JSON.stringify(body);
  const res =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    `Content-Type: application/json; charset=utf-8\r\n` +
    `Cache-Control: no-store\r\n` +
    `Connection: close\r\n` +
    `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
  try {
    socket.end(res);
  } catch {
    try {
      socket.destroy();
    } catch {}
  }
}

/** Accomplit le handshake serveur RFC 6455 et retourne la connexion WebSocket prête. */
export function upgradeWebSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer, maxBytes = defaultMaxWsBytes): WsConnection | null {
  const upgrade = String(req.headers.upgrade ?? '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  const version = req.headers['sec-websocket-version'];
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim() || version !== '13') {
    rejectUpgrade(socket, 400, { error: { code: 'invalid_parameter', message: 'Requête WebSocket RFC 6455 (version 13) attendue.' } });
    return null;
  }
  const accept = acceptKey(key.trim());
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '',
    '',
  ].join('\r\n');
  socket.write(headers);
  return new WsConnection(socket, { isServer: true, maxBytes, head });
}

/** Ouvre une connexion cliente WebSocket RFC 6455 sur ws:// ou wss:// avec en-têtes personnalisés (ex. Authorization). */
export function connectWebSocket(
  rawUrl: string,
  options: { headers?: Record<string, string>; timeoutMs?: number; maxBytes?: number } = {},
): Promise<WsConnection> {
  return new Promise((resolve, reject) => {
    let url: URL;
    try {
      url = new URL(rawUrl);
    } catch {
      return reject(new Error(`Adresse WebSocket invalide : ${rawUrl}.`));
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      return reject(new Error(`Protocole WebSocket attendu (ws:// ou wss://) : ${rawUrl}.`));
    }
    const key = crypto.randomBytes(16).toString('base64');
    const expectedAccept = acceptKey(key);
    const mod = url.protocol === 'wss:' ? https : http;
    let settled = false;
    const finish = (err: Error | null, conn?: WsConnection) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err);
      else resolve(conn!);
    };

    const req = mod.request({
      protocol: url.protocol === 'wss:' ? 'https:' : 'http:',
      hostname: url.hostname,
      port: url.port || (url.protocol === 'wss:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
        ...(options.headers ?? {}),
      },
    });

    const timeoutMs = options.timeoutMs ?? 10000;
    const timer = setTimeout(() => {
      req.destroy();
      finish(new Error(`Délai de connexion WebSocket dépassé (${timeoutMs} ms) : ${rawUrl}.`));
    }, timeoutMs);
    timer.unref?.();

    req.on('upgrade', (res, socket, head) => {
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        return finish(new Error('Handshake WebSocket invalide : Sec-WebSocket-Accept incorrect.'));
      }
      finish(null, new WsConnection(socket, { isServer: false, maxBytes: options.maxBytes, head }));
    });

    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const detail = Buffer.concat(chunks).toString('utf8').slice(0, 300);
        finish(new Error(`Upgrade WebSocket refusé (HTTP ${res.statusCode})${detail ? ` : ${detail}` : ''}.`));
      });
    });

    req.on('error', (err) => finish(err));
    req.end();
  });
}
