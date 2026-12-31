import test from 'node:test'
import assert from 'node:assert/strict'
import { installWriterQueue } from '../web/prompt_writer_queue.mjs'

function setup(t, groups = 0) {
  const graph = {}
  const node = { graph, writerEnabled: true, __bil: { writerStatus: {} } }
  const submitted = [], errors = [], events = []
  const api = { async queuePrompt(number, payload) { submitted.push([number, payload.output.text]) } }
  let text = 'initial'
  const app = {
    graph,
    async graphToPrompt() { return { output: { text } } },
    async queuePrompt(number, count = 1, options) {
      for (let i = 0; i < count; i++) {
        if (!options?.skip) hooks.arm(node)
        const payload = await this.graphToPrompt(graph)
        if (options?.corrupt) payload.output.text = 'stale'
        await api.queuePrompt(number, payload)
        events.push('after')
      }
      return true
    }
  }
  const hooks = installWriterQueue(app, api, {
    nodes: new Set([node]), isWriterEnabled: node => node.writerEnabled, getEligibleNodes: () => groups ? [{ node, completeGroups: groups }] : []
  }, error => errors.push(error))
  globalThis.__h3PromptWriterQueueV1 = {
    async prepare(count, check, progress) {
      events.push('prepare ' + count)
      for (let i = 1; i <= count; i++) progress(i)
      assert.equal((await app.graphToPrompt()).output.text, 'initial')
      let index = 0
      return async () => {
        check()
        text = 'draft ' + ++index
        events.push(text)
        return output => assert.equal(output.text, text)
      }
    }
  }
  t.after(() => { delete globalThis.__h3PromptWriterQueueV1 })
  return { app, node, events, submitted, errors }
}

test('normal batch and auto queue each submit four distinct snapshots in reservation order', async t => {
  for (const groups of [0, 4]) {
    const { app, events, submitted } = setup(t, groups)
    assert.equal(await app.queuePrompt(-1, groups ? 1 : 4), true)
    assert.deepEqual(submitted, [1, 2, 3, 4].map(i => [-1, 'draft ' + i]))
    assert.deepEqual(events, ['prepare 4', 'draft 1', 'after', 'draft 2', 'after', 'draft 3', 'after', 'draft 4', 'after'])
  }
})

test('exports, partial queues and disabled switch leave Writer idle', async t => {
  const { app, node, events, submitted } = setup(t)
  await app.graphToPrompt()
  await app.queuePrompt(0, 1, { queueNodeIds: [4] })
  node.writerEnabled = false
  await app.queuePrompt(0, 1)
  assert.deepEqual(events, ['after', 'after'])
  assert.deepEqual(submitted, [[0, 'initial'], [0, 'initial']])
})

test('missing hook, changed output or missing integration never submits stale text', async t => {
  const { app, errors, submitted } = setup(t)
  assert.equal(await app.queuePrompt(0, 1, { skip: true }), false)
  assert.equal(await app.queuePrompt(0, 1, { corrupt: true }), false)
  delete globalThis.__h3PromptWriterQueueV1
  assert.equal(await app.queuePrompt(0, 1), false)
  assert.equal(errors.length, 3)
  assert.deepEqual(submitted, [])
})

test('reject overlapping queues and abort when switch changes during preparation', async t => {
  const { app, node, submitted } = setup(t)
  const pending = app.queuePrompt(0, 4)
  assert.equal(await app.queuePrompt(0), false)
  node.writerEnabled = false
  assert.equal(await pending, false)
  assert.deepEqual(submitted, [])
  assert.equal(await app.queuePrompt(0), true)
})
