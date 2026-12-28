import type {
  Conversation,
  ConversationThread,
} from '../../domain/conversation/conversation.js';
import {
  setSettingsSyncCount,
  timeSettingsSyncStep,
} from './settings-sync-timing.js';

// Keep projection sync below small Supavisor session-pool limits. A settings
// change must inspect every stored conversation's threads, but it must not open
// one database query per conversation at the same time.
const CONVERSATION_THREAD_EXPORT_BATCH_SIZE = 4;

export async function listConversationThreadsInBatches(
  conversations: readonly Conversation[],
  listThreads: (
    conversationId: Conversation['id'],
  ) => Promise<ConversationThread[]>,
): Promise<ConversationThread[]> {
  const threads: ConversationThread[] = [];

  for (
    let start = 0;
    start < conversations.length;
    start += CONVERSATION_THREAD_EXPORT_BATCH_SIZE
  ) {
    const batch = conversations.slice(
      start,
      start + CONVERSATION_THREAD_EXPORT_BATCH_SIZE,
    );
    const batchThreads = await timeSettingsSyncStep('listThreads', () =>
      Promise.all(batch.map((conversation) => listThreads(conversation.id))),
    );
    threads.push(...batchThreads.flat());
  }

  setSettingsSyncCount('conversations', conversations.length);
  setSettingsSyncCount('threads', threads.length);
  return threads;
}
