import { AttackType } from '../attack-model';
import { INITIAL_DEBUFFS } from './debuff-state';
import { RowQueryBucket, RowQueryResult, RowQueryState, SequenceEngine, queryFocusTreeNode } from './single-target';
import { SequencedAttack, SequenceTarget } from './types';

/**
 * The cross-target layer of the interactive Focus decision tree - see single-target.ts's own
 * "Interactive Focus decision tree" section for the single-target point-query machinery this
 * builds on (`queryFocusTreeNode`, `RowQueryState`/`RowQueryResult`). Everything here only ever
 * translates that module's own single-target results into their multi-target equivalents - no new
 * scoring/decision logic lives in this file at all.
 *
 * A target only ever hands off to the next one via being DESTROYED - never merely by running out of
 * its own configured rows - matching the tabletop rule precisely ("attacks go against the first
 * target until it's destroyed, then spill onto the next", see the module doc comment's own
 * "Multiple targets" section): `RowQueryBucket.destroyedAt` (single-target.ts) already carries the
 * exact `(row, shotsRemaining)` position and this attacker's own leftover Focus at that moment, so
 * `queryFocusTree` below just needs to build the NEXT target's own fresh state at that position and
 * carry on. A target that survives every one of its own configured rows becomes a plain terminal
 * node, regardless of how many later targets exist.
 *
 * Deliberate scope cut (inherited from `RowQueryState`'s own doc comment): a weapon scoped
 * EXCLUSIVELY to a later target (never even aimed at an earlier one) doesn't surface in this tree at
 * all until that later target is reached via a destroyed handoff some other way - the rarer
 * "passthrough" case (see `RowInjection`'s own doc comment in types.ts), not the common
 * sequential-kill flow this tree is built around.
 */

/** One point in the multi-target tree - `RowQueryState` plus which target it belongs to. */
export interface FocusTreeQueryState extends RowQueryState {
  targetIndex: number;
}

export interface FocusTreeRollBucket {
  boxesRange: [number, number] | 'destroyed';
  probability: number;
  next: FocusTreeQueryState | null;
}

export interface FocusTreeHitBranch {
  flavor: 'hit' | 'crit';
  probability: number;
  boostDamageRoll: boolean;
  buckets: FocusTreeRollBucket[];
}

export interface FocusTreeRollNode {
  kind: 'roll';
  targetIndex: number;
  row: number;
  attackerIndex: number;
  weaponLabel: string;
  weaponType: AttackType;
  hasFocus: boolean;
  boostAttackRoll: boolean;
  missChance: number;
  missNext: FocusTreeQueryState;
  hitBranches: FocusTreeHitBranch[];
}

export interface FocusTreeRofBranch {
  count: number;
  probability: number;
  next: FocusTreeQueryState;
}

export interface FocusTreeRofRollNode {
  kind: 'rofRoll';
  targetIndex: number;
  row: number;
  attackerIndex: number;
  weaponLabel: string;
  weaponType: AttackType;
  branches: FocusTreeRofBranch[];
}

export interface FocusTreeBuyDecisionNode {
  kind: 'buyDecision';
  targetIndex: number;
  attackerIndex: number;
  focusLeft: number;
  recommendation: { weaponLabel: string; weaponType: AttackType } | 'stop';
  next: FocusTreeQueryState;
}

/** This attacker's own rows against `fromTargetIndex` are done (destroyed mid-sequence) - `next` is
 *  a completely fresh state for `toTargetIndex`, at the exact row/shot position this target's own
 *  remaining volley would resume at (see `RowQueryBucket.destroyedAt`), carrying this attacker's own
 *  leftover Focus forward (one shared pool for the whole sequence - see single-target.ts's own
 *  Attacker Focus section) but resetting every TARGET-side resource to the new target's own values. */
export interface FocusTreeTargetTransitionNode {
  kind: 'targetTransition';
  fromTargetIndex: number;
  toTargetIndex: number;
  next: FocusTreeQueryState;
}

