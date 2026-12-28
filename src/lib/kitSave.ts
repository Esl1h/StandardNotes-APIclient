/**
 * editor-kit saves into the last note the app streamed, even one sent as
 * metadata only, before its text is on screen. And its component-relay sends
 * a pending note when the app switches to another, but keeps it queued, to go
 * out again with the next save. It also keeps every message it sent, to match
 * the replies, and each save holds the whole note. These are their private
 * fields.
 */
export interface KitNote {
  uuid: string;
  content?: object;
}

interface KitInternals {
  note?: KitNote;
  componentRelay?: {
    pendingSaveTimeout?: unknown;
    pendingSaveItems?: unknown[];
    sentMessages?: Array<{ action: string; data?: unknown }>;
  };
}

/**
 * Runs `save` against the note on screen. `shown` is the note whose text was
 * last delivered; the return value is what to pass as `shown` next time.
 */
export function saveToShownNote(
  editorKit: object,
  shown: KitNote | undefined,
  text: string,
  save: () => void
): KitNote | undefined {
  const kit = editorKit as KitInternals;
  const relay = kit.componentRelay;
  // With no save waiting, whatever is queued has already been sent.
  if (relay && !relay.pendingSaveTimeout) relay.pendingSaveItems = [];
  // Replies only need the id and the callback of the messages already sent.
  for (const message of relay?.sentMessages ?? []) {
    if (message.action === 'save-items') message.data = {};
  }
  const latest = kit.note;
  // Of the same note, the latest item is kept: it has the newer metadata.
  const target = shown && latest && latest.uuid !== shown.uuid ? shown : latest;
  kit.note = target;
  // Now too: a save of another note can take this one's place in the queue.
  if (target?.content) (target.content as { text?: string }).text = text;
  try {
    save();
  } finally {
    kit.note = latest;
  }
  return target ?? shown;
}
