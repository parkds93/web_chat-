import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from "react";
import {
  Check,
  Copy,
  Dices,
  Heart,
  Image as ImageIcon,
  Lock,
  LogOut,
  MessageCircleHeart,
  Moon,
  RefreshCw,
  Send,
  Sun,
} from "lucide-react";
import { getOrCreateClientId, P2PChatClient, type ConnectionStatus } from "./p2p";
import type { ChatMessage, ChatUser, TimelineItem } from "./types";

const QUICK_REACTIONS = ["❤️", "😂", "👍", "🥺"];
const SESSION_KEY = "private_chat_active_session";

interface SavedSession {
  mode: "create" | "join";
  roomCode: string;
  nickname: string;
  passcode: string;
}

function loadSavedSession(): SavedSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as SavedSession;
    if (parsed && parsed.roomCode && parsed.nickname && (parsed.mode === "create" || parsed.mode === "join")) {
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
      sessionStorage.removeItem(SESSION_KEY);
    } else {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify(session));
    }
  } catch {
    // ignore
  }
}

function loadSavedTimeline(roomCode: string): TimelineItem[] {
  try {
    const raw = sessionStorage.getItem(`private_chat_timeline_${roomCode}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveTimeline(roomCode: string, items: TimelineItem[]) {
  try {
    // Keep last 120 items; drop large inline images only if storage quota is exceeded
    const trimmed = items.slice(-120);
    sessionStorage.setItem(`private_chat_timeline_${roomCode}`, JSON.stringify(trimmed));
  } catch {
    try {
      const textOnly = items
        .slice(-80)
        .filter((item) => item.kind !== "message" || item.type !== "image");
      sessionStorage.setItem(`private_chat_timeline_${roomCode}`, JSON.stringify(textOnly));
    } catch {
      // ignore quota errors
    }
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

function applyReactionToggle(
  prev: TimelineItem[],
  messageId: string,
  emoji: string,
  actorClientId: string
): TimelineItem[] {
  return prev.map((item) => {
    if (item.kind !== "message" || item.id !== messageId) return item;
    const reactions: Record<string, string[]> = { ...(item.reactions || {}) };
    const list = Array.isArray(reactions[emoji]) ? [...reactions[emoji]] : [];
    const idx = list.indexOf(actorClientId);
    if (idx >= 0) {
      list.splice(idx, 1);
    } else {
      list.push(actorClientId);
    }
    if (list.length === 0) {
      delete reactions[emoji];
    } else {
      reactions[emoji] = list;
    }
    return { ...item, reactions };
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
  const [nickname, setNickname] = useState(() => sessionStorage.getItem("chat_nickname") || "");
  const [roomCodeInput, setRoomCodeInput] = useState(() => initialRoomFromUrl || generateRoomCode());
  const [passcodeInput, setPasscodeInput] = useState("");
  const [joinError, setJoinError] = useState("");
  const [isJoining, setIsJoining] = useState(false);

  const [activeRoomCode, setActiveRoomCode] = useState<string | null>(null);
  const [partner, setPartner] = useState<ChatUser | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("idle");
  const [timeline, setTimeline] = useState<TimelineItem[]>([]);
  const [partnerTyping, setPartnerTyping] = useState<string | null>(null);

  const [draft, setDraft] = useState("");
  const [copiedLink, setCopiedLink] = useState(false);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const typingTimeoutRef = useRef<number | null>(null);
  const isTypingRef = useRef(false);
  const timelineRef = useRef<TimelineItem[]>([]);
  timelineRef.current = timeline;

  const p2pRef = useRef<P2PChatClient | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("chat_theme", theme);
  }, [theme]);

  useEffect(() => {
    const client = new P2PChatClient(
      {
        onPartnerChanged: (nextPartner) => {
          setPartner(nextPartner);
        },
        onStatusChanged: (status) => {
          setConnectionStatus(status);
        },
        onSyncMessages: (incoming) => {
          setTimeline((prev) => {
            const existingIds = new Set(
              prev.filter((item) => item.kind === "message").map((item) => item.id)
            );
            const missing: TimelineItem[] = incoming
              .filter((m) => !existingIds.has(m.id))
              .map((m) => ({ ...m, kind: "message" }));
            return missing.length > 0 ? [...prev, ...missing] : prev;
          });
        },
        onMessage: (msg) => {
          setTimeline((prev) => {
            if (prev.some((item) => item.kind === "message" && item.id === msg.id)) return prev;
            return [...prev, { ...msg, kind: "message" }];
          });
          if (msg.senderClientId !== clientId && document.visibilityState === "visible") {
            client.sendMarkRead([msg.id]);
          }
        },
        onSystemMessage: (text) => {
          setTimeline((prev) => [
            ...prev,
            {
              id: `sys-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
              kind: "system",
              text,
              timestamp: Date.now(),
            },
          ]);
        },
        onPartnerTyping: (name) => {
          setPartnerTyping(name);
        },
        onMessagesRead: (readerClientId, messageIds) => {
          const idSet = new Set(messageIds);
          setTimeline((prev) =>
            prev.map((item) => {
              if (item.kind !== "message" || !idSet.has(item.id)) return item;
              if (item.readBy.includes(readerClientId)) return item;
              return { ...item, readBy: [...item.readBy, readerClientId] };
            })
          );
        },
        onReactionToggle: (messageId, emoji, actorClientId) => {
          setTimeline((prev) => applyReactionToggle(prev, messageId, emoji, actorClientId));
        },
      },
      () =>
        timelineRef.current
          .filter((item): item is ChatMessage & { kind: "message" } => item.kind === "message")
          .slice(-200)
          .map(({ kind: _k, ...rest }) => rest)
    );

    p2pRef.current = client;

    // Release PeerJS ID cleanly on refresh so host can immediately reclaim it
    const onBeforeUnload = () => {
      client.destroy();
    };
    window.addEventListener("beforeunload", onBeforeUnload);

    // Auto-rejoin active room after page refresh
    const saved = loadSavedSession();
    if (saved) {
      const urlRoom = new URLSearchParams(window.location.search).get("room")?.toUpperCase();
      if (!urlRoom || urlRoom === saved.roomCode) {
        setNickname(saved.nickname);
        setRoomCodeInput(saved.roomCode);
        setPasscodeInput(saved.passcode);
        setMode(saved.mode);
        setActiveRoomCode(saved.roomCode);
        setTimeline(loadSavedTimeline(saved.roomCode));
        setConnectionStatus("reconnecting");

        (async () => {
          if (saved.mode === "create") {
            let res: { ok: boolean; roomCode?: string; error?: string } = { ok: false };
            for (let attempt = 0; attempt < 4; attempt++) {
              res = await client.createRoom({
                roomCode: saved.roomCode,
                nickname: saved.nickname,
                passcode: saved.passcode,
                clientId,
              });
              if (res.ok) break;
              await new Promise((r) => setTimeout(r, 1200));
            }
            if (!res.ok) {
              saveSession(null);
              setActiveRoomCode(null);
              setJoinError(res.error || "방 복구에 실패했습니다. 다시 입장해주세요.");
            }
          } else {
            const res = await client.joinRoom({
              roomCode: saved.roomCode,
              nickname: saved.nickname,
              passcode: saved.passcode,
              clientId,
            });
            if (res.ok) {
              setPartner(res.partner || null);
              if (res.messages && res.messages.length > 0) {
                setTimeline((prev) => {
                  const existingIds = new Set(
                    prev.filter((item) => item.kind === "message").map((item) => item.id)
                  );
                  const missing: TimelineItem[] = res.messages!
                    .filter((m) => !existingIds.has(m.id))
                    .map((m) => ({ ...m, kind: "message" }));
                  return missing.length > 0 ? [...prev, ...missing] : prev;
                });
              }
            } else {
              saveSession(null);
              setActiveRoomCode(null);
              setJoinError(res.error || "방 재입장에 실패했습니다.");
            }
          }
        })();
      }
    }

    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      client.destroy();
    };
  }, [clientId]);

  useEffect(() => {
    if (activeRoomCode) {
      saveTimeline(activeRoomCode, timeline);
    }
  }, [activeRoomCode, timeline]);

  const markPartnerMessagesRead = (items: TimelineItem[]) => {
    if (!activeRoomCode || document.visibilityState !== "visible") return;
    const unreadIds = items
      .filter(
        (item): item is ChatMessage & { kind: "message" } =>
          item.kind === "message" &&
          item.senderClientId !== clientId &&
          !item.readBy.includes(clientId)
      )
      .map((m) => m.id);

    if (unreadIds.length > 0) {
      p2pRef.current?.sendMarkRead(unreadIds);
      setTimeline((prev) =>
        prev.map((item) => {
          if (item.kind !== "message" || !unreadIds.includes(item.id)) return item;
          if (item.readBy.includes(clientId)) return item;
          return { ...item, readBy: [...item.readBy, clientId] };
        })
      );
    }
  };

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        p2pRef.current?.ensureConnected();
        markPartnerMessagesRead(timelineRef.current);
      }
    };
    const onOnline = () => {
      p2pRef.current?.ensureConnected();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  });

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [timeline, partnerTyping]);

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

    const client = p2pRef.current;
    if (!client) return;

    setIsJoining(true);
    sessionStorage.setItem("chat_nickname", trimmedName);

    if (mode === "create") {
      const res = await client.createRoom({
        roomCode: trimmedCode,
        nickname: trimmedName,
        passcode: passcodeInput.trim(),
        clientId,
      });
      setIsJoining(false);
      if (!res.ok || !res.roomCode) {
        setJoinError(res.error || "방 생성에 실패했습니다.");
        return;
      }
      setActiveRoomCode(res.roomCode);
      setPartner(null);
      setTimeline(loadSavedTimeline(res.roomCode));
      setPartnerTyping(null);
      saveSession({
        mode: "create",
        roomCode: res.roomCode,
        nickname: trimmedName,
        passcode: passcodeInput.trim(),
      });

      const url = new URL(window.location.href);
      url.searchParams.set("room", res.roomCode);
      window.history.replaceState({}, "", url.toString());
    } else {
      const res = await client.joinRoom({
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
      const syncedTimeline: TimelineItem[] = (res.messages || []).map((m) => ({
        ...m,
        kind: "message",
      }));
      setActiveRoomCode(res.roomCode);
      setPartner(res.partner || null);
      setTimeline(syncedTimeline);
      setPartnerTyping(null);
      saveSession({
        mode: "join",
        roomCode: res.roomCode,
        nickname: trimmedName,
        passcode: passcodeInput.trim(),
      });

      const url = new URL(window.location.href);
      url.searchParams.set("room", res.roomCode);
      window.history.replaceState({}, "", url.toString());

      const unreadIds = (res.messages || [])
        .filter((m) => m.senderClientId !== clientId && !m.readBy.includes(clientId))
        .map((m) => m.id);
      if (unreadIds.length > 0) {
        client.sendMarkRead(unreadIds);
      }
    }
  };

  const emitTyping = (typing: boolean) => {
    if (isTypingRef.current !== typing) {
      isTypingRef.current = typing;
      p2pRef.current?.sendTyping(typing);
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

  const pushLocalAndSend = (msg: ChatMessage) => {
    setTimeline((prev) => [...prev, { ...msg, kind: "message" }]);
    p2pRef.current?.sendMessage(msg);
  };

  const sendTextMessage = () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    emitTyping(false);
    if (typingTimeoutRef.current) window.clearTimeout(typingTimeoutRef.current);

    pushLocalAndSend({
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      senderClientId: clientId,
      senderNickname: nickname.trim() || "나",
      type: "text",
      text,
      timestamp: Date.now(),
      readBy: [clientId],
      reactions: {},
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
    pushLocalAndSend({
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      senderClientId: clientId,
      senderNickname: nickname.trim() || "나",
      type: "heart",
      text: "💓",
      timestamp: Date.now(),
      readBy: [clientId],
      reactions: {},
    });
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
      pushLocalAndSend({
        id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        senderClientId: clientId,
        senderNickname: nickname.trim() || "나",
        type: "image",
        text: "",
        imageData: result,
        timestamp: Date.now(),
        readBy: [clientId],
        reactions: {},
      });
    };
    reader.readAsDataURL(file);
  };

  const handleToggleReaction = (messageId: string, emoji: string) => {
    setTimeline((prev) => applyReactionToggle(prev, messageId, emoji, clientId));
    p2pRef.current?.sendToggleReaction(messageId, emoji);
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

  const handleLeaveRoom = () => {
    saveSession(null);
    if (activeRoomCode) {
      sessionStorage.removeItem(`private_chat_timeline_${activeRoomCode}`);
    }
    p2pRef.current?.leave();
    setActiveRoomCode(null);
    setPartner(null);
    setConnectionStatus("idle");
    setTimeline([]);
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
                1:1 P2P 암호화 · 최대 2명
              </div>
              <h1 className="lobby-title">우리만의 채팅방</h1>
              <p className="lobby-subtitle">
                서버에 기록이 남지 않는 둘만의 실시간 비공개 대화방입니다.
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
            <span
              className={`status-dot ${
                connectionStatus === "connected" ? "online" : ""
              }`}
            />
            <div style={{ minWidth: 0 }}>
              <div className="partner-name">
                {partner ? partner.nickname : "상대방 대기 중..."}
              </div>
              <div className="partner-sub">
                {connectionStatus === "connected"
                  ? "P2P 직접 연결됨"
                  : connectionStatus === "reconnecting"
                    ? "일시 끊김 · 자동 재연결 중..."
                    : "초대 링크를 공유해 주세요"}
              </div>
            </div>
          </div>

          <div className="header-actions">
            {connectionStatus === "reconnecting" && (
              <button
                type="button"
                className="icon-btn ghost"
                onClick={() => p2pRef.current?.ensureConnected()}
                title="다시 연결"
              >
                <RefreshCw size={16} />
              </button>
            )}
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
          {timeline.length === 0 && (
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

          {timeline.map((item) => {
            if (item.kind === "system") {
              return (
                <div key={item.id} className="system-msg">
                  {item.text}
                </div>
              );
            }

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
                        onClick={() => handleToggleReaction(item.id, emoji)}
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
                        onClick={() => handleToggleReaction(item.id, emoji)}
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
