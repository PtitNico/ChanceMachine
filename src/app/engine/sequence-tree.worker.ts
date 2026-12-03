/**
 * sequence-tree.worker.ts
 * ------------------------
 * Answers the interactive Focus decision tree's point queries (`queryFocusTree`, see
 * `sequence/focus-tree.ts`) off the main thread, WITHOUT the "terminate after one response" contract
 * `sequence.worker.ts` deliberately uses for the main compute path - see that file's own doc comment
 * for why that contract is right there and wrong here. This worker instead stays alive across many
 * `queryNode` messages, retaining the `SequenceEngine`(s) `'init'` built (one per target actually
 * visited, lazily - see `getEngine`) and the point-query cache `queryFocusTree` itself expects reused
 * across calls (see its own doc comment) - a query is cheap (a handful of already-memoized value-table
 * lookups) once those exist, so re-sending `'init'` on every click would defeat the entire point of a
 * lazy, per-node query API.
 *
 * `requestId` on every request/response DOES matter here, unlike `sequence.worker.ts`'s protocol:
 * this worker is long-lived and could in principle still be answering an earlier `queryNode` when a
 * newer one is sent (fast re-navigation) - the owning service (`focus-tree-engine.ts`) matches
 * responses back to their own pending request by this id rather than assuming in-order delivery.
 */
import { FocusTreeNode, FocusTreeQueryState, RowQueryResult, SequenceEngine, SequencedAttack, SequenceTarget, buildFreshTargetState, buildSequenceEngine, queryFocusTree } from './sequence';

export type FocusTreeWorkerRequest =
  | { type: 'init'; requestId: number; attacks: SequencedAttack[]; targets: SequenceTarget[] }
  | { type: 'queryNode'; requestId: number; state: FocusTreeQueryState };

export type FocusTreeWorkerResponse =
  // `rootState` is the true starting point of the whole tree (target 0, row 0, every Focus-enabled
  // attacker at its own configured starting value) - computed here rather than on the main thread
  // since it needs `SequenceEngine.initialAttackerFocus`, an engine internal this worker owns and the
  // main thread never sees (see `buildSequenceEngine`'s own doc comment).
  | { type: 'ready'; requestId: number; rootState: FocusTreeQueryState }
  | { type: 'node'; requestId: number; node: FocusTreeNode }
  | { type: 'error'; requestId: number; message: string };

let attacks: SequencedAttack[] = [];
let targets: SequenceTarget[] = [];
// One SequenceEngine per target index actually reached by a query - built lazily (a target the
// player never navigates into never pays its own backward-induction cost), mirroring the SAME "only
// build what's actually needed" property `getValueTableAt` itself relies on (see sequence.ts's
// module doc comment's "Lazy value tables" section).
let engines = new Map<number, SequenceEngine>();
// The point-query cache `queryFocusTree`/`queryFocusTreeNode` expect reused across every call in one
// session - reset only by a fresh `'init'` (a genuinely new attacks/targets configuration).
let queryCache = new Map<string, RowQueryResult>();

function getEngine(targetIndex: number): SequenceEngine {
  let engine = engines.get(targetIndex);
  if (!engine) {
    engine = buildSequenceEngine(attacks, targets[targetIndex]);
    engines.set(targetIndex, engine);
  }
  return engine;
}

addEventListener('message', ({ data }: MessageEvent<FocusTreeWorkerRequest>) => {
  switch (data.type) {
    case 'init': {
      attacks = data.attacks;
      targets = data.targets;
      engines = new Map();
      queryCache = new Map();
      const rootEngine = getEngine(0);
      const rootState = buildFreshTargetState(0, targets[0], { row: 0, shotsRemaining: 0 }, rootEngine.initialAttackerFocus);
      postMessage({ type: 'ready', requestId: data.requestId, rootState } satisfies FocusTreeWorkerResponse);
      break;
    }
    case 'queryNode':
      try {
        const node = queryFocusTree(getEngine, attacks, targets, data.state, queryCache);
        postMessage({ type: 'node', requestId: data.requestId, node } satisfies FocusTreeWorkerResponse);
      } catch (err) {
        postMessage({
          type: 'error',
          requestId: data.requestId,
          message: err instanceof Error ? err.message : String(err),
        } satisfies FocusTreeWorkerResponse);
      }
      break;
  }
});
