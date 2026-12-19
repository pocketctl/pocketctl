<template>
  <Teleport to="body">
    <dialog
      ref="dialog"
      class="file-preview"
      :class="{ compact: failed }"
      :aria-label="file.name"
      @cancel.prevent="emit('close')"
      @click.self="emit('close')"
    >
      <section>
        <header>
          <button type="button" @click="emit('close')" autofocus>‹ {{ t('返回', 'Back') }}</button>
          <div>
            <strong>{{ file.name }}</strong>
            <small v-if="!failed"
              >{{ file.format.toUpperCase() }} · {{ Math.ceil(file.size / 1024) }} KB ·
              {{ t('最新版本 · 只读', 'Latest · Read only') }}</small
            >
          </div>
        </header>
        <div v-if="failed" class="file-reason" aria-live="polite">
          <h3>{{ t('上传失败', 'Upload failed') }}</h3>
          <p>
            {{
              offline
                ? t('主机离线或暂不可用，请稍后再试。', 'The host is offline or unavailable. Try again later.')
                : reason
            }}
          </p>
          <button v-if="canRetry" :disabled="busy" @click="retryUpload">
            {{ busy ? t('正在请求…', 'Requesting…') : t('重新上传', 'Retry upload') }}
          </button>
        </div>
        <p v-else-if="unavailable" role="alert">
          {{ t('文件已清理或暂时不可用。', 'This file was removed or is unavailable.') }}
        </p>
        <p v-else-if="busy" role="status">{{ t('正在打开…', 'Opening…') }}</p>
        <article v-else-if="file.format === 'markdown'"><MarkdownRenderer passive :content="text" /></article>
        <template v-else-if="file.format === 'html'">
          <small>{{
            t(
              '静态预览已禁用脚本和外部资源，部分内容可能缺失。',
              'Scripts and external resources are off. Some content may be missing.',
            )
          }}</small>
          <iframe sandbox="" referrerpolicy="no-referrer" :title="file.name" :srcdoc="snapshot" />
        </template>
        <template v-else>
          <div class="file-image">
            <img
              :src="image"
              :alt="file.name"
              :style="{ width: zoom + '%', maxHeight: zoom === 100 ? '100%' : 'none' }"
              draggable="false"
            />
          </div>
          <footer>
            <button :disabled="zoom <= 50" @click="zoom -= 25" :aria-label="t('缩小', 'Zoom out')">−</button>
            <button @click="zoom = 100">{{ t('适应窗口', 'Fit') }}</button>
            <button :disabled="zoom >= 300" @click="zoom += 25" :aria-label="t('放大', 'Zoom in')">+</button>
          </footer>
        </template>
      </section>
    </dialog>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useLocale } from '../../composables/useLocale'
import type { SessionFile } from '../../utils/codexFiles'
import { authenticatedFetch } from '../../services/sessionDocuments'
import MarkdownRenderer from '../MarkdownRenderer.vue'
const props = defineProps<{ file: SessionFile; retry: (file: SessionFile) => Promise<boolean> }>()
const emit = defineEmits<{ close: [] }>()
const { locale } = useLocale()
const t = (zh: string, en: string) => (locale.value === 'en' ? en : zh)
const dialog = ref<HTMLDialogElement>(),
  image = ref(''),
  zoom = ref(100),
  text = ref('')
const failed = props.file.state === 'failed',
  busy = ref(!failed),
  offline = ref(false),
  unavailable = ref(false)
