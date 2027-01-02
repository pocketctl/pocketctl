// For an already authenticated, isolated loopback Web page with the sidebar open.
// No API writes here. The caller owns fixture changes and independent native input counts.
import assert from 'node:assert/strict'

export async function reviewAuthorizedFiles(page, {
  session, event, row, note, beforeDelivery, expectRejection = false, countInputs
}) {
  assert(['127.0.0.1','[::1]','localhost'].includes(new URL(page.url()).hostname))
  assert(/^[\w.-]+$/.test(session) && /^\d+$/.test(event) && /^[1-9]\d*$/.test(row))
  assert(note.trim() && typeof countInputs === 'function')
  const before = await countInputs()
  assert(Number.isSafeInteger(before) && before >= 0)
  const item = page.locator(`[data-session-row="${session}"]`).first()
  await item.hover()
  await item.locator('.ss-more-btn').click()
  await page.locator('.ss-menu-item').filter({ hasText: /交接会话|Hand off session/ }).click()
  const dialog = page.locator('dialog[open]')
  const form = dialog.locator('fieldset')
  await form.locator('input[type=checkbox]').nth(2).check()
  await form.locator('select').selectOption(String(event))
  await form.locator('.primary').click()
  await form.locator('input[value=review]').check()
  await form.locator('textarea').fill(note)
  await form.locator('select').selectOption('s' + row)
  const wait = path => page.waitForResponse(r => new URL(r.url()).pathname === path && r.request().method() === 'POST')
  const [preview] = await Promise.all([
    wait('/api/pilot/review-files'), form.getByTestId('attach-review-files').check()
  ])
  assert(preview.ok())
  const { snapshot, suffix } = await preview.json()
  const panel = form.getByTestId('review-file-preview')
  await panel.waitFor()
  assert((await panel.textContent()).includes(snapshot.version))
  assert.equal(await panel.locator('summary').count(), snapshot.files.length)
  assert(await form.locator('.primary').isDisabled())
  await panel.getByTestId('confirm-review-files').check()
  if (beforeDelivery) await beforeDelivery()
  const [post] = await Promise.all([
    wait('/api/session-handoffs/submit'), form.locator('.primary').click()
  ])
  const send = post.request().postDataJSON()
  assert(send.source.session_id === session && send.target.row === row && send.mode === 'review')
  assert(send.selected.length === 1 && send.selected[0].event_id === String(event))
  assert(send.file_review.version === snapshot.version && send.content === note + suffix)
  const record = post.ok() ? await post.json() : null
  if (expectRejection) {
    assert(post.status() === 409 || record?.phase === 'failed')
    await form.locator('[role=alert]').first().waitFor()
    assert(await form.locator('.primary').isDisabled())
  } else {
    assert(post.ok())
    await dialog.locator('article').filter({hasText:send.request_id}).locator('.primary').waitFor()
  }
  assert.equal(await countInputs(), before + (expectRejection ? 0 : 1))
  return { request: send.request_id, version: snapshot.version }
}
