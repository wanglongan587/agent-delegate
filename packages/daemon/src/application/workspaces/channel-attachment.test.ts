import { nodeLocalFs } from '../../adapters/local-fs/node-local-fs.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { IMAGE_ONLY_FALLBACK_CONTENT } from '@agent-delegate/contracts';
import { EventBus } from '../../adapters/bus/index.js';
import { ensureStateDirectories, resolveStatePaths } from '../../config/index.js';
import { SqliteStore } from '../../adapters/sqlite/sqlite-store.js';
import { buildClaudeUserMessageLine } from '../../adapters/drivers/claude-code/claude-config-injector.js';
import { CodexDriver } from '../../adapters/drivers/codex/codex-driver.js';
import { PermissionBroker } from '../../adapters/drivers/core/permission-broker.js';
import { OpenCodeDriver } from '../../adapters/drivers/opencode/opencode-driver.js';
import { buildPiTurnPlan } from '../../adapters/drivers/pi/pi-config-injector.js';
import { GroupService } from '../rooms/group-service.js';
import { ProcessSupervisor } from '../../adapters/supervisor/process-supervisor.js';
import { ChannelAttachmentService } from './channel-attachment-service.js';

// Minimal valid 1x1 PNG (67 bytes)
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('ChannelAttachmentService, unique channel titles & multimodal drivers', () => {
  it('saves, validates, reads, scopes, and cleans up image attachments', () => {
    const tmp = makeTmpDir('ad-att-svc-');
    const paths = ensureStateDirectories(resolveStatePaths(path.join(tmp, 'state')));
    const store = new SqliteStore({ dbPath: ':memory:' });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_img', name: 'img-ws' });
      const ch1 = store.repos.channels.create({
        id: 'ch_img_1',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话',
      });
      const ch2 = store.repos.channels.create({
        id: 'ch_img_2',
        workspaceId: ws.id,
        type: 'planner',
        title: '新对话 2',
      });
      const svc = new ChannelAttachmentService({
        localFs: nodeLocalFs,
        statePaths: paths,
        channelsRepo: store.repos.channels,
      });

      const saved = svc.saveAttachment(ch1.id, {
        name: 'error-dialog.png',
        mimeType: 'image/png',
        dataBase64: TINY_PNG_BYTES.toString('base64'),
      });
      assert.equal(saved.mimeType, 'image/png');
      assert.equal(saved.sizeBytes, TINY_PNG_BYTES.length);
      assert.equal(fs.existsSync(saved.filePath), true);

      const loaded = svc.readAttachmentBinary(ch1.id, saved.id);
      assert.equal(Buffer.compare(loaded.buffer, TINY_PNG_BYTES), 0);
      assert.equal(loaded.attachment.name, 'error-dialog.png');

      // Cross-channel access must be rejected with 404.
      assert.throws(() => svc.resolveAttachments(ch2.id, [saved.id]), /not found/i);

      // Corrupt / non-image bytes must be rejected with 400.
      assert.throws(
        () =>
          svc.saveAttachment(ch1.id, {
            name: 'fake.png',
            mimeType: 'image/png',
            dataBase64: Buffer.from('not a real png file').toString('base64'),
          }),
        /valid PNG, JPEG, WebP, or GIF/i,
      );

      // Deleting channel attachments removes files from disk.
      svc.deleteChannelAttachments(ch1.id);
      assert.equal(fs.existsSync(saved.filePath), false);
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('disambiguates repeated new channels and auto-titles image-only messages immediately in GroupService', async () => {
    const tmp = makeTmpDir('ad-att-group-');
    const paths = ensureStateDirectories(resolveStatePaths(path.join(tmp, 'state')));
    const store = new SqliteStore({ dbPath: ':memory:' });
    const eventBus = new EventBus({ eventsLog: store.repos.eventsLog });
    try {
      const ws = store.repos.workspaces.create({ id: 'ws_circus', name: 'circus' });
      const attachments = new ChannelAttachmentService({
        localFs: nodeLocalFs,
        statePaths: paths,
        channelsRepo: store.repos.channels,
      });
      const groupService = new GroupService({
        withTransaction: store.withTransaction.bind(store),
        workspacesRepo: store.repos.workspaces,
        channelsRepo: store.repos.channels,
        channelMembersRepo: store.repos.channelMembers,
        messagesRepo: store.repos.messages,
        roomAgentSessionsRepo: store.repos.roomAgentSessions,
        rosterAgentsRepo: store.repos.rosterAgents,
        skillsIndexRepo: store.repos.skillsIndex,
        eventBus,
        driverRunService: {} as never,
        envelopeRunner: {} as never,
        router: {} as never,
        channelAttachments: attachments,
      });

      const c1 = groupService.createChannel(ws.id, { type: 'planner', title: '新对话' });
      const c2 = groupService.createChannel(ws.id, { type: 'planner', title: '新对话' });
      const c3 = groupService.createChannel(ws.id, { type: 'planner', title: '新对话' });
      assert.deepEqual([c1.title, c2.title, c3.title], ['新对话', '新对话 2', '新对话 3']);

      const saved = attachments.saveAttachment(c2.id, {
        name: '登录页报错.png',
        mimeType: 'image/png',
        dataBase64: TINY_PNG_BYTES.toString('base64'),
      });
      const posted = await groupService.postMessage(c2.id, {
        content: '',
        attachmentIds: [saved.id],
        triggerTurnLoop: false,
      });

      assert.equal(posted.message.content, IMAGE_ONLY_FALLBACK_CONTENT);
      assert.equal(posted.message.metadata.attachments?.length, 1);
      assert.equal(posted.message.metadata.attachments?.[0]?.id, saved.id);

      // Content-only cursor query must also preserve metadata.attachments for turn delivery!
      const contentOnly = store.repos.messages.listAfterId(c2.id, 0, 50, {
        fields: 'content_only',
      });
      assert.equal(contentOnly[0]?.metadata.attachments?.length, 1);
      assert.equal(contentOnly[0]?.metadata.attachments?.[0]?.id, saved.id);

      // Immediate auto-title updates the numbered placeholder channel right away.
      assert.equal(store.repos.channels.findById(c2.id)?.title, '登录页报错');
    } finally {
      store.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('formats image attachments natively for Claude Code, Codex, OpenCode, and Pi drivers', () => {
    const tmp = makeTmpDir('ad-att-drivers-');
    const imgPath = path.join(tmp, 'sample.png');
    fs.writeFileSync(imgPath, TINY_PNG_BYTES);
    const images = [
      {
        id: 'att_drv_1',
        name: 'sample.png',
        mimeType: 'image/png' as const,
        filePath: imgPath,
        sizeBytes: TINY_PNG_BYTES.length,
      },
    ];

    try {
      // 1. Claude Code stream-json multimodal blocks
      const claudeLine = buildClaudeUserMessageLine('Describe this image', images);
      const claudeParsed = JSON.parse(claudeLine) as {
        message: {
          content: Array<{
            type: string;
            source?: { media_type: string; data: string };
            text?: string;
          }>;
        };
      };
      assert.equal(claudeParsed.message.content.length, 2);
      assert.equal(claudeParsed.message.content[0]?.type, 'image');
      assert.equal(claudeParsed.message.content[0]?.source?.media_type, 'image/png');
      assert.equal(
        claudeParsed.message.content[0]?.source?.data,
        TINY_PNG_BYTES.toString('base64'),
      );
      assert.equal(claudeParsed.message.content[1]?.text, 'Describe this image');

      // 2. Codex exec fallback `-i <path>`
      const supervisor = new ProcessSupervisor({
        statePaths: resolveStatePaths(path.join(tmp, 'state')),
        processRunsRepo: {} as never,
      });
      const broker = {} as unknown as PermissionBroker;
      const codexDriver = new CodexDriver({ supervisor, broker, mounter: {} as never });
      const codexArgs = codexDriver.buildExecArgs(undefined, 'gpt-5', tmp, undefined, {
        imagePaths: [imgPath],
      });
      assert.ok(codexArgs.includes('-i'));
      assert.ok(codexArgs.includes(imgPath));

      // 3. OpenCode run fallback `-f <path>`
      const opencodeDriver = new OpenCodeDriver({ supervisor, broker, mounter: {} as never });
      const opencodeArgs = opencodeDriver.buildRunArgs(
        undefined,
        'openai/gpt-5',
        undefined,
        false,
        [imgPath],
      );
      assert.ok(opencodeArgs.includes('-f'));
      assert.ok(opencodeArgs.includes(imgPath));

      // 4. Pi CLI `-- @<path>`
      const piPlan = buildPiTurnPlan(
        {
          runId: 'run_pi_img',
          sessionId: 'sess_pi_img',
          prompt: 'Explain the screenshot',
          sandboxDir: path.join(tmp, 'sandbox'),
          cwd: tmp,
          images,
        },
        { env: process.env },
      );
      const sepIdx = piPlan.args.indexOf('--');
      assert.ok(sepIdx >= 0);
      assert.equal(piPlan.args[sepIdx + 1], `@${imgPath}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
