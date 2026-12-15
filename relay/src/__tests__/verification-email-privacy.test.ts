import { afterEach, expect, test, vi } from 'vitest'
import { sendEmailCode } from '../config/email.js'

const send = vi.hoisted(() => vi.fn())
vi.mock('tencentcloud-sdk-nodejs-ses', () => ({
  ses: { v20201002: { Client: class { SendEmail = send } } },
}))

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  send.mockReset()
})

test('sends the verification email but logs only the template and event', async () => {
  vi.stubEnv('SES_FROM_EMAIL', 'sender@example.test')
  send.mockResolvedValue({ MessageId: 'provider-message' })
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  await sendEmailCode('recipient@example.test', '123456', 'en')
  const params = send.mock.calls[0][0]
  expect(params.Destination).toEqual(['recipient@example.test'])
  expect(JSON.parse(params.Template.TemplateData)).toEqual({ name: '123456' })
  expect(log.mock.calls).toEqual([[JSON.stringify({
    event: 'verification_email_sent', templateId: params.Template.TemplateID,
  })]])
})

test('does not include provider identifiers in delivery errors', async () => {
  vi.stubEnv('SES_FROM_EMAIL', 'sender@example.test')
  send.mockResolvedValue({ RequestId: 'provider-request' })
  await expect(sendEmailCode('recipient@example.test', '123456')).rejects.toThrow(/^Email send failed: missing MessageId$/)
})
