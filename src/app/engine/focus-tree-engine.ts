import { Injectable, signal } from '@angular/core';
import { FocusTreeNode, FocusTreeQueryState, SequencedAttack, SequenceTarget } from './sequence';
import { FocusTreeWorkerRequest, FocusTreeWorkerResponse } from './sequence-tree.worker';

/**
 * Owns the interactive Focus decision tree's own dedicated Worker (`sequence-tree.worker.ts`) -
 * deliberately SEPARATE from `OddsEngine`'s own worker/lifecycle. `OddsEngine.computeSequence`
 * terminates and respawns on every input change (right for the main compute path - see its own doc
 * comment), which would be exactly wrong here: a tree query is only cheap because the worker keeps
 * its already-built `SequenceEngine`(s) alive across many clicks, and the player browsing the tree
 * shouldn't have that progress thrown away by an unrelated edit elsewhere in the app.
 *
 * Lifecycle instead tracks "is a worker open for this EXACT (attacks, targets) pair" - `open` is a
 * cheap no-op when called again with an unchanged configuration (the common case: re-opening the
 * tree section, or a re-render that doesn't actually change the underlying sequence), and only
 * tears down and rebuilds when the configuration genuinely changed. The caller (the tree UI
 * component) is still responsible for calling `open` whenever ITS OWN `attacks`/`targets` inputs
 * change and for calling `dispose` when the tree section closes - this service has no way to know
 * that on its own.
 */
@Injectable({ providedIn: 'root' })
export class FocusTreeEngine {
  private worker: Worker | null = null;
  /** JSON snapshot of the `(attacks, targets)` pair the CURRENT worker was `'init'`-ed with - cheap
   *  next to the multi-second backward induction a false "unchanged" mismatch would otherwise waste
   *  by needlessly rebuilding. */
  private openKey: string | null = null;
  private nextRequestId = 0;
  private readonly pending = new Map<number, { resolve: (node: FocusTreeNode) => void; reject: (err: Error) => void }>();

  private readonly _ready = signal(false);
  private readonly _error = signal<string | null>(null);
  private readonly _rootState = signal<FocusTreeQueryState | null>(null);
  /** True once the current worker's own `'init'` has finished (its `SequenceEngine` accessors exist,
   *  though individual tables are still built lazily per query - see the worker's own doc comment).
   *  False while a fresh `open()` is still starting up, and after `dispose()`. */
  readonly ready = this._ready.asReadonly();
  /** Set on a worker crash - `queryNode` also rejects for the query that was in flight when it
   *  happened, so a caller only needs to handle ONE of the two if it prefers. */
  readonly error = this._error.asReadonly();
  /** The true starting point of the whole tree (target 0, every Focus-enabled attacker at its own
   *  configured starting value) - `null` until `ready()` flips true. The tree UI passes this
   *  straight to its first `queryNode` call; nothing about its shape needs to be understood by the
   *  caller, it's an opaque token like every other `next`/`missNext` field. */
  readonly rootState = this._rootState.asReadonly();

  open(attacks: SequencedAttack[], targets: SequenceTarget[]): void {
    const key = JSON.stringify({ attacks, targets });
    if (this.worker && this.openKey === key) return;
    this.dispose();
    this._error.set(null);
    this.openKey = key;

    const worker = new Worker(new URL('./sequence-tree.worker', import.meta.url));
    this.worker = worker;
    worker.onmessage = ({ data }: MessageEvent<FocusTreeWorkerResponse>) => {
      if (data.type === 'ready') {
        this._rootState.set(data.rootState);
        this._ready.set(true);
        return;
      }
      const request = this.pending.get(data.requestId);
      if (!request) return; // superseded by a `dispose()`/newer `open()` in the meantime
      this.pending.delete(data.requestId);
      if (data.type === 'node') request.resolve(data.node);
      else request.reject(new Error(data.message));
    };
    worker.onerror = (event) => {
      const message = event.message || 'The Focus tree worker crashed unexpectedly.';
      this._error.set(message);
      for (const request of this.pending.values()) request.reject(new Error(message));
      this.pending.clear();
    };
    worker.postMessage({ type: 'init', requestId: this.nextRequestId++, attacks, targets } satisfies FocusTreeWorkerRequest);
  }

  /** Answers one tree-node query against whatever `open()` most recently started - rejects if no
   *  worker is open, or if it crashes before answering this specific request. */
  queryNode(state: FocusTreeQueryState): Promise<FocusTreeNode> {
    if (!this.worker) return Promise.reject(new Error('FocusTreeEngine.queryNode called before open()'));
    const requestId = this.nextRequestId++;
    const worker = this.worker;
    return new Promise((resolve, reject) => {
      this.pending.set(requestId, { resolve, reject });
      worker.postMessage({ type: 'queryNode', requestId, state } satisfies FocusTreeWorkerRequest);
    });
  }

  /** Terminates the current worker, if any, and rejects every query still in flight - call when the
   *  tree section closes. A no-op if nothing is open. */
  dispose(): void {
    this.worker?.terminate();
    this.worker = null;
    this.openKey = null;
    this._ready.set(false);
    this._rootState.set(null);
    for (const request of this.pending.values()) request.reject(new Error('FocusTreeEngine disposed'));
    this.pending.clear();
  }
}
