import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from "react";
import {
  Bell,
  BellOff,
  Check,
  Copy,
  Dices,
  Heart,
  Image as ImageIcon,
  Lock,
  LogOut,
  MessageCircleHeart,
  Moon,
  Send,
  Sun,
} from "lucide-react";
import { FirebaseChatClient, getOrCreateClientId } from "./firebaseChat";
import {
  playNotificationChime,
  requestNotificationPermission,
  showBrowserNotification,
} from "./notifications";
import type { ChatMessage, ChatUser } from "./types";

const BASE_TITLE = "우리만의 1:1 채팅";

const QUICK_REACTIONS = ["❤️", "😂", "👍", "🥺"];
const SESSION_KEY = "private_chat_active_session_v2";

interface SavedSession {
  roomCode: string;
  nickname: string;
  passcode: string;
}

function loadSavedSession(): SavedSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedSession;
    if (parsed && parsed.roomCode && parsed.nickname) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

function saveSession(session: SavedSession | null) {
  try {
    if (!session) {
      localStorage.removeItem(SESSION_KEY);
    } else {
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    }
  } catch {
    // ignore
  }
}

function generateRoomCode(): string {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let result = "";
  for (let i = 0; i < 6; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString("ko-KR", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function App() {
  const clientId = useMemo(() => getOrCreateClientId(), []);

  const [theme, setTheme] = useState<"light" | "dark">(() => {
    const saved = localStorage.getItem("chat_theme");
    return saved === "dark" ? "dark" : "light";
  });

  const initialRoomFromUrl = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return (params.get("room") || "").toUpperCase().slice(0, 20);
  }, []);

  const [mode, setMode] = useState<"create" | "join">(initialRoomFromUrl ? "join" : "create");
  const [nickname, setNickname] = useState(() => localStorage.getItem("chat_nickname") || "");
  const [roomCodeInput, setRoomCodeInput] = useState(() => initialRoomFromUrl || generateRoomCode());
  const [passcodeInput, setPasscodeInput] = useState("");
  const [joinError, setJoinError] = useState("");
  const [isJoining, setIsJoining] = useState(false);

  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);
  const [partner, setPartner] = useState<ChatUser | null>(null);
  const [isConnected, setIsConnected] = useState(true);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [partnerTyping, setPartnerTyping] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
  const [copiedLink, setCopiedLink] = useState(false);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [notificationsEnabled, setNotificationsEnabled] = useState<boolean>(() => {
    const saved = localStorage.getItem("chat_notifications_enabled");
    return saved !== "false";
  });

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const isTypingRef = useRef(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  messagesRef.current = messages;
  const notificationsEnabledRef = useRef(notificationsEnabled);
  notificationsEnabledRef.current = notificationsEnabled;
  const hasInitializedMessagesRef = useRef(false);
  const knownMessageIdsRef = useRef<Set<string>>(new Set());
  const unreadTabCountRef = useRef(0);

  const chatRef = useRef<FirebaseChatClient | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("chat_theme", theme);
  }, [theme]);

  const markUnreadAsRead = (list: ChatMessage[]) => {
    if (document.visibilityState !== "visible") return;
    const unreadIds = list
      .filter((m) => m.senderClientId !== clientId && !m.readBy.includes(clientId))
      .map((m) => m.id);
    if (unreadIds.length > 0) {
      chatRef.current?.markRead(unreadIds);
    }
  };

  useEffect(() => {
    const client = new FirebaseChatClient({
      onPartnerChanged: (nextPartner) => {
        setPartner(nextPartner);
      },
      onConnectedChanged: (connected) => {
        setIsConnected(connected);
      },
      onMessagesUpdated: (list) => {
        if (!hasInitializedMessagesRef.current) {
          knownMessageIdsRef.current = new Set(list.map((m) => m.id));
          hasInitializedMessagesRef.current = true;
        } else {
          const newPartnerMessages = list.filter(
            (m) => m.senderClientId !== clientId && !knownMessageIdsRef.current.has(m.id)
          );
          for (const m of list) {
            knownMessageIdsRef.current.add(m.id);
          }

          if (newPartnerMessages.length > 0 && notificationsEnabledRef.current) {
            playNotificationChime();
            const latest = newPartnerMessages[newPartnerMessages.length - 1];
            const preview =
              latest.type === "heart"
                ? "💓 하트를 보냈어요"
                : latest.type === "image"
                  ? "📷 사진을 보냈어요"
                  : latest.text;

            if (document.hidden) {
              unreadTabCountRef.current += newPartnerMessages.length;
              document.title = `(${unreadTabCountRef.current}) ${latest.senderNickname}: ${preview.slice(0, 20)}`;
              showBrowserNotification(latest.senderNickname, preview);
            }
          }
        }

        setMessages(list);
        markUnreadAsRead(list);
      },
      onPartnerTyping: (name) => {
        setPartnerTyping(name);
      },
    });

    chatRef.current = client;

    // Auto-rejoin saved room on page refresh or revisit
    const saved = loadSavedSession();
    if (saved) {
      const urlRoom = new URLSearchParams(window.location.search).get("room")?.toUpperCase();
      if (!urlRoom || urlRoom === saved.roomCode) {
        setNickname(saved.nickname);
        setRoomCodeInput(saved.roomCode);
        setPasscodeInput(saved.passcode);
        setIsJoining(true);

        client
          .enterRoom({
            mode: "join",
            roomCode: saved.roomCode,
            nickname: saved.nickname,
            passcode: saved.passcode,
            clientId,
          })
          .then((res) => {
            setIsJoining(false);
            if (res.ok && res.roomCode) {
              setActiveRoomCode(res.roomCode);
              const url = new URL(window.location.href);
              url.searchParams.set("room", res.roomCode);
              window.history.replaceState({}, "", url.toString());
            } else {
              saveSession(null);
            }
          });
      }
    }

    return () => {
      client.cleanupListeners();
    };
  }, [clientId]);

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        unreadTabCountRef.current = 0;
        document.title = BASE_TITLE;
        markUnreadAsRead(messagesRef.current);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  });

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, partnerTyping]);

  const handleJoinSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setJoinError("");
    const trimmedName = nickname.trim();
    const trimmedCode = roomCodeInput.trim().toUpperCase();

    if (!trimmedName) {
      setJoinError("닉네임을 입력해주세요.");
      return;
    }
    if (trimmedCode.length < 2) {
      setJoinError("방 코드는 2자 이상 입력해주세요.");
      return;
    }

    const client = chatRef.current;
    if (!client) return;

    setIsJoining(true);
    localStorage.setItem("chat_nickname", trimmedName);
    hasInitializedMessagesRef.current = false;
    knownMessageIdsRef.current.clear();

    if (notificationsEnabledRef.current) {
      requestNotificationPermission();
    }

    const res = await client.enterRoom({
      mode,
      roomCode: trimmedCode,
      nickname: trimmedName,
      passcode: passcodeInput.trim(),
      clientId,
    });

    setIsJoining(false);
    if (!res.ok || !res.roomCode) {
      setJoinError(res.error || "입장에 실패했습니다.");
      return;
    }

    setActiveRoomCode(res.roomCode);
    saveSession({
      roomCode: res.roomCode,
      nickname: trimmedName,
      passcode: passcodeInput.trim(),
    });

    const url = new URL(window.location.href);
    url.searchParams.set("room", res.roomCode);
    window.history.replaceState({}, "", url.toString());
  };

  const emitTyping = (typing: boolean) => {
    if (isTypingRef.current !== typing) {
      isTypingRef.current = typing;
      chatRef.current?.setTyping(typing);
    }
  };

  const handleDraftChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const val = e.target.value;
    setDraft(val);

    if (val.trim().length > 0) {
      emitTyping(true);
      if (typingTimeoutRef.current) window.clearTimeout(typingTimeoutRef.current);
      typingTimeoutRef.current = window.setTimeout(() => {
        emitTyping(false);
      }, 1500);
    } else {
      emitTyping(false);
    }
  };

  const sendTextMessage = () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    emitTyping(false);
    if (typingTimeoutRef.current) window.clearTimeout(typingTimeoutRef.current);

    chatRef.current?.sendMessage({ type: "text", text }).catch(() => {
      alert("메시지 전송에 실패했습니다. 네트워크 상태를 확인해주세요.");
    });
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendTextMessage();
    }
  };

  const sendHeartPing = () => {
    chatRef.current?.sendMessage({ type: "heart", text: "💓" }).catch(() => {});
  };

  const handleImageSelect = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;

    if (!file.type.startsWith("image/")) {
      alert("이미지 파일만 전송할 수 있습니다.");
      return;
    }
    if (file.size > 2 * 1024 * 1024) {
      alert("이미지 크기는 2MB 이하만 전송할 수 있습니다.");
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      if (!result) return;
      chatRef.current
        ?.sendMessage({ type: "image", text: "", imageData: result })
        .catch(() => alert("이미지 전송에 실패했습니다."));
    };
    reader.readAsDataURL(file);
  };

  const handleToggleReaction = (msg: ChatMessage, emoji: string) => {
    const currentUsers = msg.reactions?.[emoji] || [];
    const alreadyReacted = currentUsers.includes(clientId);
    chatRef.current?.toggleReaction(msg.id, emoji, alreadyReacted);
  };

  const handleCopyInviteLink = async () => {
    if (!activeRoomCode) return;
    const url = `${window.location.origin}${window.location.pathname}?room=${activeRoomCode}`;
    try {
      await navigator.clipboard.writeText(url);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 1800);
    } catch {
      prompt("아래 초대 링크를 복사해서 보내주세요:", url);
    }
  };

  const handleToggleNotifications = async () => {
    if (!notificationsEnabled) {
      setNotificationsEnabled(true);
      localStorage.setItem("chat_notifications_enabled", "true");
      const perm = await requestNotificationPermission();
      playNotificationChime();
      if (perm === "denied") {
        alert("브라우저 설정에서 알림이 차단되어 있습니다. 알림음과 탭 표시는 계속 작동합니다.");
      }
    } else {
      setNotificationsEnabled(false);
      localStorage.setItem("chat_notifications_enabled", "false");
    }
  };

  const handleLeaveRoom = async () => {
    saveSession(null);
    hasInitializedMessagesRef.current = false;
    knownMessageIdsRef.current.clear();
    unreadTabCountRef.current = 0;
    document.title = BASE_TITLE;
    await chatRef.current?.leave();
    setActiveRoomCode(null);
    setPartner(null);
    setMessages([]);
    setPartnerTyping(null);
    const url = new URL(window.location.href);
    url.searchParams.delete("room");
    window.history.replaceState({}, "", url.toString());
  };

  if (!activeRoomCode) {
    return (
      <div className="app-shell">
        <div className="lobby-card">
          <div className="lobby-header">
            <div>
              <div className="lobby-badge">
                <Lock size={12} />
                1:1 전용 · 실시간 동기화
              </div>
              <h1 className="lobby-title">우리만의 채팅방</h1>
              <p className="lobby-subtitle">
                둘만 들어올 수 있는 미니멀한 비공개 대화방입니다.
              </p>
            </div>
            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              aria-label="테마 전환"
              title="테마 전환"
            >
              {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
            </button>
          </div>

          <div className="mode-tabs">
            <button
              type="button"
              className={`mode-tab ${mode === "create" ? "active" : ""}`}
              onClick={() => {
                setMode("create");
                setJoinError("");
                if (!roomCodeInput) setRoomCodeInput(generateRoomCode());
              }}
            >
              새 방 만들기
            </button>
            <button
              type="button"
              className={`mode-tab ${mode === "join" ? "active" : ""}`}
              onClick={() => {
                setMode("join");
                setJoinError("");
              }}
            >
              방 입장하기
            </button>
          </div>

          <form onSubmit={handleJoinSubmit}>
            <div className="form-group">
              <label className="form-label" htmlFor="nickname">
                내 닉네임
              </label>
              <input
                id="nickname"
                className="text-input"
                type="text"
                placeholder="예: 민수"
                maxLength={20}
                value={nickname}
                onChange={(e) => setNickname(e.target.value)}
              />
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="roomCode">
                방 코드
              </label>
              <div className="input-row">
                <input
                  id="roomCode"
                  className="text-input"
                  type="text"
                  placeholder="예: OUR724"
                  maxLength={20}
                  value={roomCodeInput}
                  onChange={(e) => setRoomCodeInput(e.target.value.toUpperCase())}
                />
                {mode === "create" && (
                  <button
                    type="button"
                    className="icon-btn"
                    onClick={() => setRoomCodeInput(generateRoomCode())}
                    title="랜덤 코드 생성"
                  >
                    <Dices size={18} />
                  </button>
                )}
              </div>
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="passcode">
                비밀번호 <span>(선택사항)</span>
              </label>
              <input
                id="passcode"
                className="text-input"
                type="password"
                placeholder={
                  mode === "create"
                    ? "비워두면 비밀번호 없이 입장"
                    : "방에 비밀번호가 있다면 입력"
                }
                maxLength={30}
                value={passcodeInput}
                onChange={(e) => setPasscodeInput(e.target.value)}
              />
            </div>

            {joinError && <div className="error-banner">{joinError}</div>}

            <button className="primary-btn" type="submit" disabled={isJoining}>
              <MessageCircleHeart size={18} />
              {isJoining ? "연결 중..." : mode === "create" ? "방 만들고 입장하기" : "채팅방 입장하기"}
            </button>
          </form>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <div className="chat-card">
        <header className="chat-header">
          <div className="partner-info">
            <span className={`status-dot ${partner && isConnected ? "online" : ""}`} />
            <div style={{ minWidth: 0 }}>
              <div className="partner-name">
                {partner ? partner.nickname : "우리만의 대화방"}
              </div>
              <div className="partner-sub">
                {!isConnected
                  ? "네트워크 재연결 중..."
                  : partner
                    ? "현재 접속 중"
                    : "상대방 오프라인 (메시지를 남겨둘 수 있어요)"}
              </div>
            </div>
          </div>

          <div className="header-actions">
            <button
              type="button"
              className="room-pill"
              onClick={handleCopyInviteLink}
              title="초대 링크 복사"
            >
              <span>#{activeRoomCode}</span>
              {copiedLink ? <Check size={14} color="var(--online)" /> : <Copy size={14} />}
            </button>

            <button
              type="button"
              className="icon-btn ghost"
              onClick={handleToggleNotifications}
              title={notificationsEnabled ? "알림 끄기" : "알림 켜기"}
              style={{ color: notificationsEnabled ? "var(--accent)" : undefined }}
            >
              {notificationsEnabled ? <Bell size={17} /> : <BellOff size={17} />}
            </button>

            <button
              type="button"
              className="icon-btn ghost"
              onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              title="테마 전환"
            >
              {theme === "light" ? <Moon size={17} /> : <Sun size={17} />}
            </button>

            <button
              type="button"
              className="icon-btn ghost"
              onClick={handleLeaveRoom}
              title="나가기"
            >
              <LogOut size={17} />
            </button>
          </div>
        </header>

        <main className="messages-area">
          {messages.length === 0 && (
            <div className="empty-state">
              <div className="empty-state-icon">
                <MessageCircleHeart size={22} />
              </div>
              <strong>둘만의 대화가 시작되었어요</strong>
              <p>
                오른쪽 위 <strong>#{activeRoomCode}</strong> 버튼을 누르면 초대 링크가 복사됩니다.
              </p>
            </div>
          )}

          {messages.map((item) => {
            const isMe = item.senderClientId === clientId;
            const isReadByPartner = item.readBy.some((id) => id !== item.senderClientId);
            const reactionEntries = Object.entries(item.reactions || {});

            return (
              <div key={item.id} className={`msg-row ${isMe ? "me" : "partner"}`}>
                {!isMe && <div className="msg-sender">{item.senderNickname}</div>}

                <div className="msg-bubble-wrap">
                  {item.type === "heart" ? (
                    <div className="msg-bubble heart-bubble">💓</div>
                  ) : item.type === "image" && item.imageData ? (
                    <div className="msg-bubble image-bubble">
                      <img
                        src={item.imageData}
                        alt="첨부 이미지"
                        className="msg-image"
                        onClick={() => setLightboxSrc(item.imageData || null)}
                      />
                    </div>
                  ) : (
                    <div className="msg-bubble">{item.text}</div>
                  )}

                  <div className="msg-meta">
                    {isMe && isReadByPartner && <span className="read-label">읽음</span>}
                    <span>{formatTime(item.timestamp)}</span>
                  </div>

                  <div className="reaction-picker">
                    {QUICK_REACTIONS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        className="reaction-btn"
                        onClick={() => handleToggleReaction(item, emoji)}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                </div>

                {reactionEntries.length > 0 && (
                  <div className="reaction-bar">
                    {reactionEntries.map(([emoji, userIds]) => (
                      <button
                        key={emoji}
                        type="button"
                        className={`reaction-chip ${userIds.includes(clientId) ? "active" : ""}`}
                        onClick={() => handleToggleReaction(item, emoji)}
                      >
                        <span>{emoji}</span>
                        <span>{userIds.length}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
          <div ref={messagesEndRef} />
        </main>

        <div className="typing-bar">
          {partnerTyping && (
            <>
              <span>{partnerTyping}님이 입력 중</span>
              <span className="typing-dots">
                <span />
                <span />
                <span />
              </span>
            </>
          )}
        </div>

        <footer className="chat-input-bar">
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            hidden
            onChange={handleImageSelect}
          />
          <button
            type="button"
            className="icon-btn"
            onClick={() => fileInputRef.current?.click()}
            title="사진 보내기"
          >
            <ImageIcon size={18} />
          </button>

          <button
            type="button"
            className="icon-btn"
            onClick={sendHeartPing}
            title="하트 보내기"
            style={{ color: "var(--accent)" }}
          >
            <Heart size={18} />
          </button>

          <textarea
            className="chat-textarea"
            rows={1}
            placeholder="메시지를 입력하세요..."
            value={draft}
            onChange={handleDraftChange}
            onKeyDown={handleKeyDown}
          />

          <button
            type="button"
            className="send-btn"
            onClick={sendTextMessage}
            disabled={!draft.trim()}
            title="전송"
          >
            <Send size={17} />
          </button>
        </footer>
      </div>

      {lightboxSrc && (
        <div className="lightbox" onClick={() => setLightboxSrc(null)}>
          <img src={lightboxSrc} alt="확대 이미지" />
        </div>
      )}
    </div>
  );
}
