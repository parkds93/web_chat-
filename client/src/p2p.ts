import Peer, { type DataConnection } from "peerjs";
import type { ChatMessage, ChatUser } from "./types";

const PEER_PREFIX = "pds93-chat1on1-";

const PEER_CONFIG = {
  pingInterval: 5000,
  config: {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun2.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
    ],
  },
};

const HEARTBEAT_INTERVAL_MS = 7000;
const HEARTBEAT_TIMEOUT_MS = 22000;
const RECONNECT_DELAY_MS = 2500;
const MAX_GUEST_RECONNECTS = 20;

export type ConnectionStatus = "idle" | "waiting" | "connected" | "reconnecting";

export function getOrCreateClientId(): string {
  const key = "private_chat_client_id";
  let id = sessionStorage.getItem(key);
  if (!id) {
    id =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `cid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    sessionStorage.setItem(key, id);
  }
  return id;
}

export function normalizeRoomCode(code: string): string {
  return code
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9-_]/g, "")
    .slice(0, 20);
}

type Packet =
  | { type: "hello"; nickname: string; passcode: string; clientId: string }
  | { type: "welcome"; hostUser: ChatUser; messages: ChatMessage[] }
  | { type: "reject"; reason: string }
  | { type: "ping"; ts: number }
  | { type: "pong"; ts: number }
  | { type: "chat_message"; message: ChatMessage }
  | { type: "typing"; clientId: string; nickname: string; isTyping: boolean }
  | { type: "mark_read"; readerClientId: string; messageIds: string[] }
  | { type: "toggle_reaction"; messageId: string; emoji: string; clientId: string }
  | { type: "leave"; nickname: string };

export interface P2PCallbacks {
  onPartnerChanged: (partner: ChatUser | null) => void;
  onStatusChanged: (status: ConnectionStatus) => void;
  onSyncMessages: (messages: ChatMessage[]) => void;
  onMessage: (msg: ChatMessage) => void;
  onSystemMessage: (text: string) => void;
  onPartnerTyping: (nickname: string | null) => void;
  onMessagesRead: (readerClientId: string, messageIds: string[]) => void;
  onReactionToggle: (messageId: string, emoji: string, actorClientId: string) => void;
}

export class P2PChatClient {
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private callbacks: P2PCallbacks;
  private role: "host" | "guest" | null = null;
  private roomCode: string | null = null;
  private selfUser: ChatUser | null = null;
  private partnerUser: ChatUser | null = null;
  private passcode = "";
  private intentionalLeave = false;
  private partnerLeftIntentionally = false;
  private getMessagesSnapshot: () => ChatMessage[];

  private heartbeatTimer: number | null = null;
  private lastPongAt = 0;
  private reconnectTimer: number | null = null;
  private signalingReconnectTimer: number | null = null;
  private guestReconnectAttempts = 0;
  private pendingMessages: ChatMessage[] = [];

  constructor(callbacks: P2PCallbacks, getMessagesSnapshot: () => ChatMessage[]) {
    this.callbacks = callbacks;
    this.getMessagesSnapshot = getMessagesSnapshot;
  }

  async createRoom(params: {
    roomCode: string;
    nickname: string;
    passcode: string;
    clientId: string;
  }): Promise<{ ok: boolean; roomCode?: string; error?: string }> {
    this.destroy();
    const code = normalizeRoomCode(params.roomCode);
    if (code.length < 2) {
      return { ok: false, error: "방 코드는 2자 이상 영문/숫자로 입력해주세요." };
    }

    this.role = "host";
    this.roomCode = code;
    this.passcode = params.passcode.trim();
    this.intentionalLeave = false;
    this.partnerLeftIntentionally = false;
    this.selfUser = {
      clientId: params.clientId,
      nickname: params.nickname,
      joinedAt: Date.now(),
    };

    const peerId = `${PEER_PREFIX}${code.toLowerCase()}`;

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: { ok: boolean; roomCode?: string; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };

      const timeout = window.setTimeout(() => {
        this.destroy();
        done({ ok: false, error: "연결 시간이 초과되었습니다. 잠시 후 다시 시도해주세요." });
      }, 12000);

      const peer = new Peer(peerId, PEER_CONFIG);
      this.peer = peer;

      peer.on("open", () => {
        if (!settled) {
          this.callbacks.onStatusChanged("waiting");
          done({ ok: true, roomCode: code });
        }
      });

      peer.on("connection", (incoming) => {
        this.handleHostIncomingConnection(incoming);
      });

      peer.on("disconnected", () => {
        this.scheduleSignalingReconnect();
      });

      peer.on("error", (err) => {
        const errType = (err as { type?: string }).type;
        if (!settled) {
          this.destroy();
          if (errType === "unavailable-id") {
            done({
              ok: false,
              error: "이미 사용 중인 방 코드입니다. 다른 코드를 쓰거나 '방 입장하기'를 이용해주세요.",
            });
          } else {
            done({ ok: false, error: "방 생성 중 네트워크 오류가 발생했습니다." });
          }
        } else if (errType === "network" || errType === "server-error" || errType === "socket-closed") {
          this.scheduleSignalingReconnect();
        }
      });
    });
  }

  async joinRoom(params: {
    roomCode: string;
    nickname: string;
    passcode: string;
    clientId: string;
  }): Promise<{
    ok: boolean;
    roomCode?: string;
    partner?: ChatUser;
    messages?: ChatMessage[];
    error?: string;
  }> {
    this.destroy();
    const code = normalizeRoomCode(params.roomCode);
    if (code.length < 2) {
      return { ok: false, error: "방 코드는 2자 이상 영문/숫자로 입력해주세요." };
    }

    this.role = "guest";
    this.roomCode = code;
    this.passcode = params.passcode.trim();
    this.intentionalLeave = false;
    this.partnerLeftIntentionally = false;
    this.guestReconnectAttempts = 0;
    this.selfUser = {
      clientId: params.clientId,
      nickname: params.nickname,
      joinedAt: Date.now(),
    };

    const targetPeerId = `${PEER_PREFIX}${code.toLowerCase()}`;

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: {
        ok: boolean;
        roomCode?: string;
        partner?: ChatUser;
        messages?: ChatMessage[];
        error?: string;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };

      const timeout = window.setTimeout(() => {
        this.destroy();
        done({
          ok: false,
          error: "방을 찾을 수 없습니다. 상대방이 방을 먼저 만들었는지 확인해주세요.",
        });
      }, 12000);

      const peer = new Peer(PEER_CONFIG);
      this.peer = peer;

      peer.on("open", () => {
        if (!settled) {
          this.connectGuestToHost(targetPeerId, (res) => done(res));
        }
      });

      peer.on("disconnected", () => {
        this.scheduleSignalingReconnect();
      });

      peer.on("error", (err) => {
        const errType = (err as { type?: string }).type;
        if (!settled) {
          this.destroy();
          if (errType === "peer-unavailable") {
            done({
              ok: false,
              error: "존재하지 않는 방입니다. 방 코드를 확인하거나 상대방이 방을 먼저 열어주세요.",
            });
          } else {
            done({ ok: false, error: "네트워크 연결에 실패했습니다." });
          }
        } else if (errType === "peer-unavailable") {
          this.scheduleGuestReconnect();
        }
      });
    });
  }

  private connectGuestToHost(
    targetPeerId: string,
    onInitialResult?: (res: {
      ok: boolean;
      roomCode?: string;
      partner?: ChatUser;
      messages?: ChatMessage[];
      error?: string;
    }) => void
  ) {
    if (!this.peer || this.peer.destroyed || !this.selfUser || !this.roomCode) return;

    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // ignore
      }
      this.conn = null;
    }

    const conn = this.peer.connect(targetPeerId, { reliable: true });
    this.conn = conn;
    let handshaked = false;

    conn.on("open", () => {
      if (!this.selfUser) return;
      this.sendPacket(conn, {
        type: "hello",
        nickname: this.selfUser.nickname,
        passcode: this.passcode,
        clientId: this.selfUser.clientId,
      });
    });

    conn.on("data", (raw) => {
      const packet = raw as Packet;
      this.lastPongAt = Date.now();

      if (!handshaked) {
        if (packet.type === "reject") {
          this.intentionalLeave = true;
          this.destroy();
          onInitialResult?.({ ok: false, error: packet.reason });
          return;
        }
        if (packet.type === "welcome") {
          handshaked = true;
          const wasReconnecting = this.guestReconnectAttempts > 0;
          this.guestReconnectAttempts = 0;
          this.partnerLeftIntentionally = false;
          this.partnerUser = packet.hostUser;
          this.callbacks.onPartnerChanged(packet.hostUser);
          this.callbacks.onStatusChanged("connected");
          this.startHeartbeat();
          this.flushPendingMessages();

          if (onInitialResult) {
            onInitialResult({
              ok: true,
              roomCode: this.roomCode || undefined,
              partner: packet.hostUser,
              messages: packet.messages || [],
            });
          } else {
            if (packet.messages && packet.messages.length > 0) {
              this.callbacks.onSyncMessages(packet.messages);
            }
            if (wasReconnecting) {
              this.callbacks.onSystemMessage("연결이 복구되었습니다.");
            }
          }
          return;
        }
      }

      this.handleDataPacket(packet);
    });

    conn.on("close", () => {
      if (this.conn !== conn) return;
      this.stopHeartbeat();
      this.conn = null;

      if (!handshaked && onInitialResult) {
        this.destroy();
        onInitialResult({ ok: false, error: "방 연결이 종료되었습니다." });
        return;
      }

      this.callbacks.onPartnerTyping(null);

      if (this.intentionalLeave) return;

      if (this.partnerLeftIntentionally) {
        const leftName = this.partnerUser?.nickname;
        this.partnerUser = null;
        this.callbacks.onPartnerChanged(null);
        this.callbacks.onStatusChanged("waiting");
        if (leftName) {
          this.callbacks.onSystemMessage(`${leftName}님이 방을 나갔습니다.`);
        }
        return;
      }

      // Unexpected drop (mobile sleep, Wi-Fi/LTE switch, NAT timeout) -> auto reconnect!
      this.callbacks.onStatusChanged("reconnecting");
      this.scheduleGuestReconnect();
    });

    conn.on("error", () => {
      if (!handshaked && onInitialResult) {
        this.destroy();
        onInitialResult({ ok: false, error: "상대방과 연결하는 중 오류가 발생했습니다." });
      }
    });
  }

  private handleHostIncomingConnection(incoming: DataConnection) {
    let handshaked = false;

    incoming.on("data", (raw) => {
      const packet = raw as Packet;
      this.lastPongAt = Date.now();

      if (!handshaked) {
        if (packet.type !== "hello") return;

        if (this.passcode && packet.passcode !== this.passcode) {
          this.sendPacket(incoming, {
            type: "reject",
            reason: "비밀번호가 일치하지 않습니다.",
          });
          setTimeout(() => incoming.close(), 150);
          return;
        }

        if (
          this.conn &&
          this.conn.open &&
          this.partnerUser &&
          this.partnerUser.clientId !== packet.clientId
        ) {
          this.sendPacket(incoming, {
            type: "reject",
            reason: "이미 두 명이 대화 중인 1:1 전용 방입니다.",
          });
          setTimeout(() => incoming.close(), 150);
          return;
        }

        const isSamePartnerReconnecting =
          this.partnerUser && this.partnerUser.clientId === packet.clientId;

        if (this.conn && this.conn !== incoming) {
          try {
            this.conn.close();
          } catch {
            // ignore
          }
        }

        handshaked = true;
        this.partnerLeftIntentionally = false;
        this.conn = incoming;
        this.partnerUser = {
          clientId: packet.clientId,
          nickname: packet.nickname,
          joinedAt: Date.now(),
        };

        if (this.selfUser) {
          this.sendPacket(incoming, {
            type: "welcome",
            hostUser: this.selfUser,
            messages: this.getMessagesSnapshot(),
          });
        }

        this.callbacks.onPartnerChanged(this.partnerUser);
        this.callbacks.onStatusChanged("connected");
        this.startHeartbeat();
        this.flushPendingMessages();

        if (!isSamePartnerReconnecting) {
          this.callbacks.onSystemMessage(`${packet.nickname}님이 입장했습니다.`);
        }
        return;
      }

      this.handleDataPacket(packet);
    });

    incoming.on("close", () => {
      if (this.conn !== incoming) return;
      this.stopHeartbeat();
      this.conn = null;
      this.callbacks.onPartnerTyping(null);

      if (this.partnerLeftIntentionally) {
        const leftName = this.partnerUser?.nickname;
        this.partnerUser = null;
        this.callbacks.onPartnerChanged(null);
        this.callbacks.onStatusChanged("waiting");
        if (leftName) {
          this.callbacks.onSystemMessage(`${leftName}님이 나갔습니다.`);
        }
      } else {
        // Partner likely switched apps or had a brief network blip; wait for seamless reconnect
        this.callbacks.onStatusChanged("reconnecting");
      }
    });
  }

  private handleDataPacket(packet: Packet) {
    switch (packet.type) {
      case "ping":
        this.sendPacket(this.conn, { type: "pong", ts: packet.ts });
        break;
      case "pong":
        this.lastPongAt = Date.now();
        break;
      case "chat_message":
        this.callbacks.onMessage(packet.message);
        break;
      case "typing":
        this.callbacks.onPartnerTyping(packet.isTyping ? packet.nickname : null);
        break;
      case "mark_read":
        this.callbacks.onMessagesRead(packet.readerClientId, packet.messageIds);
        break;
      case "toggle_reaction":
        this.callbacks.onReactionToggle(packet.messageId, packet.emoji, packet.clientId);
        break;
      case "leave":
        this.partnerLeftIntentionally = true;
        if (this.conn) {
          this.conn.close();
        }
        break;
    }
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.lastPongAt = Date.now();

    this.heartbeatTimer = window.setInterval(() => {
      if (!this.conn || !this.conn.open) return;

      if (Date.now() - this.lastPongAt > HEARTBEAT_TIMEOUT_MS) {
        // Connection silently died (NAT timeout / mobile sleep)
        try {
          this.conn.close();
        } catch {
          // ignore
        }
        return;
      }

      this.sendPacket(this.conn, { type: "ping", ts: Date.now() });
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat() {
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private scheduleSignalingReconnect() {
    if (this.intentionalLeave || !this.peer || this.peer.destroyed) return;
    if (this.signalingReconnectTimer !== null) return;

    this.signalingReconnectTimer = window.setTimeout(() => {
      this.signalingReconnectTimer = null;
      if (this.intentionalLeave || !this.peer || this.peer.destroyed) return;
      if (this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          // ignore
        }
      }
    }, 1500);
  }

  private scheduleGuestReconnect() {
    if (this.intentionalLeave || this.role !== "guest" || !this.roomCode) return;
    if (this.reconnectTimer !== null) return;

    if (this.guestReconnectAttempts >= MAX_GUEST_RECONNECTS) {
      this.callbacks.onPartnerChanged(null);
      this.callbacks.onStatusChanged("waiting");
      this.callbacks.onSystemMessage("연결이 끊어졌습니다. 상단의 다시 연결 버튼을 눌러주세요.");
      return;
    }

    this.guestReconnectAttempts += 1;
    const targetPeerId = `${PEER_PREFIX}${this.roomCode.toLowerCase()}`;

    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.intentionalLeave || !this.peer || this.peer.destroyed) return;

      if (this.peer.disconnected) {
        try {
          this.peer.reconnect();
        } catch {
          // ignore
        }
        this.scheduleGuestReconnect();
        return;
      }

      this.connectGuestToHost(targetPeerId);
    }, RECONNECT_DELAY_MS);
  }

  // Call when tab becomes visible or network comes back online
  ensureConnected() {
    if (this.intentionalLeave || !this.peer || this.peer.destroyed) return;

    if (this.peer.disconnected) {
      try {
        this.peer.reconnect();
      } catch {
        // ignore
      }
    }

    if (this.role === "guest" && (!this.conn || !this.conn.open) && this.roomCode) {
      this.guestReconnectAttempts = 0;
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      this.callbacks.onStatusChanged("reconnecting");
      this.connectGuestToHost(`${PEER_PREFIX}${this.roomCode.toLowerCase()}`);
    }
  }

  private flushPendingMessages() {
    if (!this.conn || !this.conn.open || this.pendingMessages.length === 0) return;
    const queue = [...this.pendingMessages];
    this.pendingMessages = [];
    for (const msg of queue) {
      this.sendPacket(this.conn, { type: "chat_message", message: msg });
    }
  }

  private sendPacket(target: DataConnection | null, packet: Packet): boolean {
    if (!target || !target.open) return false;
    try {
      target.send(packet);
      return true;
    } catch {
      return false;
    }
  }

  sendMessage(message: ChatMessage): boolean {
    const sent = this.sendPacket(this.conn, { type: "chat_message", message });
    if (!sent) {
      this.pendingMessages.push(message);
    }
    return sent;
  }

  sendTyping(isTyping: boolean) {
    if (!this.selfUser) return;
    this.sendPacket(this.conn, {
      type: "typing",
      clientId: this.selfUser.clientId,
      nickname: this.selfUser.nickname,
      isTyping,
    });
  }

  sendMarkRead(messageIds: string[]) {
    if (!this.selfUser || messageIds.length === 0) return;
    this.sendPacket(this.conn, {
      type: "mark_read",
      readerClientId: this.selfUser.clientId,
      messageIds,
    });
  }

  sendToggleReaction(messageId: string, emoji: string) {
    if (!this.selfUser) return;
    this.sendPacket(this.conn, {
      type: "toggle_reaction",
      messageId,
      emoji,
      clientId: this.selfUser.clientId,
    });
  }

  leave() {
    this.intentionalLeave = true;
    if (this.selfUser) {
      this.sendPacket(this.conn, { type: "leave", nickname: this.selfUser.nickname });
    }
    this.destroy();
  }

  destroy() {
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.signalingReconnectTimer !== null) {
      clearTimeout(this.signalingReconnectTimer);
      this.signalingReconnectTimer = null;
    }
    if (this.conn) {
      try {
        this.conn.close();
      } catch {
        // ignore
      }
      this.conn = null;
    }
    if (this.peer) {
      try {
        this.peer.destroy();
      } catch {
        // ignore
      }
      this.peer = null;
    }
    this.partnerUser = null;
    this.pendingMessages = [];
  }
}
