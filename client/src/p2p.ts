import Peer, { type DataConnection } from "peerjs";
import type { ChatMessage, ChatUser } from "./types";

const PEER_PREFIX = "pds93-chat1on1-";

const PEER_CONFIG = {
  config: {
    iceServers: [
      { urls: "stun:stun.l.google.com:19302" },
      { urls: "stun:stun1.l.google.com:19302" },
      { urls: "stun:stun.cloudflare.com:3478" },
    ],
  },
};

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
  | { type: "chat_message"; message: ChatMessage }
  | { type: "typing"; clientId: string; nickname: string; isTyping: boolean }
  | { type: "mark_read"; readerClientId: string; messageIds: string[] }
  | { type: "toggle_reaction"; messageId: string; emoji: string; clientId: string }
  | { type: "leave"; nickname: string };

export interface P2PCallbacks {
  onPartnerChanged: (partner: ChatUser | null) => void;
  onMessage: (msg: ChatMessage) => void;
  onSystemMessage: (text: string) => void;
  onPartnerTyping: (nickname: string | null) => void;
  onMessagesRead: (readerClientId: string, messageIds: string[]) => void;
  onReactionToggle: (messageId: string, emoji: string, actorClientId: string) => void;
  onDisconnected: (reason?: string) => void;
}

export class P2PChatClient {
  private peer: Peer | null = null;
  private conn: DataConnection | null = null;
  private callbacks: P2PCallbacks;
  private selfUser: ChatUser | null = null;
  private partnerUser: ChatUser | null = null;
  private hostPasscode = "";
  private getMessagesSnapshot: () => ChatMessage[];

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

    this.hostPasscode = params.passcode.trim();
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
        done({ ok: true, roomCode: code });
      });

      peer.on("connection", (incoming) => {
        this.handleHostIncomingConnection(incoming);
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
        const conn = peer.connect(targetPeerId, { reliable: true });
        this.conn = conn;

        conn.on("open", () => {
          this.sendPacket(conn, {
            type: "hello",
            nickname: params.nickname,
            passcode: params.passcode.trim(),
            clientId: params.clientId,
          });
        });

        conn.on("data", (raw) => {
          const packet = raw as Packet;
          if (!settled) {
            if (packet.type === "reject") {
              this.destroy();
              done({ ok: false, error: packet.reason });
              return;
            }
            if (packet.type === "welcome") {
              this.partnerUser = packet.hostUser;
              this.callbacks.onPartnerChanged(packet.hostUser);
              done({
                ok: true,
                roomCode: code,
                partner: packet.hostUser,
                messages: packet.messages || [],
              });
              return;
            }
          }
          this.handleDataPacket(packet);
        });

        conn.on("close", () => {
          if (!settled) {
            this.destroy();
            done({ ok: false, error: "방 연결이 종료되었습니다." });
          } else {
            const leftName = this.partnerUser?.nickname;
            this.partnerUser = null;
            this.conn = null;
            this.callbacks.onPartnerChanged(null);
            this.callbacks.onPartnerTyping(null);
            if (leftName) {
              this.callbacks.onSystemMessage(`${leftName}님이 방을 나갔습니다.`);
            }
            this.callbacks.onDisconnected("방장이 연결을 종료했습니다.");
          }
        });

        conn.on("error", () => {
          if (!settled) {
            this.destroy();
            done({ ok: false, error: "상대방과 연결하는 중 오류가 발생했습니다." });
          }
        });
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
        }
      });
    });
  }

  private handleHostIncomingConnection(incoming: DataConnection) {
    let handshaked = false;

    incoming.on("data", (raw) => {
      const packet = raw as Packet;

      if (!handshaked) {
        if (packet.type !== "hello") return;

        // Check passcode
        if (this.hostPasscode && packet.passcode !== this.hostPasscode) {
          this.sendPacket(incoming, {
            type: "reject",
            reason: "비밀번호가 일치하지 않습니다.",
          });
          setTimeout(() => incoming.close(), 150);
          return;
        }

        // Strict 1:1 lock: reject if another partner is already connected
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

        // Replace stale connection if same clientId reconnected
        if (this.conn && this.conn !== incoming) {
          this.conn.close();
        }

        handshaked = true;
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
        this.callbacks.onSystemMessage(`${packet.nickname}님이 입장했습니다.`);
        return;
      }

      this.handleDataPacket(packet);
    });

    incoming.on("close", () => {
      if (this.conn === incoming) {
        const leftName = this.partnerUser?.nickname;
        this.conn = null;
        this.partnerUser = null;
        this.callbacks.onPartnerChanged(null);
        this.callbacks.onPartnerTyping(null);
        if (leftName) {
          this.callbacks.onSystemMessage(`${leftName}님이 나갔습니다.`);
        }
      }
    });
  }

  private handleDataPacket(packet: Packet) {
    switch (packet.type) {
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
        if (this.conn) {
          this.conn.close();
        }
        break;
    }
  }

  private sendPacket(target: DataConnection | null, packet: Packet): boolean {
    if (!target || !target.open) return false;
    target.send(packet);
    return true;
  }

  sendMessage(message: ChatMessage): boolean {
    return this.sendPacket(this.conn, { type: "chat_message", message });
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
    if (this.selfUser) {
      this.sendPacket(this.conn, { type: "leave", nickname: this.selfUser.nickname });
    }
    this.destroy();
  }

  destroy() {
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
  }
}
