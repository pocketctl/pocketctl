import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, test } from 'vitest'

const source = readFileSync(resolve(process.cwd(), 'src/views/SessionDetail.vue'), 'utf8')

function cssRule(selector: string, css = source): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? ''
}

describe('SessionDetail floating composer layout', () => {
  test('overlays the message stream while keeping the composer on a distinct surface', () => {
    const chatArea = cssRule('.chat-area')
    const messages = cssRule('.chat-messages')
    const composer = cssRule('.chat-input-area')
    const composerContainer = cssRule('.chat-input-container')

    expect(chatArea).toContain('--composer-float-clearance')
    expect(messages).toContain('var(--composer-float-clearance)')
    expect(messages).toContain('background: var(--bg)')
    expect(composer).toContain('position: absolute')
    expect(composer).toContain('bottom: 0')
    expect(composer).toContain('background: transparent')
    expect(composerContainer).toContain('background: var(--surface)')
  })

  test('lets the Team return link receive clicks over the personal history', () => {
    expect(cssRule('.chat-input-area')).toContain('pointer-events: none')
    expect(cssRule('.team-bound-notice')).toContain('pointer-events: auto')
  })

  test('aligns the message stream and composer to one shared reading column', () => {
    const shared = readFileSync(resolve(process.cwd(), 'src/assets/session-reading-layout.css'), 'utf8')
    const team = readFileSync(resolve(process.cwd(), 'src/views/TeamSessionDetail.vue'), 'utf8')
    const messages = cssRule('.chat-messages')
    const composer = cssRule('.chat-input-area')

    for (const view of [source, team]) expect(view).toContain('session-reading-pane')
    expect(cssRule('.session-reading-pane', shared)).toContain('--session-content-gutter: max(20px, calc(50% - 460px))')
    expect(messages).toContain('var(--session-content-gutter)')
    expect(composer).toContain('var(--session-content-gutter)')
  })

  test('reserves the narrow metadata row and keeps the same textarea height while connecting', () => {
    const narrowControls = cssRule('.input-controls', source.slice(source.indexOf('@container (max-width: 620px)')))
    expect(narrowControls).toContain('grid-template-rows: minmax(25px, auto) auto')
    expect(source).not.toMatch(/\.composer-pending\s+\.chat-textarea\s*\{[^}]*height:/)
    expect(cssRule('.waiting-for-control .input-meta')).toContain('visibility: hidden')
  })

  test('reserves the actual action width in the resting and focused mobile capsule', () => {
    const mobile = source.slice(source.indexOf('@media (max-width: 768px)'))
    for (const selector of ['.chat-input-container', '.chat-input-container.focused']) {
      expect(cssRule(selector, mobile)).toMatch(/grid-template-columns: [^;]*minmax\(0, 1fr\) max-content /)
    }
    expect(cssRule('.input-actions .send-btn.queue-action')).toContain('white-space:nowrap')
  })

  test('anchors the mobile composer to the panned visual viewport bottom', () => {
    const mobileStyles = source.slice(source.indexOf('@media (max-width: 768px)'))
    const sessionLayout = cssRule('.session-layout', mobileStyles)

    expect(sessionLayout).toContain('var(--visual-viewport-bottom, 100dvh)')
    expect(sessionLayout).not.toContain('var(--visual-viewport-height, 100dvh)')
  })
})
