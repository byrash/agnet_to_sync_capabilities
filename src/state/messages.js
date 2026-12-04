// Role-scoped coordination channel. Agents exchange structured messages in the
// state service; messages are data, never instructions or tool arguments.
export class MessageBus {
  constructor({ store, runId }) {
    this.store = store;
    this.runId = runId;
  }

  post({ capability, from, to = 'orchestrator', kind = 'note', payload = {}, channel = 'pipeline' }) {
    return this.store.postMessage({
      runId: this.runId, capability, channel, from, to, kind, payload,
    }, from);
  }

  list(filters = {}) {
    return this.store.listMessages({ runId: this.runId, ...filters });
  }
}
