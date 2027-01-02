import type { ChannelTasksResponse } from '@agent-delegate/contracts';

// Only unambiguous references bypass semantic selection. No history from another channel.
export function taskTarget(
  text: string,
  tasks: ChannelTasksResponse['tasks'],
): number | null | undefined {
  if (!tasks.length || /^(?:新任务|另一个需求|另外|new task)/i.test(text)) return null;
  const named = tasks.filter((t) => t.title.length >= 2 && text.includes(t.title));
  if (named.length === 1) return named[0]!.taskId;
  const follow =
    /^(?:按|照|继续|接着|就用|用第|改成|再|上面|刚才|这个|那就|补上|please continue|go ahead|use the)|(?:第.+个方案|补.{0,6}测试|前面|上一步|刚才|上面|上述|接着|刚刚|刚才那个|之前的)/i.test(
      text,
    );
  const keywords = (s: string) =>
    s
      .toLowerCase()
      .replace(
        /(?:测试|修复|修改|实现|验证|帮我|继续|请给|补个|功能|需求|方案|设计|添加|一下|问题|代码)/g,
        ' ',
      )
      .match(/[a-z0-9_-]{3,}|[\u3400-\u9fff]{2,}/g) ?? [];
  const tokens = keywords(text).flatMap((s) =>
    /^[a-z0-9]/.test(s) ? [s] : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2)),
  );
  const related = tasks.filter((t) =>
    tokens.some((token) => t.title.toLowerCase().includes(token)),
  );
  if (related.length === 1 && (follow || /给|为|针对|关于/.test(text))) return related[0]!.taskId;
  if (
    !related.length &&
    /^(?:请|帮我|请帮我)?(?:修复|实现|新增|开发|创建|构建|fix |implement |create )/i.test(text)
  )
    return null;
  if (!follow && !related.length) return null;
  if (follow && tasks.length === 1) return tasks[0]!.taskId;
  return undefined;
}
