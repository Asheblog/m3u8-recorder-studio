/**
 * Live-connection hooks.
 *
 * `useWsConnection` subscribes to the singleton socket's state and latency so
 * the titlebar capsule and the tasks status bar can render `● 服务器名 · 12ms`
 * without each opening their own connection.
 */

import { useEffect, useState } from 'react';

import { getWsClient, type WsConnectionState } from '@/lib/wsClient';

export interface WsConnectionInfo {
  status: WsConnectionState;
  /** Ping round-trip of the last heartbeat, ms. */
  latencyMs: number | null;
  /** `false` when the socket is down for any reason. */
  isOnline: boolean;
}

export function useWsConnection(): WsConnectionInfo {
  const client = getWsClient();
  const [status, setStatus] = useState<WsConnectionState>(() => client.getState());
  const [latencyMs, setLatencyMs] = useState<number | null>(() => client.getLatencyMs());

  useEffect(() => {
    const remove = client.addHandlers({
      onStateChange: (next) => setStatus(next),
    });

    // Latency is only updated on pong, which has no dedicated event: poll the
    // getter on the heartbeat cadence instead of adding another listener type.
    const interval = window.setInterval(() => {
      setLatencyMs(client.getLatencyMs());
      setStatus(client.getState());
    }, 5000);

    return () => {
      remove();
      window.clearInterval(interval);
    };
  }, [client]);

  return {
    status,
    latencyMs,
    isOnline: status === 'open',
  };
}
