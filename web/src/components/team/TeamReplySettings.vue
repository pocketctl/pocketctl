<template>
  <fieldset class="reply-settings" :disabled="disabled">
    <legend>{{ t('team.chat_settings') }}</legend>
    <div class="settings-group">
      <div class="settings-row">
        <span>{{ t('team.reply_mode') }}</span>
        <ActionSelect>
          <select v-model="autoReply" :aria-label="t('team.reply_mode')" :disabled="disabled">
            <option :value="false">{{ t('team.reply_mentioned') }}</option>
            <option :value="true">{{ t('team.reply_auto') }}</option>
          </select>
        </ActionSelect>
      </div>
      <p v-if="autoReply" class="settings-note">{{ t('team.reply_auto_hint') }}</p>
      <label v-if="creation" class="remember-row">
        <input v-model="remember" type="checkbox">{{ t('team.reply_remember') }}
      </label>
    </div>
    <div class="settings-group">
      <label class="settings-row">
        <span>{{ t('team.round_budget') }}</span>
        <span class="budget-control">
          <input v-model.number="budget" type="number" :aria-label="t('team.round_budget')" required :min="minimum || 1" max="1000" step="1">
          <span>{{ t('team.round_unit') }}</span>
        </span>
      </label>
      <p class="settings-note">{{ t('team.round_explanation') }}</p>
    </div>
  </fieldset>
</template>
<script setup lang="ts">
import ActionSelect from '../ActionSelect.vue'
import { useLocale } from '../../composables/useLocale'
const { t } = useLocale()
defineProps<{disabled?: boolean; minimum?: number; creation?: boolean}>()
const autoReply = defineModel<boolean>('autoReply', {required:true})
const budget = defineModel<number>('budget', {required:true})
const remember = defineModel<boolean>('remember')
</script>
<style scoped>
.reply-settings { min-inline-size:0; margin:0; padding:0; border:0; color:var(--fg); font:inherit }
legend { margin:0 0 8px; padding:0; color:var(--fg-secondary); font-size:12px; font-weight:600 }
.settings-group { padding:10px 12px; border:1px solid var(--border-light); background:var(--surface); border-radius:var(--radius-md,8px) }
.settings-group + .settings-group { margin-top:8px }
.settings-row { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:6px 12px; min-height:36px; font-size:13px }
.settings-row :deep(.action-select) { width:auto; max-width:100%; margin-inline-start:auto }
.remember-row { display:flex; align-items:center; gap:8px; padding-top:9px; margin-top:8px; border-top:1px solid var(--border-light); color:var(--fg-secondary); font-size:12px; cursor:pointer }
.remember-row input { width:16px; height:16px; margin:0; accent-color:var(--accent) }
.budget-control { display:inline-flex; align-items:center; gap:7px; color:var(--fg-secondary) }
.budget-control input { box-sizing:border-box; width:6.5em; padding:7px 8px; border:1px solid var(--border-light); border-radius:var(--radius-sm,6px); background:var(--bg); color:var(--fg); font:inherit; font-variant-numeric:tabular-nums; text-align:end }
.budget-control input:focus-visible { outline:2px solid var(--accent); outline-offset:1px }
.settings-note { margin:5px 0 0; color:var(--fg-secondary); font-size:12px; line-height:1.5 }
</style>
