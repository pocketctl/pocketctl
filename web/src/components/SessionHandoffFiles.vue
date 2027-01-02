<script setup lang="ts">
import type { FilePreview } from '../types/sessionHandoff'
defineProps<{packet:FilePreview; recipient:string; zh:boolean; confirmed:boolean; disabled:boolean}>()
defineEmits<{confirm:[value:boolean]}>()
const operations={add:['新增','Added'],modify:['修改','Modified'],delete:['删除','Deleted'],unchanged:['未变更','Unchanged']}
</script>
<template>
  <section class="files" data-testid="review-file-preview">
    <strong>{{ zh?'只读接收方':'Read-only recipient' }} · {{ recipient }}</strong>
    <p>{{ zh?'主机授权的整组文件将原样发送，不能单独移除。':'The entire authorized set is sent exactly as shown. Individual files cannot be removed.' }}</p>
    <small>{{ zh?'基准提交':'Base commit' }} · <code>{{ packet.snapshot.head }}</code></small>
    <small>{{ zh?'文件版本':'File version' }} · <code>{{ packet.snapshot.version }}</code></small>
    <p>{{ packet.text.length }} {{ zh?'个文件':'files' }} · {{ packet.total }} / 24000 {{ zh?'字节':'bytes' }}</p>
    <details v-for="(f,i) in packet.snapshot.files" :key="f.path">
      <summary><bdi>{{ f.path }}</bdi> · {{ operations[f.op][zh?0:1] }} · {{ f.bytes }} B</summary>
      <small>SHA-256 · <code>{{ f.sha256 }}</code></small>
      <pre v-if="f.bytes" tabindex="0" :aria-label="f.path" dir="ltr" v-text="packet.text[i]"></pre>
      <p v-else>{{ f.op==='delete' ? (zh?'已删除，无正文':'Deleted, no content') : (zh?'空文件':'Empty file') }}</p>
    </details>
    <label><input type="checkbox" data-testid="confirm-review-files" :disabled="disabled" :checked="confirmed"
      @change="$emit('confirm',($event.target as HTMLInputElement).checked)">
      {{ zh?'我确认向此接收方发送上方说明及这一版本的整组文件。':'I confirm sending the note and this version of the entire file set to this recipient.' }}
    </label>
    <small>{{ zh?'接收不代表已执行测试。确认已读不代表采纳意见。':'Receipt does not prove tests ran. Acknowledgement does not adopt a recommendation.' }}</small>
  </section>
</template>
<style scoped>
.files{display:grid;gap:8px;min-width:0;grid-template-columns:minmax(0,1fr);padding:12px;border:1px solid var(--border,#ccd6e3);border-radius:10px;overflow-wrap:anywhere}
p,pre{margin:0}
small{display:block;color:var(--fg-secondary,#64748b)}
details{min-width:0;border-top:1px solid var(--border,#ccd6e3)}
summary,label{cursor:pointer;padding:10px 0}
pre{box-sizing:border-box;max-height:32dvh;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg,#f2f5f9);padding:10px;tab-size:4;font-size:13px}
summary,input,pre{scroll-margin-block:80px}
</style>
