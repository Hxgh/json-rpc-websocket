/**
 * JSON-RPC WebSocket Client (v2)
 * 现代化、类型安全的 JSON-RPC over WebSocket 实现
 */

// 主客户端类
export {
  JsonRpcWebSocketClient as default,
  JsonRpcWebSocketClient,
} from './core/client';
// MessagePack 编解码
export { decode, deserialize, encode, serialize } from './pack';
export type { DeserializeOptions, SerializeOptions } from './pack/types';
// 工具函数
export { generateUUID } from './tools';
// 类型导出
export type {
  AnyMessageEventData,
  // Socket 类型
  ConnectionOptions,
  ConnectionState,
  InboundMode,
  JsonRpcError,
  JsonRpcErrorCode,
  JsonRpcMessage,
  JsonRpcNotification,
  // JSON-RPC 类型
  JsonRpcRequest,
  JsonRpcResponse,
  JsonRpcSuccess,
  MessageEventData,
  NotificationOptions,
  OutboundMode,
  PerformanceStats,
  RawOutboundData,
  RawWebSocketData,
  RequestOptions,
  SocketEvents,
  StreamController,
  StreamOptions,
} from './types';
// 事件常量
export { SocketEvent } from './types';
