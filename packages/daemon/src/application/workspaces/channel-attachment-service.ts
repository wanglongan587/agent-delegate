import { randomUUID } from 'node:crypto';
import path from 'node:path';
import {
  type AllowedImageMimeType,
  EntityIdSchema,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  MessageAttachmentSchema,
  UploadChannelAttachmentRequestSchema,
} from '@agent-delegate/contracts';
import {
  assertPathContained,
  ensurePrivateDirectory,
  getErrnoCode,
  resolveAttachmentsRootDir,
  resolveChannelAttachmentsDir,
  type StatePaths,
  writePrivateFileAtomic,
} from '../../config/index.js';
import { type LocalFsPort, requireLocalFs } from '../../ports/local-fs.js';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import { DaemonServiceError } from '../../ports/service-errors.js';

export interface ResolvedChannelAttachment extends MessageAttachment {
  readonly filePath: string;
}

export interface ChannelAttachmentBinary {
  readonly attachment: MessageAttachment;
  readonly buffer: Buffer;
}

export interface ChannelAttachmentServiceOptions {
  readonly statePaths: StatePaths;
  readonly localFs?: LocalFsPort;
  readonly channelsRepo?: Pick<ChannelsRepository, 'findById'>;
  readonly idGenerator?: () => string;
}

const MIME_TO_EXT: Readonly<Record<AllowedImageMimeType, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

const SAFE_NAME_CONTROL_RE = /[\x00-\x1f\x7f]/g;

function sanitizeAttachmentName(rawName: string, mimeType: AllowedImageMimeType): string {
  const ext = MIME_TO_EXT[mimeType];
  const base = path.basename(rawName.replace(/\\/g, '/')).replace(SAFE_NAME_CONTROL_RE, '').trim();
  if (base.length === 0 || base === '.' || base === '..') {
    return `image.${ext}`;
  }
  return base.slice(0, 120);
}

function detectImageMagicMime(buf: Buffer): AllowedImageMimeType | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function decodeBase64Image(raw: string): Buffer {
  const trimmed = raw.trim();
  const dataUrlPrefixMatch = /^data:image\/[a-z0-9.+-]+;base64,/i.exec(trimmed);
  const payload =
    dataUrlPrefixMatch !== null ? trimmed.slice(dataUrlPrefixMatch[0].length) : trimmed;
  const cleaned = payload.replace(/\s+/g, '');
  if (cleaned.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new DaemonServiceError(400, 'INVALID_IMAGE_DATA', 'Image payload must be valid base64.');
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_IMAGE_ATTACHMENT_BYTES + 4) {
    throw new DaemonServiceError(
      413,
      'ATTACHMENT_TOO_LARGE',
      `Image exceeds maximum size of ${Math.round(MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024))} MiB.`,
    );
  }
  return Buffer.from(cleaned, 'base64');
}

export class ChannelAttachmentService {
  private readonly statePaths: StatePaths;
  private readonly localFs: LocalFsPort;
  private readonly channelsRepo: Pick<ChannelsRepository, 'findById'> | undefined;
  private readonly idGenerator: () => string;

  constructor(options: ChannelAttachmentServiceOptions) {
    this.statePaths = options.statePaths;
    this.localFs = requireLocalFs(options.localFs, 'ChannelAttachmentService');
    this.channelsRepo = options.channelsRepo;
    this.idGenerator = options.idGenerator ?? (() => `att_${randomUUID().replace(/-/g, '')}`);
  }

  private assertChannelExists(rawChannelId: string): string {
    const parsedId = EntityIdSchema.safeParse(rawChannelId);
    if (!parsedId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', 'Invalid channel id.');
    }
    if (this.channelsRepo !== undefined && this.channelsRepo.findById(parsedId.data) === null) {
      throw new DaemonServiceError(
        404,
        'CHANNEL_NOT_FOUND',
        `Channel "${parsedId.data}" not found.`,
      );
    }
    return parsedId.data;
  }

  private resolvePathsFor(
    channelId: string,
    attachmentId: string,
    mimeType: AllowedImageMimeType,
  ): { readonly metaPath: string; readonly binPath: string; readonly channelDir: string } {
    const validAttId = EntityIdSchema.parse(attachmentId);
    const channelDir = resolveChannelAttachmentsDir(this.statePaths, channelId);
    const ext = MIME_TO_EXT[mimeType];
    const metaPath = path.join(channelDir, `${validAttId}.json`);
    const binPath = path.join(channelDir, `${validAttId}.${ext}`);
    assertPathContained(channelDir, metaPath);
    assertPathContained(channelDir, binPath);
    return { metaPath, binPath, channelDir };
  }

