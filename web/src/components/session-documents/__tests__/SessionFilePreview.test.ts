import { mount } from '@vue/test-utils'
import { expect, test, vi } from 'vitest'
import SessionFilePreview from '../SessionFilePreview.vue'
import { authenticatedFetch } from '../../../services/sessionDocuments'

vi.mock('../../../services/sessionDocuments', () => ({ authenticatedFetch: vi.fn() }))

test('uses an image source allowed by the app CSP only while the preview is open', async () => {
  const body = new Blob(['abc'], { type: 'image/png' })
  vi.mocked(authenticatedFetch).mockResolvedValueOnce(new Response(body))
  const wrapper = mount(SessionFilePreview, {
    props: {
      file: {
        fileId: 'a'.repeat(64), generation: 1, revision: 1, turnId: 'turn', name: 'example.png',
        size: body.size, format: 'png', state: 'ready', pathHashes: [], previewUrl: '/preview',
      },
      retry: async () => false,
    },
  })
  try {
    await vi.waitFor(() => {
      expect(document.querySelector('.file-preview img')?.getAttribute('src')).toBe('data:image/png;base64,YWJj')
    })
  } finally {
    wrapper.unmount()
  }
  expect(document.querySelector('.file-preview')).toBeNull()
})
