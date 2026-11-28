import { ChatSession } from '../../src/chat-session';
import { SessionTabs } from '../../src/session-tabs';

/** Mount existing single-session view fixtures without starting a real process. */
export function tabsFor(chat: ChatSession, create?: () => ChatSession): SessionTabs {
  let first = true;
  const tabs = new SessionTabs(() => {
    if (first) { first = false; return chat; }
    if (!create) throw new Error('This fixture does not create additional sessions.');
    return create();
  }, () => undefined);
  tabs.initialize(false);
  return tabs;
}
