import { initializeApp } from "firebase/app";
import {
  get,
  getDatabase,
  limitToLast,
  onDisconnect,
  onValue,
  push,
  query,
  ref,
  remove,
  serverTimestamp,
  set,
  update,
  type Unsubscribe,
} from "firebase/database";
import type { ChatMessage, ChatUser } from "./types";

const FIREBASE_CONFIG = {
  databaseURL: "https://web-chat-397c3-default-rtdb.firebaseio.com",
  projectId: "web-chat-397c3",
};

const app = initializeApp(FIREBASE_CONFIG);
const db = getDatabase(app);

export function getOrCreateClientId(): string {
  const key = "private_chat_client_id_v2";
  let id = localStorage.getItem(key);
  if (!id) {
    id =
      typeof crypto !== "undefined" && crypto.randomUUID
        ? crypto.randomUUID()
        : `cid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    localStorage.setItem(key, id);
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

interface RawFirebaseMessage {
  id: string;
  senderClientId: string;
  senderNickname: string;
  type: "text" | "image" | "heart";
  text: string;
  imageData?: string;
  timestamp: number;
  readBy?: Record<string, boolean>;
  reactions?: Record<string, Record<string, boolean>>;
}

function toChatMessage(raw: RawFirebaseMessage): ChatMessage {
  const readBy = raw.readBy ? Object.keys(raw.readBy).filter((k) => raw.readBy?.[k]) : [];
  const reactions: Record<string, string[]> = {};
  if (raw.reactions) {
    for (const [emoji, map] of Object.entries(raw.reactions)) {
      if (!map) continue;
      const users = Object.keys(map).filter((k) => map[k]);
      if (users.length > 0) {
        reactions[emoji] = users;
      }
    }
  }
  return {
    id: raw.id,
    senderClientId: raw.senderClientId,
    senderNickname: raw.senderNickname,
    type: raw.type || "text",
    text: raw.text || "",
    imageData: raw.imageData,
    timestamp: raw.timestamp || Date.now(),
    readBy,
    reactions,
  };
}

export interface FirebaseChatCallbacks {
  onPartnerChanged: (partner: ChatUser | null) => void;
  onConnectedChanged: (connected: boolean) => void;
  onMessagesUpdated: (messages: ChatMessage[]) => void;
  onPartnerTyping: (nickname: string | null) => void;
}

export class FirebaseChatClient {
  private callbacks: FirebaseChatCallbacks;
  private unsubscribers: Unsubscribe[] = [];
  private roomCode: string | null = null;
  private selfUser: ChatUser | null = null;

  constructor(callbacks: FirebaseChatCallbacks) {
    this.callbacks = callbacks;
  }

  async enterRoom(params: {
    mode: "create" | "join";
    roomCode: string;
    nickname: string;
    passcode: string;
    clientId: string;
  }): Promise<{ ok: boolean; roomCode?: string; error?: string }> {
    this.cleanupListeners();

    const code = normalizeRoomCode(params.roomCode);
    if (code.length < 2) {
      return { ok: false, error: "방 코드는 2자 이상 영문/숫자로 입력해주세요." };
    }

    const metaRef = ref(db, `rooms/${code}/meta`);
    const presenceRef = ref(db, `rooms/${code}/presence`);

    try {
      const metaSnap = await get(metaRef);
      const meta = metaSnap.val() as { passcode?: string; createdAt?: number } | null;

      if (params.mode === "create") {
        if (meta) {
          return {
            ok: false,
            error: "이미 사용 중인 방 코드입니다. 다른 코드를 쓰거나 '방 입장하기'를 이용해주세요.",
          };
        }
        await set(metaRef, {
          passcode: params.passcode.trim(),
          createdAt: Date.now(),
        });
      } else {
        if (!meta) {
          return {
            ok: false,
            error: "존재하지 않는 방입니다. 방 코드를 확인하거나 새 방을 만들어주세요.",
          };
        }
        if (meta.passcode && meta.passcode !== params.passcode.trim()) {
          return { ok: false, error: "비밀번호가 일치하지 않습니다." };
        }
      }

      // Check 1:1 capacity (max 2 active users)
      const presenceSnap = await get(presenceRef);
      const presenceMap = (presenceSnap.val() || {}) as Record<string, ChatUser>;
      const otherUsers = Object.keys(presenceMap).filter((id) => id !== params.clientId);
      if (otherUsers.length >= 2) {
        return {
          ok: false,
          error: "이미 두 명이 대화 중인 1:1 전용 방입니다.",
        };
      }

      this.roomCode = code;
      this.selfUser = {
        clientId: params.clientId,
        nickname: params.nickname,
        joinedAt: Date.now(),
      };

      this.subscribeRoom(code, this.selfUser);
      return { ok: true, roomCode: code };
    } catch (err) {
      console.error("Firebase enterRoom error:", err);
      return {
        ok: false,
        error: "서버 연결에 실패했습니다. Firebase Realtime Database 규칙(테스트 모드)을 확인해주세요.",
      };
    }
  }

  private subscribeRoom(code: string, self: ChatUser) {
    const myPresenceRef = ref(db, `rooms/${code}/presence/${self.clientId}`);
    const myTypingRef = ref(db, `rooms/${code}/typing/${self.clientId}`);
    const connectedRef = ref(db, ".info/connected");

    // 1. Connection & Presence (auto-recovers on mobile sleep / LTE-WiFi switch!)
    const unsubConn = onValue(connectedRef, (snap) => {
      const isConnected = Boolean(snap.val());
      this.callbacks.onConnectedChanged(isConnected);
      if (isConnected) {
        onDisconnect(myPresenceRef).remove();
        onDisconnect(myTypingRef).remove();
        set(myPresenceRef, self).catch(() => {});
      }
    });
    this.unsubscribers.push(unsubConn);

    // 2. Partner presence
    const presenceRef = ref(db, `rooms/${code}/presence`);
    const unsubPresence = onValue(presenceRef, (snap) => {
      const map = (snap.val() || {}) as Record<string, ChatUser>;
      const partnerEntry = Object.values(map).find((u) => u && u.clientId !== self.clientId) || null;
      this.callbacks.onPartnerChanged(partnerEntry);
    });
    this.unsubscribers.push(unsubPresence);

    // 3. Partner typing
    const typingRef = ref(db, `rooms/${code}/typing`);
    const unsubTyping = onValue(typingRef, (snap) => {
      const map = (snap.val() || {}) as Record<
        string,
        { clientId: string; nickname: string; isTyping: boolean }
      >;
      const typingPartner = Object.values(map).find(
        (t) => t && t.clientId !== self.clientId && t.isTyping
      );
      this.callbacks.onPartnerTyping(typingPartner ? typingPartner.nickname : null);
    });
    this.unsubscribers.push(unsubTyping);

    // 4. Messages (last 200 messages, ordered by Firebase server-synced push keys)
    const messagesQuery = query(ref(db, `rooms/${code}/messages`), limitToLast(200));
    const unsubMessages = onValue(messagesQuery, (snap) => {
      const list: ChatMessage[] = [];
      snap.forEach((child) => {
        const raw = child.val() as RawFirebaseMessage | null;
        if (raw && raw.id) {
          list.push(toChatMessage(raw));
        }
      });
      this.callbacks.onMessagesUpdated(list);
    });
    this.unsubscribers.push(unsubMessages);
  }

  async sendMessage(payload: {
    type: "text" | "image" | "heart";
    text: string;
    imageData?: string;
  }) {
    if (!this.roomCode || !this.selfUser) return;
    const messagesRef = ref(db, `rooms/${this.roomCode}/messages`);
    const newMsgRef = push(messagesRef);
    const id = newMsgRef.key || `msg-${Date.now()}`;

    const raw: Record<string, unknown> = {
      id,
      senderClientId: this.selfUser.clientId,
      senderNickname: this.selfUser.nickname,
      type: payload.type,
      text: payload.type === "heart" ? "💓" : payload.text,
      timestamp: serverTimestamp(),
      readBy: { [this.selfUser.clientId]: true },
    };
    if (payload.type === "image" && payload.imageData) {
      raw.imageData = payload.imageData;
    }

    await set(newMsgRef, raw);
  }

  setTyping(isTyping: boolean) {
    if (!this.roomCode || !this.selfUser) return;
    const myTypingRef = ref(db, `rooms/${this.roomCode}/typing/${this.selfUser.clientId}`);
    if (isTyping) {
      set(myTypingRef, {
        clientId: this.selfUser.clientId,
        nickname: this.selfUser.nickname,
        isTyping: true,
      }).catch(() => {});
    } else {
      remove(myTypingRef).catch(() => {});
    }
  }

  markRead(messageIds: string[]) {
    if (!this.roomCode || !this.selfUser || messageIds.length === 0) return;
    const updates: Record<string, boolean> = {};
    for (const id of messageIds) {
      updates[`rooms/${this.roomCode}/messages/${id}/readBy/${this.selfUser.clientId}`] = true;
    }
    update(ref(db), updates).catch(() => {});
  }

  toggleReaction(messageId: string, emoji: string, currentlyReacted: boolean) {
    if (!this.roomCode || !this.selfUser) return;
    const reactionRef = ref(
      db,
      `rooms/${this.roomCode}/messages/${messageId}/reactions/${emoji}/${this.selfUser.clientId}`
    );
    if (currentlyReacted) {
      remove(reactionRef).catch(() => {});
    } else {
      set(reactionRef, true).catch(() => {});
    }
  }

  async leave() {
    const code = this.roomCode;
    const self = this.selfUser;
    this.cleanupListeners();
    if (code && self) {
      await Promise.allSettled([
        remove(ref(db, `rooms/${code}/presence/${self.clientId}`)),
        remove(ref(db, `rooms/${code}/typing/${self.clientId}`)),
      ]);
    }
  }

  cleanupListeners() {
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {
        // ignore
      }
    }
    this.unsubscribers = [];
    this.roomCode = null;
    this.selfUser = null;
  }
}
