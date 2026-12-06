import { createContext, useContext, useMemo, useState } from "react";

/**
 * Which conversation is on screen right now.
 *
 * The Inbox registers the open chat here and the global notification watcher
 * reads it: a toast/native notification is pointless while the agent is staring
 * at that thread. Keyed by channel + phone because the same number can exist in
 * two channels.
 */
export type ActiveChat = {
  channelId: number;
  phone: string;
};

type InboxPresenceContextValue = {
  activeChat: ActiveChat | null;
  setActiveChat: (chat: ActiveChat | null) => void;
};

const InboxPresenceContext = createContext<InboxPresenceContextValue | undefined>(undefined);

export function InboxPresenceProvider({ children }: { children: React.ReactNode }) {
  const [activeChat, setActiveChat] = useState<ActiveChat | null>(null);
  const value = useMemo(() => ({ activeChat, setActiveChat }), [activeChat]);
  return (
    <InboxPresenceContext.Provider value={value}>{children}</InboxPresenceContext.Provider>
  );
}

export function useInboxPresence() {
  const context = useContext(InboxPresenceContext);
  if (context === undefined) {
    throw new Error("useInboxPresence must be used within an InboxPresenceProvider");
  }
  return context;
}