/** Nothing more happens: either this target survived every one of its own configured rows (
 *  `destroyed: false`), or it was destroyed and there is no later target to hand off to (
 *  `destroyed: true`). */
export interface FocusTreeTerminalNode {
  kind: 'terminal';
  destroyed: boolean;
}

/** A non-Focus prefix's own randomness genuinely changed what happens next - see
 *  `resolveNonFocusPrefix`'s own doc comment (single-target.ts) for why this is rare. Buckets
 *  exactly like a roll node's own hit/crit damage buckets, just one level up. */
export interface FocusTreePriorOutcomeSplitNode {
  kind: 'priorOutcomeSplit';
  buckets: FocusTreeRollBucket[];
}

export type FocusTreeNode =
  | FocusTreeRollNode
  | FocusTreeRofRollNode
  | FocusTreeBuyDecisionNode
  | FocusTreeTargetTransitionNode
  | FocusTreeTerminalNode
  | FocusTreePriorOutcomeSplitNode;

function withTargetIndex(state: RowQueryState, targetIndex: number): FocusTreeQueryState {
  return { ...state, targetIndex };
}

/** A brand new target's own starting state at a given `(row, shotsRemaining)` handoff position -
 *  shared by every redirect below, and also exported for the true root of the whole tree (target 0,
 *  `position: {row: 0, shotsRemaining: 0}`, `attackerFocusLeft` from that target's own
 *  `SequenceEngine.initialAttackerFocus`) - see `sequence-tree.worker.ts`'s own `'init'` handler.
 *  `shotsRemaining === 0` means entering `row` completely fresh
 *  (gets its own newly-rolled Rate of Fire shot count, exactly like row 0 does for target 0);
 *  `shotsRemaining > 0` means resuming `row`'s own weapon with exactly that many shots still unfired
 *  - NOT a fresh Rate of Fire roll, since this volley's total shot count was already decided against
 *  the target that died (see `RowInjection`'s own doc comment in types.ts for the identical rule the
 *  real multi-target engine follows). Every TARGET-side resource starts fresh from `target`'s own
 *  configured values; `attackerFocusLeft` is the one thing that survives the handoff. */
export function buildFreshTargetState(
  targetIndex: number,
  target: SequenceTarget,
  position: { row: number; shotsRemaining: number },
  attackerFocusLeft: number[]
): FocusTreeQueryState {
  const startsFresh = position.shotsRemaining === 0;
  return {
    targetIndex,
    row: position.row,
    shotsRemainingThisRow: startsFresh ? 0 : position.shotsRemaining,
    isFirstShot: startsFresh,
    debuffState: target.def === 'KD' ? { ...INITIAL_DEBUFFS, knockedDown: true } : INITIAL_DEBUFFS,
    boxes: target.boxes,
    focusLeft: Math.floor(target.focusPoints ?? 0),
    furyLeft: Math.floor(target.furyPoints ?? 0),
    shieldGuardsLeft: Math.floor(target.shieldGuards ?? 0),
    scapegoatsLeft: Math.floor(target.scapegoats ?? 0),
    pmMask: 0,
    kotdOffLeft: Math.floor(target.offensiveKnowledgeOfTheDamned ?? 0),
    kotdDefLeft: Math.floor(target.defensiveKnowledgeOfTheDamned ?? 0),
    attackerFocusLeft,
    sustained: false,
  };
}

function resolveBucketNext(bucket: RowQueryBucket, targetIndex: number, targets: SequenceTarget[]): FocusTreeQueryState | null {
  if (bucket.next) return withTargetIndex(bucket.next, targetIndex);
  if (!bucket.destroyedAt) return null;
  const nextTargetIndex = targetIndex + 1;
  if (nextTargetIndex >= targets.length) return null;
  return buildFreshTargetState(nextTargetIndex, targets[nextTargetIndex], bucket.destroyedAt, bucket.destroyedAt.attackerFocusLeft);
}

