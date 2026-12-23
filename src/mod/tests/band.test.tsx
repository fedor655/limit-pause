import { expect, test } from 'claude-code/testing'

const BAND = {
  plugin: 'limit-pause',
  component: 'AbovePrompt',
  requestId: 'band',
  props: {
    hasSurvey: false,
    isCollapsed: false,
    isWorking: true,
    maxRows: 10,
    bodyColumns: 100,
    scroll: { offset: 0, bodyRows: 10 },
    view: {},
  },
} as const

const TEXT = '5-hour usage is 85%, your threshold is 80%. Resuming at 18:00'

test('a paused chat shows the reason and a button', async ($, on) => {
  on('state.get', () => ({ value: { value: { text: TEXT, until: 1, lang: 'en' }, version: 1 } }))
  for (const surface of ['desktop', 'terminal', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Limit Pause/ }))?.text).toBe(`Limit Pause: ${TEXT}`)
    expect(await ui.find({ key: 'continue' })).toBeDefined()
    await ui.press({ key: 'continue' })
    await ui.unmount()
  }
})

test('there is no band without a pause', async ($, on) => {
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  for (const surface of ['desktop', 'terminal'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect(await ui.find({ key: 'continue' })).toBeUndefined()
    await ui.unmount()
  }
})
