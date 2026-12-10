import { Global, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import * as net from 'node:net';
import { URL } from 'node:url';

class RedisCommandError extends Error {}

type RedisReply = string | number | null | RedisCommandError | RedisReply[];

type PendingRequest = {
  resolve: (value: RedisReply) => void;
  reject: (error: Error) => void;
};

type ParsedUrl = {
  host: string;
  port: number;
  password?: string;
  db: number;
};

const SOCKET_TIMEOUT_MS = 1_000;
const RECONNECT_DELAY_MS = 5_000;
const MAX_PENDING_INVALIDATIONS = 512;
const MAX_MEMORY_ENTRIES = 512;
const MAX_MEMORY_BYTES = 8 * 1024 * 1024;

type MemoryEntry = { value: string; expiresAt?: number; bytes: number };

function parseRedisUrl(): ParsedUrl {
  const rawUrl =
    process.env.REDIS_URL ||
    process.env.REDIS_CONNECTION_STRING ||
    'redis://127.0.0.1:6379/0';

  const parsed = new URL(rawUrl);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || '6379'),
    password: parsed.password || undefined,
    db: Number(parsed.pathname.replace('/', '') || '0'),
  };
}

function encodeCommand(args: Array<string | number>): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${args.length}\r\n`)];

  for (const arg of args) {
    const value = Buffer.from(String(arg));
    chunks.push(Buffer.from(`$${value.length}\r\n`), value, Buffer.from('\r\n'));
  }

  return Buffer.concat(chunks);
}

function readLine(buffer: Buffer, start: number): { line: string; next: number } | null {
  const end = buffer.indexOf('\r\n', start);
  if (end === -1) return null;
  return {
    line: buffer.toString('utf8', start, end),
    next: end + 2,
  };
}

function parseReply(buffer: Buffer, start = 0): { value: RedisReply; next: number } | null {
  if (start >= buffer.length) return null;

  const type = String.fromCharCode(buffer[start]);

  if (type === '+' || type === '-' || type === ':') {
    const line = readLine(buffer, start + 1);
    if (!line) return null;

    if (type === '-') {
      return { value: new RedisCommandError(line.line), next: line.next };
    }

    if (type === ':') {
      return { value: Number(line.line), next: line.next };
    }

    return { value: line.line, next: line.next };
  }

  if (type === '$') {
    const line = readLine(buffer, start + 1);
    if (!line) return null;

    const length = Number(line.line);
    if (Number.isNaN(length)) {
      throw new Error(`Invalid bulk length: ${line.line}`);
    }
    if (length === -1) {
      return { value: null, next: line.next };
    }

    const end = line.next + length;
    if (buffer.length < end + 2) return null;

    return {
      value: buffer.toString('utf8', line.next, end),
      next: end + 2,
    };
  }

  if (type === '*') {
    const line = readLine(buffer, start + 1);
    if (!line) return null;

    const count = Number(line.line);
    if (Number.isNaN(count)) {
      throw new Error(`Invalid array length: ${line.line}`);
    }
    if (count === -1) {
      return { value: null, next: line.next };
    }

    const items: RedisReply[] = [];
    let cursor = line.next;
    for (let i = 0; i < count; i += 1) {
      const parsed = parseReply(buffer, cursor);
      if (!parsed) return null;
      items.push(parsed.value);
      cursor = parsed.next;
    }

    return { value: items, next: cursor };
  }

  throw new Error(`Unsupported Redis reply type: ${type}`);
}

@Global()
@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private readonly parsedUrl = parseRedisUrl();
  private socket: net.Socket | null = null;
  private connectPromise: Promise<net.Socket> | null = null;
  private readonly pending: PendingRequest[] = [];
  private buffer = Buffer.alloc(0);
  private readonly memoryFallback = new Map<string, MemoryEntry>();
  private memoryBytes = 0;
  private readonly redisConfigured = Boolean(
    process.env.REDIS_URL || process.env.REDIS_CONNECTION_STRING,
  );
  private retryAt = 0;
  private readonly invalidations: Array<Array<string | number>> = [];

  onModuleDestroy() {
    this.retryAt = Infinity;
    if (this.socket) {
      this.disconnect(this.socket, new Error('Redis client is shutting down'));
    }
  }

  private async connect(): Promise<net.Socket> {
    if (this.connectPromise) return this.connectPromise;
    if (this.socket?.destroyed === false) return this.socket;
    const socket = net.createConnection({
      host: this.parsedUrl.host,
      port: this.parsedUrl.port,
    });
    this.socket = socket;
    socket.setNoDelay(true);
    socket.setTimeout(SOCKET_TIMEOUT_MS);
    socket.on('timeout', () => {
      this.disconnect(socket, new Error('Redis connection timed out'));
    });
    socket.on('data', (chunk) => {
      if (this.socket !== socket) return;
      try {
        this.handleData(chunk);
      } catch (error) {
        this.disconnect(socket, error as Error);
      }
    });
    socket.on('error', (error) => this.disconnect(socket, error));
    socket.on('end', () =>
      this.disconnect(socket, new Error('Redis closed the connection')),
    );

    this.connectPromise = new Promise<void>((resolve, reject) => {
      socket.once('connect', () => {
        socket.setTimeout(0);
        resolve();
      });
      socket.once('close', () => {
        const error = new Error('Redis socket closed');
        this.disconnect(socket, error);
        reject(error);
      });
    })
      .then(async () => {
        if (this.parsedUrl.password) {
          await this.send(socket, ['AUTH', this.parsedUrl.password]);
        }
        if (Number.isFinite(this.parsedUrl.db) && this.parsedUrl.db > 0) {
          await this.send(socket, ['SELECT', this.parsedUrl.db]);
        }
        // Apply missed invalidations before reading keys written before the outage.
        while (this.invalidations.length > 0) {
          await this.send(socket, this.invalidations[0]);
          this.invalidations.shift();
        }
        if (this.retryAt !== Infinity) {
          this.retryAt = 0;
          this.memoryFallback.clear();
          this.memoryBytes = 0;
        }
        return socket;
      })
      .catch((error) => {
        this.disconnect(socket, error);
        throw error;
      })
      .finally(() => {
        this.connectPromise = null;
      });

    return this.connectPromise;
  }

  private handleData(chunk: Buffer) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.pending.length > 0) {
      const parsed = parseReply(this.buffer);
      if (!parsed) return;

      this.buffer = this.buffer.subarray(parsed.next);
      const request = this.pending.shift();
      if (parsed.value instanceof RedisCommandError) {
        request?.reject(parsed.value);
      } else {
        request?.resolve(parsed.value);
      }
    }
  }

  private disconnect(socket: net.Socket, error: Error) {
    if (this.socket !== socket) return;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    socket.destroy();
    while (this.pending.length > 0) {
      this.pending.shift()?.reject(error);
    }
  }

  private send(socket: net.Socket, args: Array<string | number>): Promise<RedisReply> {
    return new Promise((resolve, reject) => {
      if (socket.destroyed) {
        reject(new Error('Redis socket is not connected'));
        return;
      }
      const timer = setTimeout(() => {
        this.disconnect(socket, new Error('Redis command timed out'));
      }, SOCKET_TIMEOUT_MS);
      this.pending.push({
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      socket.write(encodeCommand(args));
    });
  }

  private async exec(args: Array<string | number>): Promise<RedisReply> {
    if (!this.redisConfigured) return this.execInMemory(args);

    if (Date.now() >= this.retryAt) {
      try {
        const socket = await this.connect();
        return await this.send(socket, args);
      } catch (error) {
        if (
          args[0] === 'SET' &&
          error instanceof RedisCommandError &&
          error.message.startsWith('OOM ')
        ) {
          return null;
        }
        if (this.retryAt === 0) {
          this.logger.warn('Redis is unavailable. Using the in-memory cache.');
        }
        if (this.retryAt !== Infinity) {
          this.retryAt = Date.now() + RECONNECT_DELAY_MS;
        }
        if (this.socket) this.disconnect(this.socket, error as Error);
      }
    }

    if (
      this.retryAt !== Infinity &&
      (args[0] === 'DEL' || args[0] === 'INCR')
    ) {
      if (this.invalidations.length < MAX_PENDING_INVALIDATIONS) {
        this.invalidations.push(args);
      } else {
        this.retryAt = Infinity;
        this.invalidations.length = 0;
        this.logger.warn(
          'Too many missed Redis invalidations. Using the in-memory cache until restart.',
        );
      }
    }

    return this.execInMemory(args);
  }

  private deleteMemory(key: string): boolean {
    const entry = this.memoryFallback.get(key);
    if (!entry) return false;
    this.memoryBytes -= entry.bytes;
    return this.memoryFallback.delete(key);
  }

  private setMemory(key: string, value: string, expiresAt?: number) {
    const bytes = 2 * (key.length + value.length);
    this.deleteMemory(key);
    if (bytes > MAX_MEMORY_BYTES) return;
    for (const [oldKey, entry] of this.memoryFallback) {
      if (
        this.memoryFallback.size < MAX_MEMORY_ENTRIES &&
        this.memoryBytes + bytes <= MAX_MEMORY_BYTES
      ) {
        break;
      }
      // Preserve counters and other non-expiring keys when evicting cached values.
      if (entry.expiresAt !== undefined) this.deleteMemory(oldKey);
    }
    if (
      this.memoryFallback.size < MAX_MEMORY_ENTRIES &&
      this.memoryBytes + bytes <= MAX_MEMORY_BYTES
    ) {
      this.memoryFallback.set(key, { value, expiresAt, bytes });
      this.memoryBytes += bytes;
    }
  }

  private execInMemory(args: Array<string | number>): RedisReply {
    const [command, ...rest] = args;
    const name = String(command).toUpperCase();

    if (name === 'GET') {
      const entry = this.memoryFallback.get(String(rest[0]));
      if (!entry) return null;
      if (entry.expiresAt && entry.expiresAt <= Date.now()) {
        this.deleteMemory(String(rest[0]));
        return null;
      }
      return entry.value;
    }

    if (name === 'SET') {
      const key = String(rest[0]);
      const value = String(rest[1] ?? '');
      const ttlSeconds = Number(rest[3]);
      const expiresAt = ttlSeconds ? Date.now() + ttlSeconds * 1000 : undefined;
      this.setMemory(key, value, expiresAt);
      return 'OK';
    }

    if (name === 'DEL') {
      let removed = 0;
      for (const key of rest) {
        if (this.deleteMemory(String(key))) {
          removed += 1;
        }
      }
      return removed;
    }

    if (name === 'INCR') {
      const key = String(rest[0]);
      const current = Number(this.execInMemory(['GET', key]) || '0') || 0;
      const next = current + 1;
      const expiresAt = this.memoryFallback.get(key)?.expiresAt;
      this.setMemory(key, String(next), expiresAt);
      return next;
    }

    if (name === 'PING') {
      return null;
    }

    throw new Error(`Unsupported in-memory Redis command: ${name}`);
  }

  async ping(): Promise<string> {
    try {
      const reply = await this.exec(['PING']);
      return reply === 'PONG' ? 'up' : 'in-memory';
    } catch {
      return 'in-memory';
    }
  }

  async get<T = string>(key: string): Promise<T | null> {
    const reply = await this.exec(['GET', key]);
    if (reply === null) return null;
    return reply as T;
  }

  async set<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    const payload = typeof value === 'string' ? value : JSON.stringify(value);
    if (ttlSeconds && ttlSeconds > 0) {
      await this.exec(['SET', key, payload, 'EX', ttlSeconds]);
      return;
    }
    await this.exec(['SET', key, payload]);
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.get<string>(key);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  async setJson<T>(key: string, value: T, ttlSeconds?: number): Promise<void> {
    await this.set(key, value, ttlSeconds);
  }

  async del(...keys: string[]): Promise<number> {
    const reply = await this.exec(['DEL', ...keys]);
    return typeof reply === 'number' ? reply : Number(reply || 0);
  }

  async incr(key: string): Promise<number> {
    const reply = await this.exec(['INCR', key]);
    return typeof reply === 'number' ? reply : Number(reply || 0);
  }

  async getOrSetJson<T>(key: string, ttlSeconds: number, factory: () => Promise<T>): Promise<T> {
    const cached = await this.getJson<T>(key);
    if (cached) {
      return cached;
    }

    const value = await factory();
    await this.setJson(key, value, ttlSeconds);
    return value;
  }
}
