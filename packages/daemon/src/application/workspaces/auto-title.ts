import {
  IMAGE_ONLY_FALLBACK_CONTENT,
  type Channel,
  type MessageAttachment,
} from '@agent-delegate/contracts';
import type { ChannelsRepositoryPort as ChannelsRepository } from '../../ports/repositories.js';
import type { MessagesRepositoryPort as MessagesRepository } from '../../ports/repositories.js';

/**
 * Default placeholder titles created by the UI before a conversation has any content.
 * Auto-title only ever replaces one of these; user-chosen titles are never overwritten.
 */
const AUTO_TITLE_BASE_PLACEHOLDERS = [
  '新对话',
  '新任务',
  '新问题',
  '新圆桌',
  '工作树对话',
  '群聊',
  'New chat',
  'Untitled',
] as const;

const AUTO_TITLE_PLACEHOLDERS = new Set<string>(AUTO_TITLE_BASE_PLACEHOLDERS);

const NUMBERED_PLACEHOLDER_RE = new RegExp(
  `^(?:${AUTO_TITLE_BASE_PLACEHOLDERS.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?:\\s+#?\\d+)$`,
);

const GENERIC_IMAGE_STEM_RE =
  /^(?:image|img|screenshot|screen\s*shot|paste|pasted|clipboard|photo|picture|pic|capture|untitled|media|attachment|file|微信图片|截屏|截图|图片|照片|屏幕截图)[\s._-]*[\d_-]*$/i;

const MAX_TITLE_CHARS = 8;
const MIN_TITLE_CHARS = 3;

// Common Chinese prompt starters / particles used to locate the end of an adjacent CJK display name.
const CJK_PROMPT_BOUNDARIES = [
  '请',
  '帮',
  '麻烦',
  '修复',
  '评审',
  '检查',
  '修改',
  '实现',
  '分析',
  '优化',
  '创建',
  '更新',
  '删除',
  '解释',
  '总结',
  '设计',
  '写',
  '做',
  '改',
  '加',
  '看',
  '查',
  '测试',
  '重构',
  '排查',
  '整理',
  '生成',
  '回答',
  '说明',
  '部署',
  '发布',
  '上线',
  '运营',
  '搭建',
  '配置',
  '迁移',
  '升级',
  '回滚',
  '调试',
  '定位',
  '梳理',
  '规划',
  '编写',
  '补充',
  '完善',
  '清理',
  '拆分',
  '合并',
  '审查',
  '确认',
  '核对',
  '评估',
  '对比',
  '选择',
  '给出',
  '提供',
  '处理',
  '解决',
  '完成',
  '支持',
  '增加',
  '移除',
  '替换',
  '重写',
  '翻译',
  '润色',
  '校对',
  '的',
  '了',
  '一下',
  '这个',
  '那个',
  '以及',
  '并',
  '和',
  '与',
];
const COMMON_CJK_SURNAMES =
  '赵钱孙李周吴郑王冯陈褚卫蒋沈韩杨朱秦尤许何吕施张孔曹严华金魏陶姜戚谢邹喻柏水窦章云苏潘葛奚范彭郎鲁韦昌马苗凤花方俞任袁柳鲍史唐费廉岑薛雷贺倪汤滕殷罗毕郝邬安常乐于时傅皮卞齐康伍余元卜顾孟平黄和穆萧尹姚邵汪祁毛禹狄米贝明臧计伏成戴谈宋茅庞熊纪舒屈项祝董梁杜阮蓝闵席季麻强贾路娄危江童颜郭梅盛林刁钟徐邱骆高夏蔡田樊胡凌霍虞万支柯昝管卢莫经房裘缪干解应宗丁宣邓郁单杭洪包诸左石崔吉钮龚程邢滑裴陆荣翁荀羊惠甄曲家封芮羿储靳汲邴糜松井段富巫乌焦巴弓牧隗山谷车侯宓蓬全郗班仰秋仲伊宫宁仇栾暴甘厉戎祖武符刘景詹束龙叶幸司韶郜黎蓟薄印宿白怀蒲邰从鄂索咸籍赖卓蔺屠蒙池乔阴胥能苍双闻莘党翟谭贡劳逄姬申扶堵冉宰郦雍却璩桑桂濮牛寿通边扈燕冀郏浦尚农温别庄晏柴瞿阎充慕连茹习宦艾鱼容向古易慎戈廖庾终暨居衡步都耿满弘匡国文寇广禄阙东欧殳沃利蔚越夔隆师巩厍聂晁勾敖融冷訾辛阚那简饶空曾毋沙乜养鞠须丰巢关蒯相查后荆红游竺权逯盖益桓公';

