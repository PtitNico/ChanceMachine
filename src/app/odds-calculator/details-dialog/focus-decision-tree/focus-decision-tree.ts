import { ChangeDetectionStrategy, Component, OnDestroy, computed, effect, inject, input, signal, untracked } from '@angular/core';
import { TYPE_EMOJI } from '../../../engine/attack-model';
import { FocusTreeEngine } from '../../../engine/focus-tree-engine';
import { FocusTreeNode, FocusTreeQueryState, SequencedAttack, SequenceTarget } from '../../../engine/sequence';
import { pct } from '../../format.util';

/**
 * The interactive Focus decision tree - a clickable walkthrough of the true-optimal Attacker Focus
 * policy, rendered below the existing "Focus strategy" summary in `DetailsDialog` (untouched by
 * this component). Where that summary compresses the WHOLE policy into a few sentences, this lets
 * the player step through it roll by roll: click "hit"/"miss" (or a Rate of Fire shot count, or a
 * damage-outcome bucket), see the recommendation at the resulting state, and go "Back" to try a
 * different branch.
 *
 * One tree covers the WHOLE configured sequence - every attacker's own rows, in the order they're
 * configured, across however many targets Attacker Focus reaches (Focus is one shared pool for the
 * whole sequence, not reset per attacker or per target) - never one tree per attacker: a roll node
 * simply has no boost recommendation to show (`hasFocus: false`) when its own row's attacker has no
 * Focus configured, but still needs to be walked through since it affects the SAME shared boxes/
 * debuff state every later roll (Focus-enabled or not) depends on.
 *
 * All the actual decision logic lives in `sequence/single-target.ts` (`queryFocusTreeNode`) and
 * `sequence/focus-tree.ts` (`queryFocusTree`, the cross-target layer) - this component only ever
 * renders whatever `FocusTreeEngine` (a dedicated Worker, kept alive across clicks - see its own doc
 * comment) hands back, and tracks which state each click should query next.
 */
@Component({
  selector: 'app-focus-decision-tree',
  standalone: true,
  templateUrl: './focus-decision-tree.html',
  styleUrls: ['./focus-decision-tree.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FocusDecisionTree implements OnDestroy {
  readonly attacks = input.required<SequencedAttack[]>();
  readonly targets = input.required<SequenceTarget[]>();
  readonly targetNames = input.required<string[]>();
  /** Display name per attacker index - see `OddsCalculator.attackerNames`'s own doc comment. */
  readonly attackerNames = input.required<string[]>();

  private readonly engine = inject(FocusTreeEngine);

  /** Stack of previously-shown nodes, most recent last - `back()` pops straight back to the
   *  ALREADY-FETCHED node rather than re-querying it, since nothing about a past node ever changes. */
  private readonly history = signal<FocusTreeNode[]>([]);
  protected readonly node = signal<FocusTreeNode | null>(null);
  protected readonly loading = signal(false);
  protected readonly errorMessage = signal<string | null>(null);
  /** Which hit/crit flavor's own damage-outcome buckets are currently expanded, if any - a roll
   *  node's own local UI state, reset every time a new node loads (see `loadNode`). Both flavors'
   *  buckets are already present in the SAME already-fetched node (see `RowQueryHitBranch`), so
   *  expanding one is a plain local toggle, not a new query. */
  protected readonly expandedFlavor = signal<'hit' | 'crit' | null>(null);
  protected readonly canGoBack = computed(() => this.history().length > 0);

  protected readonly typeEmoji = TYPE_EMOJI;
  protected readonly pct = pct;

  constructor() {
    // Re-opens (or, for an unchanged config, cheaply no-ops - see FocusTreeEngine.open's own doc
    // comment) the dedicated worker whenever the sequence itself changes, and resets the tree back
    // to its own root - a stale path through a NOW-DIFFERENT sequence would be actively misleading,
    // not just outdated.
    effect(() => {
      const attacks = this.attacks();
      const targets = this.targets();
      untracked(() => {
        this.history.set([]);
        this.node.set(null);
        this.expandedFlavor.set(null);
        this.errorMessage.set(null);
        if (targets.length > 0) this.engine.open(attacks, targets);
      });
    });

    // Loads the true root the moment the worker's own `'init'` finishes and no node is showing yet
    // (a fresh `open()`, or the very first render) - guarded by `history().length === 0 && !node()`
    // so this never re-fires once the player has actually started navigating.
    effect(() => {
      const ready = this.engine.ready();
      const rootState = this.engine.rootState();
      if (ready && rootState && this.history().length === 0 && !this.node() && !this.loading()) {
        untracked(() => void this.loadNode(rootState, false));
      }
    });
  }

  ngOnDestroy(): void {
    this.engine.dispose();
  }

  private async loadNode(state: FocusTreeQueryState, pushCurrentToHistory: boolean): Promise<void> {
    const current = this.node();
    this.loading.set(true);
    this.errorMessage.set(null);
    try {
      const result = await this.engine.queryNode(state);
      if (pushCurrentToHistory && current) this.history.update((h) => [...h, current]);
      this.node.set(result);
      this.expandedFlavor.set(null);
    } catch (err) {
      this.errorMessage.set(err instanceof Error ? err.message : String(err));
    } finally {
      this.loading.set(false);
    }
  }

  /** Handles every clickable "go to this state" spot in the template (`missNext`, a bucket's own
   *  `next`, a Rate of Fire branch, a buy decision's `next`) - `null` is `RowQueryBucket`'s own
   *  "destroyed, and no later target to hand off to" case (`focus-tree.ts`'s `resolveBucketNext`):
   *  already a fully known dead end, so it's shown directly with no query at all. */
  protected selectBranch(next: FocusTreeQueryState | null): void {
    if (this.loading()) return;
    if (next === null) {
      const current = this.node();
      if (current) this.history.update((h) => [...h, current]);
      this.node.set({ kind: 'terminal', destroyed: true });
      this.expandedFlavor.set(null);
      return;
    }
    void this.loadNode(next, true);
  }

  protected back(): void {
    if (this.loading()) return;
    const h = this.history();
    if (h.length === 0) return;
    this.node.set(h[h.length - 1]);
    this.history.set(h.slice(0, -1));
    this.expandedFlavor.set(null);
  }

  protected toggleFlavor(flavor: 'hit' | 'crit'): void {
    this.expandedFlavor.update((current) => (current === flavor ? null : flavor));
  }

  protected attackerName(attackerIndex: number): string {
    return this.attackerNames()[attackerIndex] ?? `Attacker ${attackerIndex + 1}`;
  }

  protected targetName(targetIndex: number): string {
    return this.targetNames()[targetIndex] ?? `Target ${targetIndex + 1}`;
  }
}
