<template>
  <span :class="['role-symbol',avatar]" aria-hidden="true">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
      <path :d="paths[avatar] || paths.pen"/>
    </svg>
  </span>
</template>
<script setup lang="ts">
defineProps<{avatar:string}>()
const paths:Record<string,string>={
 layers:'M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5',
 shield:'M12 2.5 4 5.7v5.4c0 5 3.7 8.3 8 10.4 4.3-2.1 8-5.4 8-10.4V5.7L12 2.5Z M8.5 11.5l2.4 2.5 4.8-5',
 flask:'M9 3h6M10 3v6L4.5 18A2 2 0 0 0 6 21h12a2 2 0 0 0 1.5-3L14 9V3M8 13h8M12 17h.1',
 pen:'M15 5l4 4M4 20l5-1L21 7l-4-4L5 15l-1 5Z'
}
</script>
<style scoped>
.role-symbol{display:inline-grid;place-items:center;width:2.15em;height:2.15em;border-radius:30%;color:var(--accent,#3869e8);background:color-mix(in srgb,currentColor 11%,transparent);vertical-align:middle;flex:none}
svg{width:65%}
.role-symbol.shield{color:#087d70}
.role-symbol.flask{color:#986010}
.role-symbol.pen{color:#7947bd}
[data-theme=dark] .role-symbol.shield{color:#61d4b7}
[data-theme=dark] .role-symbol.flask{color:#ffbf63}
[data-theme=dark] .role-symbol.pen{color:#c1a8fc}
</style>