/**
 * The interactive Focus decision tree's own top-level entry point: translates one
 * `queryFocusTreeNode` result (single-target.ts) for `state.targetIndex`'s own engine into its
 * multi-target equivalent, redirecting a `'destroyed'` bucket into the next target (if any) and
 * turning `{kind: 'endOfRows'}` into a plain terminal node - see this module's own doc comment.
 * `getEngine` is expected to lazily build-and-cache one `SequenceEngine` per target index actually
 * visited (see `buildSequenceEngine`, single-target.ts) - building every target's engine up front
 * would waste the same "only build what's actually reached" property `getValueTableAt` itself relies
 * on. `cache` is the same per-session point-query cache `queryFocusTreeNode` itself expects reused
 * across calls - see its own doc comment.
 */
export function queryFocusTree(
  getEngine: (targetIndex: number) => SequenceEngine,
  attacks: SequencedAttack[],
  targets: SequenceTarget[],
  state: FocusTreeQueryState,
  cache: Map<string, RowQueryResult> = new Map()
): FocusTreeNode {
  const engine = getEngine(state.targetIndex);
  const raw = queryFocusTreeNode(engine, attacks, state, cache);
  const targetIndex = state.targetIndex;

  switch (raw.kind) {
    case 'endOfRows':
      return { kind: 'terminal', destroyed: false };
    case 'roll':
      return {
        kind: 'roll',
        targetIndex,
        row: raw.row,
        attackerIndex: raw.attackerIndex,
        weaponLabel: raw.weaponLabel,
        weaponType: raw.weaponType,
        hasFocus: raw.hasFocus,
        boostAttackRoll: raw.boostAttackRoll,
        missChance: raw.missChance,
        missNext: withTargetIndex(raw.missNext, targetIndex),
        hitBranches: raw.hitBranches.map((branch) => ({
          flavor: branch.flavor,
          probability: branch.probability,
          boostDamageRoll: branch.boostDamageRoll,
          buckets: branch.buckets.map((bucket) => ({
            boxesRange: bucket.boxesRange,
            probability: bucket.probability,
            next: resolveBucketNext(bucket, targetIndex, targets),
          })),
        })),
      };
    case 'rofRoll':
      return {
        kind: 'rofRoll',
        targetIndex,
        row: raw.row,
        attackerIndex: raw.attackerIndex,
        weaponLabel: raw.weaponLabel,
        weaponType: raw.weaponType,
        branches: raw.branches.map((branch) => ({ count: branch.count, probability: branch.probability, next: withTargetIndex(branch.next, targetIndex) })),
      };
    case 'buyDecision':
      return {
        kind: 'buyDecision',
        targetIndex,
        attackerIndex: raw.attackerIndex,
        focusLeft: raw.focusLeft,
        recommendation: raw.recommendation,
        next: withTargetIndex(raw.next, targetIndex),
      };
    case 'priorOutcomeSplit':
      return {
        kind: 'priorOutcomeSplit',
        buckets: raw.buckets.map((bucket) => ({
          boxesRange: bucket.boxesRange,
          probability: bucket.probability,
          next: resolveBucketNext(bucket, targetIndex, targets),
        })),
      };
    case 'destroyed': {
      // Reuses the SAME redirect logic a `destroyedAt`-carrying bucket already gets (see
      // `resolveBucketNext`) - a non-Focus prefix's own certain destruction is no different from any
      // other roll's own destroyed outcome once it's known, just discovered one layer up.
      const next = resolveBucketNext({ boxesRange: 'destroyed', probability: 1, next: null, destroyedAt: raw.destroyedAt }, targetIndex, targets);
      if (next) return { kind: 'targetTransition', fromTargetIndex: targetIndex, toTargetIndex: next.targetIndex, next };
      return { kind: 'terminal', destroyed: true };
    }
  }
}