  saveAttachment(channelId: string, rawInput: unknown): ResolvedChannelAttachment {
    const validChannelId = this.assertChannelExists(channelId);
    const parsed = UploadChannelAttachmentRequestSchema.safeParse(rawInput);
    if (!parsed.success) {
      throw new DaemonServiceError(400, 'INVALID_BODY', 'Invalid image attachment payload.', {
        details: parsed.error.issues,
      });
    }

    const input = parsed.data;
    const bytes = decodeBase64Image(input.dataBase64);
    if (bytes.length === 0) {
      throw new DaemonServiceError(400, 'INVALID_IMAGE_DATA', 'Image file must not be empty.');
    }
    if (bytes.length > MAX_IMAGE_ATTACHMENT_BYTES) {
      throw new DaemonServiceError(
        413,
        'ATTACHMENT_TOO_LARGE',
        `Image exceeds maximum size of ${Math.round(MAX_IMAGE_ATTACHMENT_BYTES / (1024 * 1024))} MiB.`,
      );
    }

    const detectedMime = detectImageMagicMime(bytes);
    if (detectedMime === null) {
      throw new DaemonServiceError(
        400,
        'UNSUPPORTED_IMAGE_FORMAT',
        'Uploaded file is not a valid PNG, JPEG, WebP, or GIF image.',
      );
    }

    const id = EntityIdSchema.parse(this.idGenerator());
    const name = sanitizeAttachmentName(input.name, detectedMime);
    const attachment: MessageAttachment = MessageAttachmentSchema.parse({
      id,
      kind: 'image',
      name,
      mimeType: detectedMime,
      sizeBytes: bytes.length,
      ...(input.width !== undefined ? { width: input.width } : {}),
      ...(input.height !== undefined ? { height: input.height } : {}),
    });

    const rootDir = resolveAttachmentsRootDir(this.statePaths);
    ensurePrivateDirectory(this.statePaths.stateDir);
    ensurePrivateDirectory(rootDir);
    const { metaPath, binPath, channelDir } = this.resolvePathsFor(
      validChannelId,
      attachment.id,
      attachment.mimeType,
    );
    ensurePrivateDirectory(channelDir);

    writePrivateFileAtomic(binPath, bytes);
    writePrivateFileAtomic(metaPath, JSON.stringify(attachment));

    return {
      ...attachment,
      filePath: binPath,
    };
  }

  getAttachment(channelId: string, attachmentId: string): ResolvedChannelAttachment | null {
    const validChannelId = EntityIdSchema.safeParse(channelId);
    const validAttId = EntityIdSchema.safeParse(attachmentId);
    if (!validChannelId.success || !validAttId.success) {
      return null;
    }
    const channelDir = resolveChannelAttachmentsDir(this.statePaths, validChannelId.data);
    const metaPath = path.join(channelDir, `${validAttId.data}.json`);
    assertPathContained(channelDir, metaPath);

    let rawMeta: string;
    try {
      rawMeta = this.localFs.readFileUtf8(metaPath);
    } catch (err) {
      if (getErrnoCode(err) === 'ENOENT') {
        return null;
      }
      throw err;
    }

    const parsedMeta = MessageAttachmentSchema.safeParse(JSON.parse(rawMeta) as unknown);
    if (!parsedMeta.success) {
      return null;
    }
    const attachment = parsedMeta.data;
    const { binPath } = this.resolvePathsFor(
      validChannelId.data,
      attachment.id,
      attachment.mimeType,
    );
    if (!this.localFs.exists(binPath)) {
      return null;
    }
    return {
      ...attachment,
      filePath: binPath,
    };
  }

  resolveAttachments(
    channelId: string,
    attachmentIds: readonly string[] | undefined,
  ): ResolvedChannelAttachment[] {
    if (attachmentIds === undefined || attachmentIds.length === 0) {
      return [];
    }
    if (attachmentIds.length > MAX_MESSAGE_ATTACHMENTS) {
      throw new DaemonServiceError(
        400,
        'TOO_MANY_ATTACHMENTS',
        `At most ${MAX_MESSAGE_ATTACHMENTS} image attachments are allowed per message.`,
      );
    }
    const validChannelId = this.assertChannelExists(channelId);
    const seen = new Set<string>();
    const resolved: ResolvedChannelAttachment[] = [];
    for (const rawId of attachmentIds) {
      const parsedId = EntityIdSchema.safeParse(rawId);
      if (!parsedId.success) {
        throw new DaemonServiceError(
          400,
          'INVALID_ID',
          `Invalid attachment id "${String(rawId)}".`,
        );
      }
      if (seen.has(parsedId.data)) {
        continue;
      }
      seen.add(parsedId.data);
      const item = this.getAttachment(validChannelId, parsedId.data);
      if (item === null) {
        throw new DaemonServiceError(
          404,
          'ATTACHMENT_NOT_FOUND',
          `Attachment "${parsedId.data}" not found in channel "${validChannelId}".`,
        );
      }
      resolved.push(item);
    }
    return resolved;
  }

  readAttachmentBinary(channelId: string, attachmentId: string): ChannelAttachmentBinary {
    const validChannelId = this.assertChannelExists(channelId);
    const parsedAttId = EntityIdSchema.safeParse(attachmentId);
    if (!parsedAttId.success) {
      throw new DaemonServiceError(400, 'INVALID_ID', 'Invalid attachment id.');
    }
    const resolved = this.getAttachment(validChannelId, parsedAttId.data);
    if (resolved === null) {
      throw new DaemonServiceError(
        404,
        'ATTACHMENT_NOT_FOUND',
        `Attachment "${parsedAttId.data}" not found.`,
      );
    }
    const buffer = this.localFs.readFileBuffer(resolved.filePath);
    return {
      attachment: {
        id: resolved.id,
        kind: resolved.kind,
        name: resolved.name,
        mimeType: resolved.mimeType,
        sizeBytes: resolved.sizeBytes,
        ...(resolved.width !== undefined ? { width: resolved.width } : {}),
        ...(resolved.height !== undefined ? { height: resolved.height } : {}),
      },
      buffer,
    };
  }

  deleteChannelAttachments(channelId: string): void {
    const parsedId = EntityIdSchema.safeParse(channelId);
    if (!parsedId.success) {
      return;
    }
    try {
      const channelDir = resolveChannelAttachmentsDir(this.statePaths, parsedId.data);
      this.localFs.rmRecursiveForce(channelDir);
    } catch {
      // Best-effort cleanup on channel deletion.
    }
  }
}