function cjkMentionLength(rest: string): number {
  for (let len = 1; len <= 4 && len <= rest.length; len += 1) {
    const after = rest.slice(len);
    if (after.length === 0 || /^[\s,，。.!！?？:：;；]/.test(after)) {
      return len;
    }
    if (CJK_PROMPT_BOUNDARIES.some((word) => after.startsWith(word))) {
      return len;
    }
  }
  if (rest.length === 0) {
    return 0;
  }
  if (COMMON_CJK_SURNAMES.includes(rest[0]!)) {
    return Math.min(2, rest.length);
  }
  return Math.min(3, rest.length);
}

function stripMentionsAndSkills(input: string): string {
  let out = input.replace(/(?<![A-Za-z0-9._-])@"[^"]*"/g, ' ');
  out = out.replace(/(?<![A-Za-z0-9._-])[＠@][A-Za-z0-9_.-]+/g, ' ');
  let scanned = '';
  let i = 0;
  while (i < out.length) {
    const ch = out[i]!;
    if (
      (ch === '@' || ch === '＠') &&
      !/[A-Za-z0-9._-]/.test(out[i - 1] ?? '') &&
      /^[\u3400-\u9fff]/.test(out.slice(i + 1))
    ) {
      const length = cjkMentionLength(out.slice(i + 1));
      scanned += ' ';
      i += 1 + Math.max(1, length);
      continue;
    }
    scanned += ch;
    i += 1;
  }
  out = scanned;
  out = out.replace(/(?<![A-Za-z0-9._-])\/[A-Za-z0-9_.-]+/g, ' ');
  return out;
}

