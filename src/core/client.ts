/**
 * 现代化 JSON-RPC WebSocket 客户端
 * 特性：
 * - 完全类型安全
 * - 自动重连
 * - 请求超时
 * - 心跳检测
 * - 流式响应
 * - 性能监控
 */

import { decode, encode } from '../pack';
import { generateUUID } from '../tools';
import type {
  JsonRpcMessage,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from '../types/jsonrpc';
import type {
  ConnectionOptions,
  InboundMode,
  NotificationOptions,
  PerformanceStats,
  RawOutboundData,
  RawWebSocketData,
  RequestMetadata,
  RequestOptions,
  SocketEvents,
  StreamController,
  StreamOptions,
} from '../types/socket';
import { ConnectionState, SocketEvent } from '../types/socket';
import { EventEmitter } from './event-emitter';

type DefaultConnectionOptions = Required<
  Omit<ConnectionOptions<InboundMode>, 'url' | 'protocols'>
>;

type ResolvedConnectionOptions = ConnectionOptions<InboundMode> &
  DefaultConnectionOptions;

const DEFAULT_OPTIONS: DefaultConnectionOptions = {
  autoReconnect: true,
  reconnectInterval: 3000,
  maxReconnectAttempts: 5,
  defaultTimeout: 15000,
  heartbeatInterval: 0, // 默认关闭，需要时手动开启
  heartbeatMethod: 'ping',
  debug: false,
  inboundMode: 'messagepack',
  outboundMode: 'messagepack',
};

function isJsonRpcResponse(
  message: JsonRpcMessage,
): message is JsonRpcResponse {
  return 'result' in message || 'error' in message;
}

export class JsonRpcWebSocketClient<
  TInboundMode extends InboundMode = 'messagepack',
> extends EventEmitter<SocketEvents<TInboundMode>> {
  private ws: WebSocket | null = null;
  private options: ResolvedConnectionOptions;
  private pendingRequests = new Map<string | number, RequestMetadata>();
  private streamCallbacks = new Map<
    string | number,
    (response: JsonRpcResponse) => void
  >();
  private isClosed = false;
  private isReconnecting = false;
  private reconnectAttempts = 0;
  private reconnectTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private heartbeatIntervalId: ReturnType<typeof setInterval> | null = null;
  private stats: PerformanceStats = {
    requestsSent: 0,
    responsesReceived: 0,
    timeouts: 0,
    errors: 0,
    averageResponseTime: 0,
    pendingRequests: 0,
    reconnectCount: 0,
  };
  private responseTimes: number[] = [];

  constructor(options: ConnectionOptions<TInboundMode>) {
    super();
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.connect();
  }

  /**
   * 获取连接状态
   */
  get state(): ConnectionState {
    return this.ws?.readyState ?? ConnectionState.Closed;
  }

  /**
   * 是否已连接
   */
  get isConnected(): boolean {
    return this.state === ConnectionState.Open;
  }

  /**
   * 获取性能统计
   */
  getStats(): Readonly<PerformanceStats> {
    return { ...this.stats, pendingRequests: this.pendingRequests.size };
  }

  /**
   * 建立连接
   */
  private connect(): void {
    if (
      this.isClosed ||
      (this.ws &&
        (this.ws.readyState === ConnectionState.Connecting ||
          this.ws.readyState === ConnectionState.Open))
    ) {
      return;
    }

    try {
      const socket = new WebSocket(this.options.url, this.options.protocols);
      this.ws = socket;
      socket.binaryType = 'arraybuffer';

      socket.onopen = (event) => {
        if (this.ws === socket) this.handleOpen(event);
      };
      socket.onmessage = (event) => {
        if (this.ws === socket) this.handleMessage(event);
      };
      socket.onclose = (event) => {
        if (this.ws === socket) this.handleClose(event);
      };
      socket.onerror = (event) => {
        if (this.ws === socket) this.handleError(event);
      };
    } catch (error) {
      this.log('Connection error:', error);
      this.scheduleReconnect();
    }
  }

  /**
   * 处理连接打开
   */
  private handleOpen(event: Event): void {
    this.log('Connection opened');
    const socket = this.ws;
    const wasReconnecting = this.isReconnecting;
    this.isReconnecting = false;
    this.reconnectAttempts = 0;
    this.startHeartbeat();
    this.emit(SocketEvent.Open, event);
    if (wasReconnecting && this.ws === socket) {
      this.emit(SocketEvent.Reconnected, undefined);
    }
  }

  /**
   * 处理收到消息
   */
  private handleMessage(event: MessageEvent): void {
    try {
      const rawData = event.data as RawWebSocketData;

      if (this.options.inboundMode === 'raw') {
        this.log('Received raw message:', rawData);
        this.stats.responsesReceived++;
        this.emitRawMessage(rawData);
        return;
      }

      const decodedRawData = rawData as ArrayBuffer;
      const message = decode(new Uint8Array(decodedRawData)) as JsonRpcMessage;

      this.log('Received:', message);

      // 统计
      this.stats.responsesReceived++;

      // 检查是否为错误响应
      if ('error' in message) {
        this.stats.errors++;
      }

      // 处理流式响应
      if (isJsonRpcResponse(message) && message.id !== null) {
        const streamCallback = this.streamCallbacks.get(message.id);
        if (streamCallback) {
          streamCallback(message);
          this.emitDecodedMessage(message, decodedRawData);
          return;
        }

        // 处理普通响应
        const metadata = this.pendingRequests.get(message.id);
        if (metadata) {
          clearTimeout(metadata.timeoutId);
          this.pendingRequests.delete(message.id);

          // 计算响应时间
          const responseTime = Date.now() - metadata.timestamp;
          this.updateResponseTime(responseTime);

          if ('error' in message) {
            metadata.reject(
              new Error(`${message.error.message} (${message.error.code})`),
            );
          } else {
            metadata.resolve(message.result);
          }
        }
      }

      this.emitDecodedMessage(message, decodedRawData);
    } catch (error) {
      this.log('Failed to decode message:', error);
    }
  }

  private emitRawMessage(rawData: RawWebSocketData): void {
    this.emit(SocketEvent.Message, {
      decoded: false,
      rawData,
    } as SocketEvents<TInboundMode>['message']);
  }

  private emitDecodedMessage(data: JsonRpcMessage, rawData: ArrayBuffer): void {
    this.emit(SocketEvent.Message, {
      decoded: true,
      data,
      rawData,
    } as SocketEvents<TInboundMode>['message']);
  }

  /**
   * 处理连接关闭
   */
  private handleClose(event: CloseEvent): void {
    this.log('Connection closed:', event.code, event.reason);
    this.ws = null;
    this.stopHeartbeat();
    this.emit(SocketEvent.Close, event);

    // 拒绝所有待处理的请求
    this.rejectAllPendingRequests(new Error('Connection closed'));

    // 自动重连
    if (!this.isClosed && this.options.autoReconnect && this.ws === null) {
      this.scheduleReconnect();
    }
  }

  /**
   * 处理连接错误
   */
  private handleError(event: Event): void {
    this.log('Connection error:', event);
    this.emit(SocketEvent.Error, event);
  }

  /**
   * 安排重连
   */
  private scheduleReconnect(): void {
    if (this.isClosed || this.reconnectTimeoutId) {
      return;
    }

    if (this.reconnectAttempts >= this.options.maxReconnectAttempts) {
      this.log('Max reconnect attempts reached');
      this.isReconnecting = false;
      this.emit(SocketEvent.ReconnectFailed, undefined);
      return;
    }

    this.isReconnecting = true;
    this.reconnectAttempts++;
    this.stats.reconnectCount++;

    this.log(
      `Reconnecting in ${this.options.reconnectInterval}ms (attempt ${this.reconnectAttempts}/${this.options.maxReconnectAttempts})`,
    );

    this.reconnectTimeoutId = setTimeout(() => {
      this.reconnectTimeoutId = null;
      this.connect();
    }, this.options.reconnectInterval);

    this.emit(SocketEvent.Reconnecting, {
      attempt: this.reconnectAttempts,
      maxAttempts: this.options.maxReconnectAttempts,
    });
  }

  /**
   * 启动心跳
   */
  private startHeartbeat(): void {
    if (
      this.options.heartbeatInterval <= 0 ||
      this.heartbeatIntervalId !== null
    ) {
      return;
    }

    this.heartbeatIntervalId = setInterval(() => {
      if (this.isConnected) {
        this.notify({
          method: this.options.heartbeatMethod,
        }).catch((error) => {
          this.log('Heartbeat failed:', error);
        });
      }
    }, this.options.heartbeatInterval);
  }

  /**
   * 停止心跳
   */
  private stopHeartbeat(): void {
    if (this.heartbeatIntervalId) {
      clearInterval(this.heartbeatIntervalId);
      this.heartbeatIntervalId = null;
    }
  }

  /**
   * 拒绝所有待处理的请求
   */
  private rejectAllPendingRequests(error: Error): void {
    for (const metadata of this.pendingRequests.values()) {
      clearTimeout(metadata.timeoutId);
      metadata.reject(error);
    }
    this.pendingRequests.clear();
  }

  /**
   * 更新响应时间统计
   */
  private updateResponseTime(time: number): void {
    this.responseTimes.push(time);
    if (this.responseTimes.length > 100) {
      this.responseTimes.shift();
    }
    this.stats.averageResponseTime =
      this.responseTimes.reduce((sum, t) => sum + t, 0) /
      this.responseTimes.length;
  }

  /**
   * 发送请求
   */
  async request<TResult = unknown, TParams = unknown>(
    options: RequestOptions<TParams>,
  ): Promise<TResult> {
    if (!this.isConnected) {
      throw new Error('WebSocket is not connected');
    }

    if (this.options.inboundMode === 'raw') {
      throw new Error('Inbound raw mode cannot resolve JSON-RPC responses.');
    }

    if (this.options.outboundMode === 'raw') {
      throw new Error('Outbound raw mode cannot send JSON-RPC requests.');
    }

    const id = options.id ?? generateUUID();
    const request: JsonRpcRequest<TParams> = {
      jsonrpc: '2.0',
      method: options.method,
      params: options.params,
      id,
    };

    return new Promise<TResult>((resolve, reject) => {
      const timeout = options.timeout ?? this.options.defaultTimeout;
      const timeoutId = setTimeout(() => {
        this.pendingRequests.delete(id);
        this.stats.timeouts++;
        reject(new Error(`Request timeout after ${timeout}ms`));
      }, timeout);

      this.pendingRequests.set(id, {
        id,
        timestamp: Date.now(),
        timeoutId,
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      try {
        const encoded = encode(request);
        this.ws?.send(encoded);
        this.stats.requestsSent++;
        this.log('Sent request:', request);
      } catch (error) {
        clearTimeout(timeoutId);
        this.pendingRequests.delete(id);
        reject(error);
      }
    });
  }

  /**
   * 发送通知（不需要响应）
   */
  async notify<TParams = unknown>(
    options: NotificationOptions<TParams>,
  ): Promise<void> {
    if (!this.isConnected) {
      throw new Error('WebSocket is not connected');
    }

    if (this.options.outboundMode === 'raw') {
      throw new Error('Outbound raw mode cannot send JSON-RPC notifications.');
    }

    const notification: JsonRpcNotification<TParams> = {
      jsonrpc: '2.0',
      method: options.method,
      params: options.params,
    };

    const encoded = encode(notification);
    this.ws?.send(encoded);
    this.log('Sent notification:', notification);
  }

  /**
   * 创建流式请求
   */
  stream<TResult = unknown, TParams = unknown>(
    options: StreamOptions<TParams>,
    callback: (response: JsonRpcResponse<TResult>) => void,
  ): StreamController {
    if (!this.isConnected) {
      throw new Error('WebSocket is not connected');
    }

    if (this.options.inboundMode === 'raw') {
      throw new Error('Inbound raw mode cannot resolve JSON-RPC responses.');
    }

    if (this.options.outboundMode === 'raw') {
      throw new Error(
        'Outbound raw mode cannot send JSON-RPC stream requests.',
      );
    }

    const id = options.id ?? generateUUID();
    const request: JsonRpcRequest<TParams> = {
      jsonrpc: '2.0',
      method: options.method,
      params: options.params,
      id,
    };

    let closed = false;

    this.streamCallbacks.set(id, callback as never);

    try {
      const encoded = encode(request);
      this.ws?.send(encoded);
      this.stats.requestsSent++;
      this.log('Sent stream request:', request);
    } catch (error) {
      this.streamCallbacks.delete(id);
      throw error;
    }

    return {
      id,
      close: () => {
        if (!closed) {
          closed = true;
          this.streamCallbacks.delete(id);
          this.log('Stream closed:', id);
        }
      },
      get closed() {
        return closed;
      },
    };
  }

  /**
   * 发送原始数据（用于转发）
   */
  sendRaw(data: RawOutboundData): void {
    if (!this.isConnected) {
      throw new Error('WebSocket is not connected');
    }
    this.ws?.send(data);
    this.log('Sent raw data:', data);
  }

  /**
   * 关闭连接
   */
  close(code?: number, reason?: string): void {
    this.isClosed = true;
    this.isReconnecting = false;

    if (this.reconnectTimeoutId) {
      clearTimeout(this.reconnectTimeoutId);
      this.reconnectTimeoutId = null;
    }

    this.stopHeartbeat();

    this.closeCurrentSocket(code, reason);

    this.rejectAllPendingRequests(new Error('Connection closed by client'));

    this.removeAllListeners();
  }

  /**
   * 更换 URL 并重连
   */
  reconnectToUrl(url: string): void {
    if (this.reconnectTimeoutId) {
      clearTimeout(this.reconnectTimeoutId);
      this.reconnectTimeoutId = null;
    }

    this.stopHeartbeat();
    this.closeCurrentSocket();
    this.rejectAllPendingRequests(new Error('Connection replaced'));

    this.options.url = url;
    this.isClosed = false;
    this.isReconnecting = true;
    this.reconnectAttempts = 0;
    this.connect();
  }

  private closeCurrentSocket(code?: number, reason?: string): void {
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;

    socket.onopen = null;
    socket.onmessage = null;
    socket.onclose = null;
    socket.onerror = null;
    socket.close(code, reason);
  }

  /**
   * 调试日志
   */
  private log(...args: unknown[]): void {
    if (this.options.debug) {
      console.log('[JsonRpcWebSocket]', ...args);
    }
  }
}
