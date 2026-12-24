import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelAdapter, ChannelRegistration, ChannelSetup } from './adapter.js';

const fixture = vi.hoisted(() => ({
  registrations: new Map<string, ChannelRegistration>(),
  handlers: new Map<string, (event: Record<string, unknown>) => unknown>(),
  send: vi.fn(async () => ({ key: { id: 'sent' } })),
  download: vi.fn(async () => Buffer.from('ogg')),
  writeFile: vi.fn(),
}));
vi.mock('./channel-registry.js', () => ({
  registerChannelAdapter: (name: string, registration: ChannelRegistration) =>
    fixture.registrations.set(name, registration),
}));
vi.mock('../env.js', () => ({ readEnvFile: () => ({ WHATSAPP_ENABLED: 'true', ASSISTANT_HAS_OWN_NUMBER: 'true' }) }));
vi.mock('fs', () => ({ default: { existsSync: () => false, mkdirSync: vi.fn(), writeFileSync: fixture.writeFile } }));
vi.mock('@whiskeysockets/baileys', async (importOriginal) => ({
  // The real unwrapping: the HD copy of a photo comes inside a wrapper.
  normalizeMessageContent: (await importOriginal<typeof import('@whiskeysockets/baileys')>()).normalizeMessageContent,
  proto: (await importOriginal<typeof import('@whiskeysockets/baileys')>()).proto,
  downloadMediaMessage: fixture.download,
  makeWASocket: () => ({
    user: { id: 'bot:1@s.whatsapp.net' },
    ev: {
      on: (event: string, handler: (event: Record<string, unknown>) => unknown) => fixture.handlers.set(event, handler),
    },
    sendMessage: fixture.send,
    sendPresenceUpdate: async () => {},
    groupFetchAllParticipating: async () => ({}),
    end: vi.fn(),
  }),
  useMultiFileAuthState: async () => ({ state: { creds: { me: { id: 'bot' } }, keys: {} }, saveCreds: vi.fn() }),
  makeCacheableSignalKeyStore: () => ({}),
  Browsers: { macOS: () => [] },
  DisconnectReason: {},
}));
import './whatsapp.js';