const controller = new AbortController()
let imageReader: FileReader | undefined
const snapshot = computed(
  () =>
    `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{font:16px/1.7 system-ui;margin:5%;overflow-wrap:anywhere}pre{white-space:pre-wrap}table{border-collapse:collapse}th,td{padding:6px;border:1px solid #ccc}</style>` +
    text.value,
)
const canRetry = props.file.canRetry ?? ['network', 'timeout', 'integrity'].includes(props.file.reason ?? '')
const reason = computed(() => {
  switch (props.file.reason) {
    case 'daily_limit':
      return t(
        '今日上传额度已用完，北京时间 00:00 重置。',
        'Daily limit reached. Resets at midnight Beijing time.',
      )
    case 'unsafe':
      return t(
        '安全检查未通过，请移除敏感内容后重新生成。',
        'Safety check failed. Remove sensitive content and regenerate the file.',
      )
    case 'changed':
      return t('原文件已变化，请等待新生成的文件。', 'The file changed. Wait for a new generated copy.')
    case 'too_large':
      return t('文件超过大小限制。', 'The file exceeds the size limit.')
    case 'unsupported':
      return t('不支持此文件格式。', 'This format is unsupported.')
    default:
      return t('未完成上传，请在主机在线时重试。', 'Upload interrupted. Retry when the host is online.')
  }
})
async function retryUpload() {
  busy.value = true
  offline.value = !(await props.retry(props.file))
  busy.value = false
}
onMounted(async () => {
  dialog.value?.showModal()
  if (failed) return
  try {
    const response = await authenticatedFetch(props.file.previewUrl!, { signal: controller.signal })
    if (!response.ok) throw Error()
    const type =
      props.file.format === 'markdown'
        ? 'text/markdown'
        : props.file.format === 'html'
          ? 'text/html'
          : 'image/' + props.file.format
    if (response.headers.get('content-type')?.split(';')[0] !== type) throw Error()
    const body = await response.blob()
    if (controller.signal.aborted || body.size > 3 * 1024 * 1024 || body.size !== props.file.size) throw Error()
    if (type.startsWith('image/')) {
      // The app CSP allows data: images but blocks blob: URLs.
      const reader = (imageReader = new FileReader())
      const src = await new Promise<string>((resolve, reject) => {
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = reader.onabort = () => reject(reader.error)
        reader.readAsDataURL(body)
      })
      if (!controller.signal.aborted) image.value = src
    } else {
      const content = await body.text()
      if (!controller.signal.aborted) text.value = content
    }
  } catch {
    unavailable.value = true
  } finally {
    busy.value = false
  }
})
onUnmounted(() => {
  controller.abort()
  imageReader?.abort()
  image.value = ''
  text.value = ''
  dialog.value?.close()
})
</script>

<style>
.reply-files:empty {
  display: none;
}
.reply-files > span {
  margin-inline-end: 10px;
}
.codex-file {
  overflow-wrap: anywhere;
  line-height: 1.7;
}
a.codex-file.ready {
  color: var(--accent, #2673db);
  text-underline-offset: 3px;
}
.codex-file-state {
  display: inline-flex;
  align-items: center;
  vertical-align: middle;
  margin-inline-start: 4px;
  font: 500 12px/1.25 system-ui;
  color: var(--fg-tertiary);
}
.codex-file.ready .codex-file-state {
  justify-content: center;
  border: 1.6px solid currentColor;
  border-radius: 50%;
  width: 14px;
  height: 14px;
  font-size: 10px;
  color: #169765;
}
.codex-file.uploading .codex-file-state {
  color: #be770d;
}
.codex-file.failed button {
  cursor: pointer;
  background: none;
  border: none;
  border-radius: 5px;
  padding: 5px 4px;
  color: #d84b42;
}
.codex-file.failed button:hover {
  background: #e2554514;
}
.file-preview {
  color: var(--fg);
  background: var(--bg, #fff);
  border: 1px solid var(--border);
  border-radius: 17px;
  margin: auto;
  padding: 0;
  width: min(860px, 96vw);
  max-width: 100vw;
  max-height: 100dvh;
  box-shadow: 0 20px 80px #0003;
}
.file-preview::backdrop {
  background: #11182860;
  backdrop-filter: blur(4px);
}
.file-preview > section {
  display: flex;
  flex-direction: column;
  height: min(86dvh, 900px);
  gap: 12px;
  padding: 16px 22px;
  box-sizing: border-box;
}
.file-preview header,
.file-preview footer {
  display: flex;
  align-items: center;
  gap: 18px;
}
.file-preview header {
  border-bottom: 1px solid var(--border);
  padding-bottom: 12px;
}
.file-preview header > div {
  min-width: 0;
  flex: 1;
}
.file-preview strong {
  display: block;
  text-overflow: ellipsis;
  white-space: nowrap;
  overflow: hidden;
}
.file-preview small {
  display: block;
  color: var(--fg-secondary);
  font-size: 12px;
}
.file-preview button {
  color: var(--accent, #2673db);
  padding: 8px;
  border: none;
  background: none;
  font: inherit;
  cursor: pointer;
}
.file-preview article {
  overflow: auto;
  padding: 0 4%;
  overscroll-behavior: contain;
}
.file-preview iframe {
  flex: 1;
  border: 0;
  background: white;
}
.file-preview .file-image {
  overflow: auto;
  flex: 1;
  background: #8080800d;
}
.file-preview img {
  display: block;
  object-fit: contain;
  margin: auto;
}
.file-preview footer {
  justify-content: center;
}
.file-preview.compact {
  width: min(420px, 94vw);
}
.file-preview.compact > section {
  height: auto;
}
.file-reason p {
  margin: 12px 0;
}
@media (max-width: 660px) {
  .file-preview:not(.compact) {
    width: 100vw;
    border-radius: 0;
  }
  .file-preview:not(.compact) > section {
    height: 100dvh;
    padding: calc(10px + env(safe-area-inset-top)) 14px calc(10px + env(safe-area-inset-bottom));
  }
}
</style>
