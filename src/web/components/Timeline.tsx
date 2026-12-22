import { memo, useMemo } from 'react';
import { buildTimeline, parseTimeString, type ScheduleRuleLike } from '../../shared/schedule';
import { formatTime } from '../format';

export interface TimelineRuleInput {
  value: string;
  label: string;
  start: string;
  end: string;
  weekdays: number[];
  enabled: boolean;
}

const RULE_COLORS = ['#5eead4', '#a78bfa', '#60a5fa', '#f472b6', '#34d399', '#fb7185', '#c4b5fd'];

export function colorsFor(defaultValue: string, rules: TimelineRuleInput[]): Map<string, string> {
  const colors = new Map<string, string>();
  colors.set(defaultValue, '#fbbf24');
  let index = 0;
  for (const rule of rules) {
    if (!colors.has(rule.value)) {
      colors.set(rule.value, RULE_COLORS[index % RULE_COLORS.length]);
      index += 1;
    }
  }
  return colors;
}

export const Timeline = memo(function Timeline({
  defaultValue,
  rules,
  timezone,
  compact = false,
  now = Date.now(),
}: {
  defaultValue: string;
  rules: TimelineRuleInput[];
  timezone: string;
  compact?: boolean;
  now?: number;
}) {
  const model = useMemo(() => {
    let likes: ScheduleRuleLike[] = [];
    try {
      likes = rules.flatMap((rule, index) => {
        const startMinutes = parseTimeString(rule.start);
        const endMinutes = parseTimeString(rule.end);
        if (startMinutes === null || endMinutes === null) return [];
        return [{
          id: `${index}`,
          label: rule.label,
          value: rule.value,
          startMinutes,
          endMinutes,
          weekdays: rule.weekdays,
          enabled: rule.enabled,
          sortOrder: index,
        }];
      });
      const segments = buildTimeline(defaultValue, likes, timezone, new Date(now), 24, 5);
      const total = segments[segments.length - 1].end - segments[0].start;
      const colors = colorsFor(defaultValue, rules);
      const start = segments[0].start;
      const ticks = [0, 6, 12, 18, 24].map((h) => formatTime(start + h * 3_600_000, timezone));
      const seen = new Set<string>();
      const legend: Array<{ value: string; label: string; color: string }> = [];
      for (const segment of segments) {
        if (seen.has(segment.value)) continue;
        seen.add(segment.value);
        const rule = rules.find((r) => r.value === segment.value && r.enabled);
        legend.push({
          value: segment.value,
          label: segment.value === defaultValue && !rule ? '兜底值' : rule?.label || (segment.source === 'default' ? '兜底值' : '规则'),
          color: colors.get(segment.value) ?? '#94a3b8',
        });
      }
      const summary = segments.map((s) => `${s.startLabel}–${s.endLabel} ${s.value}`).join('；');
      return { segments, total, colors, ticks, legend, summary };
    } catch {
      return null;
    }
  }, [compact, defaultValue, now, rules, timezone]);

  if (!model) {
    return <div className="timeline-invalid">时区或规则暂不可预览</div>;
  }
  return (
    <div className={`timeline ${compact ? 'timeline-compact' : ''}`}>
      <div className="timeline-track" role="img" aria-label={`未来 24 小时解析计划：${model.summary}`}>
        {model.segments.map((segment, index) => {
          const width = ((segment.end - segment.start) / model.total) * 100;
          const color = model.colors.get(segment.value) ?? '#94a3b8';
          const durationMin = (segment.end - segment.start) / 60_000;
          const description = `${segment.startLabel}–${segment.endLabel} · ${segment.value} · ${segment.value === defaultValue && segment.source === 'default' ? '兜底值' : segment.ruleLabel || (segment.source === 'default' ? '兜底值' : '规则')}`;
          return (
            <div
              key={`${segment.start}-${index}`}
              className="timeline-segment"
              style={{ width: `${width}%`, backgroundColor: color }}
              title={description}
            >
              {durationMin >= 75 ? <span>{segment.value}</span> : null}
            </div>
          );
        })}
      </div>
      <div className="timeline-ticks" aria-hidden="true">
        {model.ticks.map((tick, index) => <span key={index}>{tick}</span>)}
      </div>
      {!compact ? (
        <div className="timeline-legend">
          {model.legend.map((item) => (
            <span className="legend-item" key={item.value} title={item.label}>
              <i style={{ backgroundColor: item.color }} aria-hidden="true" />
              <code>{item.value}</code>
              <em>{item.label}</em>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
});
