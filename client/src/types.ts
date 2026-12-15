export interface ChatUser {
  clientId: string;
  nickname: string;
  joinedAt: number;
}

export interface ChatMessage {
  id: string;
  senderClientId: string;
  senderNickname: string;
  type: "text" | "image" | "heart";
  text: string;
  imageData?: string;
  timestamp: number;
  readBy: string[];
  reactions?: Record<string, string[]>;
}

export interface SystemMessage {
  id: string;
  kind: "system";
  text: string;
  timestamp: number;
}

export type TimelineItem =
  | (ChatMessage & { kind: "message" })
  | SystemMessage;

export interface RoomState {
  roomCode: string;
  hasPasscode: boolean;
  users: ChatUser[];
  messages: ChatMessage[];
}
