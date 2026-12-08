<template>
  <div
    v-if="commands.length || filter !== undefined || skillMentions"
    class="cmd-popover"
    :id="skillMentions ? 'codex-skill-mentions' : undefined"
    :role="skillMentions ? 'listbox' : undefined"
    :aria-label="skillMentions ? t('session.skill_mentions') : undefined"
  >
    <div v-if="filter !== undefined" class="cmd-filters" @mousedown.prevent>
      <button v-for="tab in filters" :key="tab.id" :aria-pressed="filter === tab.id" @click="$emit('filter',tab.id)">{{ tab.label }}</button>
      <button aria-label="刷新命令与技能" @click="$emit('refresh')">刷新</button>
    </div>
    <p v-if="!commands.length" class="cmd-empty" :role="skillMentions ? 'status' : undefined">{{ skillMentions ? t('session.skill_mention_no_results') : '没有匹配的命令或技能' }}</p>
    <div
      v-for="(c, i) in commands"
      :key="c.id || c.name"
      :id="skillMentions ? 'codex-skill-mention-' + i : undefined"
      :class="['cmd-item', { active: i === activeIndex }]"
      role="option" :aria-selected="i === activeIndex" :aria-disabled="!!c.unavailable"
      @mousedown.prevent
      @click="(!skillMentions || !c.unavailable) && $emit('select', c)"
      @mouseenter="$emit('hover', i)"
    >
      <span class="cmd-icon" v-html="commandIcon(c)"></span>
      <span class="cmd-copy"><span class="cmd-name">{{ skillMentions ? '$' : '/' }}{{ c.name }}</span>
      <span class="cmd-arg" v-if="!skillMentions && commandHint(c)">{{ commandHint(c) }}</span>
      <span class="cmd-desc" v-if="c.description">{{ c.description }}</span>
      <small v-if="c.display_path" class="cmd-path">{{ c.display_path }}</small><small v-if="c.unavailable" class="cmd-path">{{ c.unavailable }}</small></span>
      <span class="cmd-source" v-if="c.id || c.source === 'plugin' || c.source === 'skill'">{{ c.id ? ((c.kind === 'skill' ? 'Skill' : '命令') + ' · ' + c.source) : (c.source === 'plugin' ? c.namespace : 'skill') }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { CommandItem } from '../composables/useWebSocket'
import { useLocale } from '../composables/useLocale'

const { t } = useLocale()

defineProps<{
  commands: CommandItem[]
  activeIndex: number
  filter?: string
  skillMentions?: boolean
}>()

defineEmits<{
  (e: 'select', item: CommandItem): void
  (e: 'hover', index: number): void
  (e: 'filter', value: string): void
  (e: 'refresh'): void
}>()

const filters = [{id:'all',label:'全部'},{id:'command',label:'命令'},{id:'skill',label:'Skills'}]

// SVG icon paths (lucide/feather, stroke-width 2, 14×14) — slash-command-icons design
const ICONS: Record<string, string> = {
  terminal:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  sparkles:  '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m12 3-1.9 5.8a2 2 0 0 1-1.3 1.3L3 12l5.8 1.9a2 2 0 0 1 1.3 1.3L12 21l1.9-5.8a2 2 0 0 1 1.3-1.3L21 12l-5.8-1.9a2 2 0 0 1-1.3-1.3z"/></svg>',
  folder:    '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  user:      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>',
  package:   '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/></svg>',
}

function commandIcon(c: CommandItem): string {
  if (c.kind === 'command') return ICONS.terminal
  switch (c.source) {
    case 'builtin': return ICONS.sparkles
    case 'project': return ICONS.folder
    case 'user':    return ICONS.user
    case 'plugin':  return ICONS.package
    default:        return ICONS.sparkles
  }
}

function commandHint(c: CommandItem): string {
  return c.arg_hint || c.hints?.join(' ') || ''
}
</script>

<style scoped>
.cmd-filters{display:flex;gap:6px;padding:6px;position:sticky;top:0;background:var(--surface);z-index:1}.cmd-filters button{color:var(--fg-secondary);font:inherit;font-size:12px;background:transparent;border:0;border-radius:6px;padding:6px;cursor:pointer}.cmd-filters button[aria-pressed="true"]{color:var(--accent);background:var(--surface-hover)}.cmd-empty{font-size:12px;padding:8px 12px;color:var(--fg-secondary)}
.cmd-popover {
  position: absolute;
  bottom: 100%;
  left: 0;
  right: 0;
  margin-bottom: 6px;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md, 0 4px 16px rgba(0, 0, 0, 0.12));
  max-height: 240px;
  overflow-y: auto;
  z-index: 20;
}
.cmd-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  cursor: pointer;
  transition: background 0.1s;
}
.cmd-item:hover,
.cmd-item.active {
  background: var(--surface-hover);
}
#codex-skill-mentions .cmd-item[aria-disabled="true"] {
  cursor: not-allowed;
  background: none;
}
#codex-skill-mentions .cmd-item[aria-disabled="true"] .cmd-name {
  color: var(--fg-secondary);
}
.cmd-icon {
  flex-shrink: 0;
  font-size: 14px;
}
.cmd-name {
  font-family: var(--font-mono);
  font-size: 13px;
  font-weight: 600;
  color: var(--accent);
  flex-shrink: 0;
}
.cmd-arg {
  font-family: var(--font-mono);
  font-size: 11px;
  color: var(--fg-tertiary);
  flex-shrink: 0;
}
.cmd-desc {
  font-size: 12px;
  color: var(--fg-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
}
.cmd-source {
  font-size: 10px;
  color: var(--fg-tertiary);
  background: var(--bg);
  padding: 1px 6px;
  border-radius: var(--radius-full);
  flex-shrink: 0;
}
</style>
<style scoped>.cmd-item{min-height:44px}.cmd-copy{display:flex;flex:1;min-width:0;flex-direction:column;gap:3px}.cmd-path{font-size:10px;color:var(--fg-secondary);overflow-wrap:anywhere}.cmd-desc{white-space:normal;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}</style>