export function isAutoTitlePlaceholder(title: string, workspaceName?: string | null): boolean {
  const trimmed = title.trim();
  if (AUTO_TITLE_PLACEHOLDERS.has(trimmed) || NUMBERED_PLACEHOLDER_RE.test(trimmed)) {
    return true;
  }
  const ws = workspaceName?.trim() ?? '';
  if (ws.length > 0) {
    for (const base of AUTO_TITLE_BASE_PLACEHOLDERS) {
      if (trimmed === `${base} · ${ws}`) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Ensures newly created placeholder channels in a workspace never display identical titles
 * (e.g. `新对话`, `新对话 2`, `新对话 3`). Custom user titles are returned untouched.
 */
export function resolveUniquePlaceholderTitle(
  requestedTitle: string,
  existingTitles: Iterable<string>,
  workspaceName?: string | null,
): string {
  const trimmed = requestedTitle.trim();
  if (!isAutoTitlePlaceholder(trimmed, workspaceName)) {
    return requestedTitle;
  }
  const taken = new Set<string>();
  for (const title of existingTitles) {
    taken.add(title.trim());
  }
  if (!taken.has(trimmed)) {
    return trimmed;
  }
  const base = trimmed.replace(/\s+#?\d+$/, '');
  for (let index = 2; index < 10_000; index += 1) {
    const candidate = `${base} ${index}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
  return `${base} ${Date.now()}`;
}

function deriveTitleFromAttachments(attachments?: readonly MessageAttachment[]): string | null {
  if (!attachments || attachments.length === 0) {
    return null;
  }
  for (const att of attachments) {
    const stem = att.name.replace(/\.[^.]+$/, '').trim();
    if (stem.length === 0 || GENERIC_IMAGE_STEM_RE.test(stem)) {
      continue;
    }
    const derived = deriveChannelTitle(stem);
    if (derived !== null) {
      return derived;
    }
  }
  return attachments.length > 1 ? `图片对话(${attachments.length})` : '图片对话';
}

/**
 * Deterministically derives a compact 3-8 character title from the user prompt (and optional image
 * attachments when text is absent or generic).
 * No model call / network cost; strips mentions, skill commands, URLs, Markdown fences and
 * polite filler before selecting the leading phrase.
 */
export function deriveChannelTitle(
  raw: string,
  attachments?: readonly MessageAttachment[],
): string | null {
  const trimmedRaw = raw.trim();
  if (
    attachments !== undefined &&
    attachments.length > 0 &&
    (trimmedRaw.length === 0 || trimmedRaw === IMAGE_ONLY_FALLBACK_CONTENT)
  ) {
    return deriveTitleFromAttachments(attachments);
  }
  let text = raw;
  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/`[^`]*`/g, ' ');
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  text = text.replace(/(?:https?:\/\/|www\.)\S+/gi, ' ');
  text = stripMentionsAndSkills(text);
  text = text.replace(/^[\s>#*+\-]+/gm, ' ');
  text = text.replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length === 0) {
    return deriveTitleFromAttachments(attachments);
  }
  for (let pass = 0; pass < 4; pass += 1) {
    const next = text
      .replace(
        /^(?:请帮我|请帮忙|帮我|帮忙|麻烦你|麻烦|请你|请(?![教求问假示客])|我想|我需要|能不能|能否|可以|你可以)+[\s,，:：]*/u,
        '',
      )
      .replace(/^的(?=\S)/u, '')
      .trim();
    if (next === text) {
      break;
    }
    text = next;
  }
  for (let pass = 0; pass < 3; pass += 1) {
    const next = text
      .replace(
        /^(?:(?:please|pls)\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:help\s+me\s+)?(?:i\s+(?:need|want)\s+to\s+)?/i,
        '',
      )
      .trim();
    if (next === text) {
      break;
    }
    text = next;
  }
  if (text.length === 0) {
    return deriveTitleFromAttachments(attachments);
  }

  const hasCjk = /[\u3400-\u9fff]/.test(text);
  let title: string;
  if (hasCjk) {
    title = Array.from(text.replace(/\s+/g, '')).slice(0, MAX_TITLE_CHARS).join('');
  } else {
    title = Array.from(text).slice(0, MAX_TITLE_CHARS).join('').trim();
  }

  let chars = Array.from(title);
  if (chars.length > MAX_TITLE_CHARS) {
    chars = chars.slice(0, MAX_TITLE_CHARS);
  }
  if (chars.length === 0) {
    return deriveTitleFromAttachments(attachments);
  }
  if (chars.length < MIN_TITLE_CHARS) {
    return deriveTitleFromAttachments(attachments);
  }
  return chars.join('');
}

export interface AutoTitleChannelDeps {
  readonly channelsRepo: Pick<ChannelsRepository, 'findById' | 'update'>;
  readonly messagesRepo: Pick<MessagesRepository, 'listByChannel' | 'listRecent'>;
  readonly channelId: string;
  readonly now: () => string;
  readonly publish: (channel: Channel) => void;
  /** When true (default), waits until at least one agent reply is persisted before retitling. */
  readonly requireAgentReply?: boolean;
  /** Optional workspace name so legacy `新对话 · <workspaceName>` placeholders can also be retitled. */
  readonly workspaceName?: string | null;
}

/**
 * Derives a 3-8 char title from the earliest title-worthy user message on a placeholder-titled
 * channel and publishes `channel.updated`.
 * Idempotent: once renamed, the title is no longer a placeholder so later calls no-op.
 */
export function maybeAutoGenerateChannelTitle(deps: AutoTitleChannelDeps): Channel | null {
  const channel = deps.channelsRepo.findById(deps.channelId);
  if (channel === null || !isAutoTitlePlaceholder(channel.title, deps.workspaceName)) {
    return null;
  }
  const requireAgentReply = deps.requireAgentReply ?? true;
  if (
    requireAgentReply &&
    !deps.messagesRepo.listRecent(channel.id, 5).some((message) => message.senderType === 'agent')
  ) {
    return null;
  }
  const openingMessages = deps.messagesRepo.listByChannel(channel.id, { limit: 50 });
  let title: string | null = null;
  for (const message of openingMessages) {
    if (message.senderType !== 'user' || message.metadata.offstage === true) {
      continue;
    }
    const candidate = deriveChannelTitle(message.content, message.metadata.attachments);
    if (candidate !== null) {
      title = candidate;
      break;
    }
  }
  if (title === null || title === channel.title) {
    return null;
  }
  const updated = deps.channelsRepo.update(channel.id, {
    title,
    updatedAt: deps.now(),
  });
  if (updated === null) {
    return null;
  }
  deps.publish(updated);
  return updated;
}

export interface ReconcileWorkspacePlaceholderTitlesDeps {
  readonly channels: readonly Channel[];
  readonly workspaceName: string;
  readonly channelsRepo: Pick<ChannelsRepository, 'findById' | 'update'>;
  readonly messagesRepo: Pick<MessagesRepository, 'listByChannel' | 'listRecent'>;
  readonly now: () => string;
  readonly publish: (channel: Channel) => void;
}

/**
 * Reconciles legacy/duplicate placeholder titles within a workspace:
 * 1. Any placeholder channel (including legacy `新对话 · <workspaceName>`) that already has user
 *    messages is immediately auto-titled from its prompt.
 * 2. Any remaining channels that share an identical placeholder title (e.g. multiple empty `新对话`)
 *    are disambiguated sequentially (`新对话`, `新对话 2`, `新对话 3`) so no two rows look identical.
 */
export function reconcileWorkspacePlaceholderTitles(
  deps: ReconcileWorkspacePlaceholderTitlesDeps,
): Channel[] {
  const result = deps.channels.map((ch) => {
    if (!isAutoTitlePlaceholder(ch.title, deps.workspaceName)) {
      return ch;
    }
    const retitled = maybeAutoGenerateChannelTitle({
      channelsRepo: deps.channelsRepo,
      messagesRepo: deps.messagesRepo,
      channelId: ch.id,
      now: deps.now,
      publish: deps.publish,
      requireAgentReply: false,
      workspaceName: deps.workspaceName,
    });
    return retitled ?? ch;
  });

  // Disambiguate remaining duplicate placeholder titles in chronological order (oldest keeps base title).
  const byAge = result
    .map((ch, idx) => ({ ch, idx }))
    .sort((a, b) => a.ch.createdAt.localeCompare(b.ch.createdAt));

  const seenTitles = new Set<string>();
  for (const ch of result) {
    if (!isAutoTitlePlaceholder(ch.title, deps.workspaceName)) {
      seenTitles.add(ch.title.trim());
    }
  }

  for (const entry of byAge) {
    const current = result[entry.idx]!;
    if (!isAutoTitlePlaceholder(current.title, deps.workspaceName)) {
      continue;
    }
    const trimmed = current.title.trim();
    if (!seenTitles.has(trimmed)) {
      seenTitles.add(trimmed);
      continue;
    }
    const uniqueTitle = resolveUniquePlaceholderTitle(trimmed, seenTitles, deps.workspaceName);
    seenTitles.add(uniqueTitle);
    if (uniqueTitle !== current.title) {
      const updated = deps.channelsRepo.update(current.id, {
        title: uniqueTitle,
        updatedAt: deps.now(),
      });
      if (updated !== null) {
        result[entry.idx] = updated;
        deps.publish(updated);
      }
    }
  }

  return result;
}
