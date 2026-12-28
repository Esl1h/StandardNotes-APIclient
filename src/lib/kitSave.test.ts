/**
 * The switch between two notes, through the real editor-kit and a fake app.
 */
import EditorKit from '@standardnotes/editor-kit';
import { saveToShownNote, type KitNote } from './kitSave';

interface Message {
  action: string;
  data: { items: Array<{ uuid: string; content: { text: string } }> };
}

const connect = async () => {
  vi.useFakeTimers();
  const posted: Message[] = [];
  // Copied on arrival: the relay keeps changing the objects it sends.
  vi.spyOn(window.parent, 'postMessage').mockImplementation(
    (message: unknown) => void posted.push(JSON.parse(JSON.stringify(message)))
  );
  const app = async (data: object) => {
    window.dispatchEvent(
      new MessageEvent('message', { data, origin: 'null', source: window.parent })
    );
    await vi.advanceTimersByTimeAsync(0);
  };
  let shown: KitNote | undefined;
  const kit = new EditorKit(
    {
      onNoteValueChange: async (note) => {
        shown = note;
      },
      setEditorRawText: () => {},
      handleRequestForContentHeight: () => undefined,
    },
    { mode: 'plaintext', coallesedSaving: true, coallesedSavingDelay: 350 }
  );
  await app({
    action: 'component-registered',
    sessionKey: 'k',
    componentData: {},
    data: { environment: 'web', platform: 'linux', uuid: 'c', activeThemeUrls: [] },
  });
  const stream = posted.find((message) => message.action === 'stream-context-item');
  const open = (uuid: string, extra: object = {}) =>
    app({
      action: 'reply',
      original: stream,
      data: { item: { uuid, content: { text: `${uuid} text` }, ...extra } },
    });
  const edit = (text: string) => {
    shown = saveToShownNote(kit, shown, text, () => kit.onEditorValueChanged(text));
  };
  const saves = () =>
    posted
      .filter((message) => message.action === 'save-items')
      .map((message) => message.data.items.map((item) => `${item.uuid}: ${item.content.text}`));
  const kept = () =>
    (
      kit as unknown as { componentRelay: { sentMessages: Message[] } }
    ).componentRelay.sentMessages.filter((message) => message.action === 'save-items');
  return { open, edit, saves, kept, wait: () => vi.advanceTimersByTime(400) };
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('saves an edit into the note on screen, not into the one being opened', async () => {
  const { open, edit, saves, wait } = await connect();
  await open('A');
  // The app can send the metadata of the next note before its text.
  await open('B', { isMetadataUpdate: true });
  edit('A edited');
  await open('B');
  edit('B edited');
  wait();
  expect(saves().flat()).toContain('A: A edited');
  expect(saves().flat()).toContain('B: B edited');
  expect(saves().flat()).not.toContain('B: A edited');
});

it('does not send a note again after switching away from it', async () => {
  const { open, edit, saves, wait } = await connect();
  await open('A');
  edit('A edited');
  await open('B');
  edit('B edited');
  wait();
  expect(saves()).toEqual([['A: A edited'], ['B: B edited']]);
});

it('keeps no copy of the note from the saves before the last', async () => {
  const { open, edit, saves, kept, wait } = await connect();
  await open('A');
  for (const text of ['one', 'two', 'three']) {
    edit(text);
    wait();
  }
  expect(saves()).toEqual([['A: one'], ['A: two'], ['A: three']]);
  expect(kept().map((message) => message.data)).toEqual([
    {},
    {},
    expect.objectContaining({ items: expect.anything() }),
  ]);
});
