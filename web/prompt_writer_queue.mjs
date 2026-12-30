// beforeQueued is synchronous. Only arm the immediately following queue
// serialization. Export, autosave and other graphToPrompt callers must be inert.
export function installWriterQueue(app, api, coordinator, report) {
  const queue = app.queuePrompt
  const submit = api.queuePrompt
  const serialize = app.graphToPrompt
  let batch = null
  let ordinaryCalls = 0
  const enabled = graph => [...coordinator.nodes].filter(node =>
    node.graph === graph && node.mode !== 2 && node.mode !== 4 &&
    node.__bil?.writerCheckbox?.checked)

  app.queuePrompt = async function (number, count = 1, ...args) {
    const graph = app.rootGraph ?? app.graph
    const options = args[0]
    const partial = (Array.isArray(options) ? options : options?.queueNodeIds)?.length
    if (batch) {
      report('A Prompt Writer batch is already in progress.')
      return false
    }
    const nodes = enabled(graph)
    if (!nodes.length || partial) {
      ordinaryCalls++
      try { return await queue.apply(this, arguments) }
      finally { ordinaryCalls-- }
    }
    // ComfyUI returns early for a second request while draining its queue.
    // Do not lose the batch context by enqueueing behind a normal call.
    if (ordinaryCalls) {
      report('Wait for ComfyUI to finish submitting the current batch.')
      return false
    }
    const [node] = nodes
    const check = () => {
      const current = enabled(graph)
      if (graph !== (app.rootGraph ?? app.graph) || current.length !== 1 || current[0] !== node) {
        throw new Error('Keep exactly one Prompt Writer switch enabled in the active workflow.')
      }
    }
    const session = { node, armed: false }
    batch = session
    try {
      check()
      const writer = globalThis.__h3PromptWriterQueueV1
      if (!writer?.prepare) throw new Error('Install the Prompt Writer queue integration and reload ComfyUI.')
      // Fold the normal auto-queue follow-up into the same uniqueness scope.
      const eligible = coordinator.getEligibleNodes()
      if (eligible.length === 1 && eligible[0].node.graph === graph) {
        count = Math.max(count, eligible[0].completeGroups)
      }
      session.prepare = () => writer.prepare(count, check, (index) => {
        node.__bil.writerStatus.textContent = 'Writing ' + index + '/' + count
      })
      node.__bil.writerStatus.textContent = 'Preparing…'
      return await queue.call(this, number, count, ...args)
    } catch (error) {
      report(error.message)
      return false
    } finally {
      batch = null
      if (node.__bil) node.__bil.writerStatus.textContent = ''
    }
  }

  app.graphToPrompt = async function (...args) {
    const session = batch
    if (!session?.armed) return serialize.apply(this, args)
    session.armed = false
    session.applyNext ??= await session.prepare()
    session.node.__bil.writerStatus.textContent = 'Queueing…'
    const verify = await session.applyNext()
    const result = await serialize.apply(this, args)
    verify(result.output)
    session.verify = verify
    return result
  }

  // The frontend may transform the serialized output before submission.
  // Never send the previous text if another extension skips the widget hook.
  api.queuePrompt = async function (number, payload, ...args) {
    if (batch) {
      const verify = batch.verify
      if (!verify) throw new Error('Missing Prompt Writer queue snapshot.')
      verify(payload.output)
      batch.verify = null
    }
    return submit.apply(this, arguments)
  }

  return {
    active: () => Boolean(batch),
    arm(node) {
      if (batch?.node !== node) return
      const session = batch
      session.armed = true
      queueMicrotask(() => { session.armed = false })
    }
  }
}