afterEach(() => {
  fixture.handlers.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('dispatches the whole real upsert batch while two host decisions are pending', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('2.3000.123456')),
  );
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
  const adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const decisions: Array<(value: 'accepted') => void> = [];
  const onAction = vi.fn((_id: string) => new Promise<'accepted'>((resolve) => decisions.push(resolve)));
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const setup = adapter.setup({ onAction, onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
  fixture.handlers.get('connection.update')!({ connection: 'open' });
  await setup;
  try {
    for (const id of ['a', 'b']) {
      await adapter.deliver(`${id}@g.us`, null, {
        kind: 'chat-sdk',
        content: {
          type: 'ask_question',
          questionId: id,
          title: 'Approve',
          question: 'Allow?',
          options: [{ label: 'Approve', value: 'approve', selectedLabel: 'Approved' }],
        },
      });
    }
    fixture.send.mockClear();
    const batch = fixture.handlers.get('messages.upsert')!({
      messages: [
        ['a', '/approve'],
        ['c', 'hello'],
        ['b', '/approve'],
        ['a', 'more'],
        ['d', 'last'],
      ].map(([chat, text], i) => ({
        key: { remoteJid: `${chat}@g.us`, participant: 'owner@s.whatsapp.net', id: `${i}` },
        messageTimestamp: 1,
        message: { conversation: text },
      })),
    });
    // Observe before releasing either decision: awaiting a host answer in the
    // actual messages.upsert loop must fail these assertions.
    await vi.waitFor(
      () => {
        expect(onAction).toHaveBeenCalledTimes(2);
        expect(onInbound).toHaveBeenCalledTimes(3);
      },
      { timeout: 500 },
    );
    await batch;
    expect(onInbound.mock.calls.map(([, , message]) => message)).toEqual(
      ['hello', 'more', 'last'].map((text) => expect.objectContaining({ content: expect.objectContaining({ text }) })),
    );
    expect(onAction.mock.calls.map(([id]) => id)).toEqual(['a', 'b']);
    expect(fixture.send).not.toHaveBeenCalled();
    decisions.forEach((resolve) => resolve('accepted'));
    await vi.waitFor(() => expect(fixture.send).toHaveBeenCalledTimes(2));
  } finally {
    decisions.forEach((resolve) => resolve('accepted'));
    await adapter.teardown();
  }
});

it('marks a push-to-talk voice note as a voice note, and leaves other audio alone', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('2.3000.123456')),
  );
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
  const adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const setup = adapter.setup({ onAction: vi.fn(), onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
  fixture.handlers.get('connection.update')!({ connection: 'open' });
  await setup;
  try {
    await fixture.handlers.get('messages.upsert')!({
      messages: [{ ptt: true }, { ptt: false }].map((audioMessage, i) => ({
        key: { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net', id: `${i}` },
        messageTimestamp: 1,
        message: { audioMessage },
      })),
    });
    const attachments = onInbound.mock.calls.map(
      ([, , message]) => (message.content as { attachments?: unknown[] }).attachments,
    );
    const data = Buffer.from('ogg').toString('base64');
    expect(attachments).toStrictEqual([
      [{ type: 'voice', name: expect.stringMatching(/^voice-.*\.ogg$/), data, size: 3, isVoiceNote: true }],
      [{ type: 'audio', name: expect.stringMatching(/^audio-.*\.ogg$/), data, size: 3 }],
    ]);
  } finally {
    await adapter.teardown();
  }
});

// The container mounts only the session dir, so the adapter must not stage media
// itself: it hands the bytes to the host, whose extractAttachmentFiles writes them
// into the session inbox and sets localPath.
it('hands inbound media to the host as base64, never as a path of its own', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('2.3000.123456')),
  );
  vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
  const adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const setup = adapter.setup({ onAction: vi.fn(), onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
  await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
  fixture.handlers.get('connection.update')!({ connection: 'open' });
  await setup;
  fixture.download.mockClear();
  fixture.writeFile.mockClear();
  try {
    await fixture.handlers.get('messages.upsert')!({
      messages: [
        { imageMessage: { mimetype: 'image/jpeg', caption: 'look' } },
        { documentMessage: { mimetype: 'application/pdf', fileName: 'report.pdf' } },
        { documentMessage: { mimetype: 'application/pdf', fileName: `${'x'.repeat(300)}.pdf` } },
        { documentMessage: { mimetype: 'video/mp4', fileName: 'huge.mp4', fileLength: 21 * 1024 * 1024 } },
      ].map((message, i) => ({
        key: { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net', id: `${i}` },
        messageTimestamp: 1,
        message,
      })),
    });
    const contents = onInbound.mock.calls.map(
      ([, , message]) => message.content as { text: string; attachments?: Array<Record<string, unknown>> },
    );
    const data = Buffer.from('ogg').toString('base64');
    expect(contents[0].attachments).toStrictEqual([
      { type: 'image', name: expect.stringMatching(/^image-.*\.jpg$/), data, size: 3, mimeType: 'image/jpeg' },
    ]);
    expect(contents[1].attachments).toStrictEqual([
      { type: 'document', name: 'report.pdf', data, size: 3, mimeType: 'application/pdf' },
    ]);
    // A name the host could not write would drop the whole message there.
    expect(contents[2].attachments?.[0].name).toMatch(/^document-\d+$/);
    // Too large to carry inline: not downloaded, and the agent is told.
    expect(contents[3].attachments ?? []).toEqual([]);
    expect(contents[3].text).toContain('[document could not be downloaded]');
    expect(fixture.download).toHaveBeenCalledTimes(3);
    expect(fixture.writeFile).not.toHaveBeenCalled();
  } finally {
    await adapter.teardown();
  }
});

// WhatsApp sends a photo in HD as two messages with different ids: the normal copy,
// then the HD copy, linked to the first one and wrapped in associatedChildMessage.
describe('a photo sent in HD', () => {
  const chat = { remoteJid: 'c@g.us', participant: 'owner@s.whatsapp.net' };
  const normalCopy = (id = 'normal', key = {}, contextInfo: object = { pairedMediaType: 3 }) => ({
    key: { ...chat, id, ...key },
    messageTimestamp: 1,
    message: { imageMessage: { mimetype: 'image/jpeg', caption: 'look', contextInfo } },
  });
  const hdCopy = (parentId = 'normal', key = {}, media: object = {}) => ({
    key: { ...chat, id: `${parentId}-hd`, ...key },
    messageTimestamp: 2,
    message: {
      messageContextInfo: { messageAssociation: { associationType: 10, parentMessageKey: { id: parentId } } },
      associatedChildMessage: {
        message: {
          imageMessage: { mimetype: 'image/jpeg', caption: 'look', contextInfo: { pairedMediaType: 4 }, ...media },
        },
      },
    },
  });
  type Photo = ReturnType<typeof normalCopy> | ReturnType<typeof hdCopy>;
  /** Asks a question in the chat that the caption /look answers. */
  const ask = (questionId: string) =>
    adapter.deliver('c@g.us', null, {
      kind: 'chat-sdk',
      content: {
        type: 'ask_question',
        questionId,
        title: 'Approve',
        question: 'Allow?',
        options: [{ label: 'Look', value: 'look', selectedLabel: 'Looked' }],
      },
    });

  const onInbound = vi.fn<ChannelSetup['onInbound']>();
  const onAction = vi.fn(async () => 'accepted');
  let adapter: ChannelAdapter;
  const receive = (...messages: Photo[]) => fixture.handlers.get('messages.upsert')!({ messages }) as Promise<void>;
  /** What the host got: the message id, the text, and which copy each file came from. */
  const received = () =>
    onInbound.mock.calls.map(([, , message]) => {
      const { text, attachments } = message.content as { text: string; attachments?: Array<{ data: string }> };
      return [message.id, text, ...(attachments ?? []).map(({ data }) => Buffer.from(data, 'base64').toString())];
    });

  beforeEach(async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('2.3000.123456')),
    );
    vi.spyOn(globalThis, 'setInterval').mockImplementation(() => 0 as never);
    onInbound.mockClear();
    onAction.mockClear();
    fixture.download.mockImplementation(async (msg?: unknown) => Buffer.from((msg as Photo).key.id));
    adapter = (await fixture.registrations.get('whatsapp')!.factory())!;
    const setup = adapter.setup({ onAction, onInbound, onMetadata: vi.fn() } as unknown as ChannelSetup);
    await vi.waitFor(() => expect(fixture.handlers.has('messages.upsert')).toBe(true));
    fixture.handlers.get('connection.update')!({ connection: 'open' });
    await setup;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(async () => {
    await adapter.teardown();
    fixture.download.mockImplementation(async () => Buffer.from('ogg'));
  });

  it('reaches the host once, with the HD copy', async () => {
    await receive(normalCopy());
    expect(received()).toEqual([]);
    await receive(hdCopy());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(received()).toEqual([['normal', 'look', 'normal-hd']]);
  });

  it('reaches the host once when both copies are in one batch', async () => {
    await receive(normalCopy('a'), normalCopy('b'), hdCopy('a'), hdCopy('b'));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(received()).toEqual([
      ['a', 'look', 'a-hd'],
      ['b', 'look', 'b-hd'],
    ]);
  });

  it('sends the normal copy when no HD copy comes, and skips a late one', async () => {
    await receive(normalCopy());
    await vi.advanceTimersByTimeAsync(5000);
    await receive(hdCopy());
    expect(received()).toEqual([['normal', 'look', 'normal']]);
  });

  it('skips the HD copy of a photo that did not announce one', async () => {
    await receive(normalCopy('normal', {}, {}), hdCopy());
    expect(received()).toEqual([['normal', 'look', 'normal']]);
  });

  // Baileys drops the link from the HD copy, so the wait would always run out.
  it('does not hold a photo sent from the account itself', async () => {
    await receive(normalCopy('normal', { remoteJid: 'bot@s.whatsapp.net', participant: undefined, fromMe: true }));
    expect(received()).toEqual([['normal', 'look', 'normal']]);
  });

  it('skips the normal copy when the HD copy came first', async () => {
    await receive(hdCopy(), normalCopy());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(received()).toEqual([['normal-hd', 'look', 'normal-hd']]);
  });

  it('falls back to the normal copy when the HD copy cannot be downloaded', async () => {
    await receive(normalCopy(), hdCopy('normal', {}, { fileLength: 21 * 1024 * 1024 }));
    expect(received()).toEqual([['normal', 'look', 'normal']]);
  });

  it('still sends the HD copy when the normal copy could not be downloaded', async () => {
    fixture.download.mockRejectedValueOnce(new Error('expired'));
    await receive(normalCopy('normal', {}, {}), hdCopy());
    expect(received()).toEqual([
      ['normal', 'look\n[image could not be downloaded]'],
      ['normal-hd', 'look', 'normal-hd'],
    ]);
  });

  it.each([
    ['skips the HD copy', 'works', [['normal', 'look', 'normal']]],
    [
      'sends the HD copy',
      'fails',
      [
        ['normal', 'look\n[image could not be downloaded]'],
        ['normal-hd', 'look', 'normal-hd'],
      ],
    ],
  ])('%s that came during a normal download that %s', async (_, outcome, expected) => {
    let finish = () => {};
    fixture.download.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = () => (outcome === 'works' ? resolve(Buffer.from('normal')) : reject(new Error('expired')));
        }),
    );
    await receive(normalCopy());
    await vi.advanceTimersByTimeAsync(5000);
    const hd = receive(hdCopy());
    await vi.advanceTimersByTimeAsync(0);
    expect(received()).toEqual([]);
    finish();
    await hd;
    await vi.advanceTimersByTimeAsync(0);
    expect(received()).toEqual(expected);
  });

  it('does not pair photos of another chat or sender, whatever id they name', async () => {
    await receive(
      normalCopy(),
      hdCopy('normal', { remoteJid: 'other@g.us' }),
      hdCopy('normal', { participant: 'someone@s.whatsapp.net' }),
    );
    await vi.advanceTimersByTimeAsync(5000);
    expect(received()).toEqual([
      ['normal-hd', 'look', 'normal-hd'],
      ['normal-hd', 'look', 'normal-hd'],
      ['normal', 'look', 'normal'],
    ]);
  });

  it('answers a pending question once, with nothing left for the agent', async () => {
    await ask('q');
    const [normal, hd] = [normalCopy(), hdCopy()];
    normal.message.imageMessage.caption = '/look';
    hd.message.associatedChildMessage.message.imageMessage.caption = '/look';
    await receive(normal, hd);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(received()).toEqual([]);
  });

  it('answers the question that was pending when the photo came, not a newer one', async () => {
    const normal = normalCopy();
    normal.message.imageMessage.caption = '/look';
    await ask('first');
    await receive(normal);
    await ask('second');
    await vi.advanceTimersByTimeAsync(5000);
    expect(onAction.mock.calls).toEqual([['first', 'look', chat.participant]]);

    // The newer question is still open.
    await receive({ ...normal, key: { ...chat, id: 'later' } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(onAction.mock.calls.slice(1)).toEqual([['second', 'look', chat.participant]]);
    expect(received()).toEqual([]);
  });

  it('does not answer a question that was asked after the photo came', async () => {
    const normal = normalCopy();
    normal.message.imageMessage.caption = '/look';
    await receive(normal);
    await ask('later');
    await vi.advanceTimersByTimeAsync(5000);
    expect(onAction).not.toHaveBeenCalled();
    expect(received()).toEqual([['normal', '/look', 'normal']]);
  });

  it('passes on photos that come, or are still downloading, while the adapter shuts down', async () => {
    let finish = () => {};
    fixture.download.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve(Buffer.from('downloading')))),
    );
    await receive(normalCopy('downloading'));
    await vi.advanceTimersByTimeAsync(5000);
    let stopped = false;
    const teardown = adapter.teardown().then(() => (stopped = true));
    await receive(normalCopy('new'));
    expect(received()).toEqual([['new', 'look', 'new']]);
    expect(stopped).toBe(false);
    finish();
    await teardown;
    expect(received().slice(1)).toEqual([['downloading', 'look', 'downloading']]);
  });

  it('shuts down after 5 seconds when a photo download is stuck', async () => {
    let finish = () => {};
    fixture.download.mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(Buffer.from('')))));
    await receive(normalCopy());
    let stopped = false;
    void adapter.teardown().then(() => (stopped = true));
    await vi.advanceTimersByTimeAsync(4999);
    expect(stopped).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(stopped).toBe(true);
    finish();
  });

  it('sends a photo that is still waiting when the adapter shuts down', async () => {
    await receive(normalCopy());
    await adapter.teardown();
    expect(received()).toEqual([['normal', 'look', 'normal']]);
  });
});
