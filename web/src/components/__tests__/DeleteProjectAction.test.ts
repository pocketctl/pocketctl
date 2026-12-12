import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, expect, test, vi } from 'vitest'
import DeleteProjectAction from '../DeleteProjectAction.vue'
import { deleteProject, type SessionProject } from '../../services/sessionOrganization'

vi.mock('../../services/sessionOrganization', () => ({ deleteProject: vi.fn() }))
const project: SessionProject = { id: 'p1', name: 'Empty', count: 0, revision: '4', can_delete: true, sort_position: 1, order_mode: 'activity' }

const open = () => mount(DeleteProjectAction, {
  props: { project },
  global: { stubs: { ActionList: { template: '<section><slot/><footer><slot name="footer"/></footer></section>' } } },
})
afterEach(() => vi.resetAllMocks())

test('cancel leaves the project alone and confirm sends the displayed project revision once', async () => {
  const canceled = open()
  await canceled.get('footer button').trigger('click')
  expect(canceled.emitted('close')).toHaveLength(1)
  expect(deleteProject).not.toHaveBeenCalled()
  canceled.unmount()

  let finish!: (value: { id: string }) => void
  vi.mocked(deleteProject).mockReturnValue(new Promise(resolve => { finish = resolve }))
  const dialog = open()
  const confirm = dialog.get('button.danger')
  await confirm.trigger('click')
  expect(confirm.attributes('disabled')).toBeDefined()
  expect(deleteProject).toHaveBeenCalledExactlyOnceWith('p1', 4)
  finish({ id: 'p1' })
  await flushPromises()
  expect(dialog.emitted('refresh')).toHaveLength(1)
  expect(dialog.emitted('close')).toHaveLength(1)
  dialog.unmount()
})

test('a project filled by another client stays visible and the stale confirmation cannot be resubmitted', async () => {
  vi.mocked(deleteProject).mockRejectedValue(Object.assign(new Error('project_not_empty'), { status: 409 }))
  const dialog = open()
  await dialog.get('button.danger').trigger('click')
  await flushPromises()
  expect(dialog.get('[role="alert"]').text()).toMatch(/会话|session/)
  expect(dialog.get('button.danger').attributes('disabled')).toBeDefined()
  expect(dialog.emitted('close')).toBeUndefined()
  expect(dialog.emitted('refresh')).toHaveLength(1)
  dialog.unmount()
})
