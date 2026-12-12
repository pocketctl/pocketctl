<template>
  <ActionList mobile-sheet :title="t('workspace.delete_project')" @close="!busy && emit('close')">
    <p>{{ t('workspace.delete_project_confirm', { name: project.name }) }}</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <template #footer>
      <button type="button" :disabled="busy" @click="emit('close')">{{ t('common.cancel') }}</button>
      <button type="button" class="danger" :disabled="busy || stale" @click="remove">{{ t('common.delete') }}</button>
    </template>
  </ActionList>
</template>
<script setup lang="ts">
import { ref } from 'vue'
import ActionList from './ActionList.vue'
import { useLocale } from '../composables/useLocale'
import { deleteProject, type SessionProject } from '../services/sessionOrganization'

const props = defineProps<{ project: SessionProject }>()
const emit = defineEmits<{ close: []; refresh: [] }>()
const { t } = useLocale()
const busy = ref(false), stale = ref(false), error = ref('')

async function remove() {
  if (busy.value || stale.value) return
  busy.value = true
  error.value = ''
  try {
    await deleteProject(props.project.id, Number(props.project.revision))
    emit('refresh')
    emit('close')
  } catch (failure) {
    const status = (failure as { status?: number })?.status
    stale.value = status === 404 || status === 409
    if (stale.value) emit('refresh')
    error.value = failure instanceof Error && failure.message === 'project_not_empty'
      ? t('workspace.project_not_empty')
      : stale.value ? t('workspace.project_changed') : t('workspace.operation_failed')
  } finally {
    busy.value = false
  }
}
</script>
