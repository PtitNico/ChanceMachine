import {
  AppliedOutcome,
  AttackProfile,
  AttackType,
  TYPE_EMOJI,
  applyProfile,
  boostedDamageMap,
  buildAttackProfile,
  splitAttackDamageByAverage,
} from '../attack-model';
import { DEF_FLOOR, MAX_PM_ATTACKERS, MAX_RESOURCE_POINTS, MAX_SCAPEGOATS, MAX_SHRED_DEPTH } from './constants';
import {
  DebuffState,
  INITIAL_DEBUFFS,
  applyStatEffectsForOutcome,
  debuffKey,
  effectiveDef,
  isKnockedDownOrStationary,
  isStationary,
} from './debuff-state';
import {
  ExtendedValueLookup,
  HealingRules,
  PmPopulation,
  ResourceBranch,
  ToughRules,
  ValueLookup,
  bestAction,
  isBetterForAttacker,
  isBetterScore,
  outcomeScore,
} from './resource-branches';
import { ValueTable, buildValueTable, readValueTable } from './value-table';
import {
  FocusStrategyEntry,
  FocusStrategyItem,
  FocusWeaponTally,
  RowInjection,
  SequencedAttack,
  SequenceOptions,
  SequenceResult,
  SequenceShotResult,
  SequenceStepResult,
  SequenceTarget,
} from './types';

/** The probability distribution over how many total shots actually fire: `attackCount`'s
 *  guaranteed base (defaults to 1), plus - for a `rof`-equipped RANGED attack - EXTRA shots
 *  decided ONCE, via a single die roll, before any of THIS attack's own dice are thrown (see the
 *  module doc comment's "Rate of Fire" section). Melee/arcane, or `rof` unset/'-', always fires
 *  exactly `attackCount` shots (no extra roll). */
function rofOutcomes(atk: SequencedAttack): { count: number; probability: number }[] {
  const base = atk.attackCount ?? 1;
  if (atk.type !== 'ranged' || !atk.rof || atk.rof === '-') {
    return [{ count: base, probability: 1 }];
  }
  if (atk.rof === 'd3') {
    return [1, 2, 3].map((extra) => ({ count: base + extra, probability: 1 / 3 }));
  }
  // '2d3': sum of two independent d3 rolls, faces 1-3 each equally likely, added to base.
  const dist = new Map<number, number>();
  for (let a = 1; a <= 3; a++) {
    for (let b = 1; b <= 3; b++) {
      dist.set(base + a + b, (dist.get(base + a + b) ?? 0) + 1 / 9);
    }
  }
  return [...dist.entries()].sort(([a], [b]) => a - b).map(([count, probability]) => ({ count, probability }));
}

/** Builds a one-shot "boosted view" of `atk` for the SINGLE genuine first attack of a Charge/
 *  Cavalry-Charge-eligible row (see `SequencedAttack.chargeAttackBoost`/`chargeDamageBoost`) -
 *  callers use this ONLY at the two points in this file where that first shot is genuinely about
 *  to resolve (`buildShotsValue`'s `shotsValue` and `resolveRofAttackForward`'s `resolveVolley`),
 *  never for a later shot of the same row, a Focus-bought extra attack with this weapon, or a
 *  Critical-Shred bonus attack chained off it (a Shred bonus attack is a new, separate attack, per
 *  a user report - `attackChainValue`/`resolveAttackChainForward`/`resolveOneOutcome` all thread a
 *  SEPARATE `baseAtk` parameter, always the row's true never-boosted attack, purely for their own
 *  Shred-recursion call sites, precisely so this function is never reachable from one).
 *
 *  Reuses the EXISTING `boostedAttack`/`boostedDamage` fields (rather than inventing a parallel
 *  mechanism) so every place that already treats those as "already boosted, don't also spend Focus
 *  on it" (`chooseAttackerAttackBoost`, `resolveAttackerDamageBoostChoice`) does the right thing
 *  here for free - no other function needs to change. Doesn't stack with an already-Boosted weapon
 *  (`atk.boostedAttack`/`boostedDamage` already true from the toggle) - a roll can only ever be
 *  boosted once, so charge's own contribution is skipped when the toggle already covers every
 *  shot including this one. */
function withChargeBoost(atk: SequencedAttack): SequencedAttack {
  const addAttack = !!atk.chargeAttackBoost && !atk.boostedAttack;
  const addDamage = !!atk.chargeDamageBoost && !atk.boostedDamage;
  if (!addAttack && !addDamage) return atk;
  return {
    ...atk,
    boostedAttack: atk.boostedAttack || addAttack,
    boostedDamage: atk.boostedDamage || addDamage,
    modifiers: addAttack ? { ...atk.modifiers, boostDice: (atk.modifiers?.boostDice ?? 0) + 1 } : atk.modifiers,
    damageModifiers: addDamage ? { ...atk.damageModifiers, boostDice: (atk.damageModifiers?.boostDice ?? 0) + 1 } : atk.damageModifiers,
  };
}

/** Is THIS ONE ROW (regardless of ROF shot count or Critical Shred depth - both deliberately
 *  treated as "one roll opportunity", see the module doc comment's Knowledge of the Damned
 *  section) guaranteed to auto-hit given `debuffState`? Pure/no-lookahead: only static per-attack
 *  fields (`forceAutoHit`/`type`) plus whether `debuffState` is currently immobilizing - Knocked
 *  Down/Stationary never clears once inflicted, so this is safe to evaluate for ANY row (not just
 *  `k` itself) using the state as of THIS point. */
function rowIsAutoHitGuaranteed(atk: SequencedAttack, debuffState: DebuffState): boolean {
  return !!atk.forceAutoHit || (isKnockedDownOrStationary(debuffState) && atk.type === 'melee');
}

/** Everything `computeSequenceOdds` computes ONCE, up front, from `attacks`/`target`, that every
 *  hoisted helper below needs read-only access to - built once per call and threaded through as
 *  the first parameter of each, instead of 15+ individual near-identical bonus/buff values (an easy
 *  place to silently transpose two args) or relying on closure capture (which stops each helper
 *  from being independently readable/navigable). `profileCache` is the one genuinely MUTABLE field -
 *  shared, and intentionally mutated in place by `profileFor`, exactly as it was as a closure
 *  variable before this was pulled out into its own object. */
interface SequenceContext {
  attacks: SequencedAttack[];
  n: number;
  initialBoxes: number;
  toughRules: ToughRules;
  healingRules: HealingRules;
  rowActive: boolean[];
  baseDef: number;
  baseArm: number;
  defBonus: number;
  defBonusPostDispel: number;
  spellArmBonus: number;
  spellArmBonusPostDispel: number;
  nonSpellDefBonus: number;
  nonSpellDefBonusPostDispel: number;
  nonSpellArmBonus: number;
  nonSpellArmBonusPostDispel: number;
  shieldArmBonus: number;
  unyielding: boolean;
  unyieldingPostDispel: boolean;
  carapace: boolean;
  carapacePostDispel: boolean;
  pmBitOf: Map<number, number>;
  pmAttackIndicesByAttacker: Map<number, number[]>;
  /** Attacker Focus's own slot-index map (attackerIndex -> position in the `attackerFocusLeft`
   *  vector threaded everywhere below) - mirrors `pmBitOf`, but a slot INDEX rather than a bitmask
   *  bit, since each attacker's own Focus is a 0-10 count, not a single spent/unspent flag. */
  focusIndexOf: Map<number, number>;
  /** Reload's own slot-index map (weapon ROW index -> position in the SAME `attackerFocusLeft`
   *  vector `focusIndexOf` indexes into) - same idea as `focusIndexOf`, but keyed by weapon row
   *  (each ranged weapon's own Reload cap is independent, unlike Focus which is one pool per
   *  ATTACKER) and only for ranged rows with a FINITE reload of 1 or 2 - `Infinity` gets no slot
   *  at all (unlimited buying, exactly like melee). Slots are allocated right after every Focus
   *  slot (see the ctx-construction site in `computeSequenceOdds`), so wherever
   *  `attackerFocusLeft` is actually built its full length is `focusIndexOf.size +
   *  reloadIndexOf.size`. Folding Reload into the SAME vector Focus already uses (rather than
   *  threading a second parallel one through every function that touches `attackerFocusLeft`) is
   *  safe because every one of those functions already treats the vector as opaque - sliced,
   *  joined into a cache key, or carried straight through - never indexed except through
   *  `focusIndexOf`/`reloadIndexOf` at the handful of call sites that actually gate or spend a
   *  specific slot (`buildBoughtAttacksValue`/`resolveBoughtAttacksForward`). */
  reloadIndexOf: Map<number, number>;
  /** Every attack index (in `attacks`, in order) belonging to a given attacker - UNCONDITIONAL
   *  (every attacker, not just Focus-enabled ones), unlike `pmAttackIndicesByAttacker`. Needed by
   *  the bought-attacks feature to find an attacker's own candidate melee weapons and to detect
   *  "this attacker's own last configured row" regardless of Puppet Master - see
   *  `isLastAttackOfAttackerForFocus`. Deliberately a separate map: `pmAttackIndicesByAttacker` is
   *  PM-gated and `isAutoHitGuaranteedForRest` relies on that gating, so it can't be repurposed here. */
  attackIndicesByAttacker: Map<number, number[]>;
  profileCache: Map<string, AttackProfile>;
  /** Records the true-optimal Focus policy's own actual decisions during the FORWARD replay only
   *  (never during backward-pass scoring, which evaluates many hypothetical states no real branch
   *  ever reaches) - `undefined` whenever no attacker has Focus active, a verified no-op. Powers
   *  the Focus strategy summary text (see `summarizeFocusPolicy`) - the mutable counterpart to
   *  `profileCache` above. */
  focusPolicyLog?: FocusPolicyLog;
  /** See `SequenceOptions.attackerFocusDownstreamValue`'s own doc comment - threaded straight
   *  through from `options`. */
  attackerFocusDownstreamValue?: (row: number, shotsRemaining: number, attackerFocusLeft: number[]) => number;
}

/** One (attacker, "situation", weapon) bucket's own weighted tally of which Attacker Focus action
 *  the true-optimal policy actually took, accumulated across the whole forward replay - "situation"
 *  is deliberately coarse (`healthy` vs `debuffed`, see `situationOf`) rather than a full state
 *  fingerprint, so the resulting text stays a short, readable summary instead of one line per
 *  reachable state. The weapon dimension exists so the summary can say WHICH weapon a boost/buy
 *  applies to (see `FocusWeaponTally`) - `hold` means Focus was available but nothing was spent on
 *  that particular decision point (a genuine, common outcome - not every roll is worth boosting). */
interface FocusPolicyTally {
  weaponType: AttackType;
  boostAttackMass: number;
  boostAttackMassBought: number;
  boostDamageMass: number;
  boostDamageMassBought: number;
  buyMass: number;
}

interface FocusPolicyLog {
  byAttackerAndSituation: Map<number, Map<'healthy' | 'debuffed', Map<string, FocusPolicyTally>>>;
  /** Which SPECIFIC debuff(s) actually put this attacker's own decisions into the `'debuffed'`
   *  bucket, accumulated across every recorded decision point - see `debuffCausesOf`. Lets
   *  `summarizeFocusStrategy` label its branch condition with the real debuff that happened
   *  ("If Knocked Down:") instead of the coarse "Knocked Down or Stationary" umbrella every time,
   *  reserving that umbrella phrasing for the (rarer) case where BOTH are genuinely reachable
   *  causes for the same attacker/target. */
  debuffCausesByAttacker: Map<number, Set<'knockedDown' | 'stationary'>>;
}

/** Coarse "is the target already debuffed in some attack-relevant way" signal for
 *  `FocusPolicyLog`'s own bucketing - Knocked Down/Stationary specifically, since those are the
 *  two conditions that most directly change an attack's own odds (auto-hit for melee), matching
 *  the kind of branch point the user's own example ("boost attack rolls until Knocked Down, then
 *  boost damage rolls") describes. */
function situationOf(debuffState: DebuffState): 'healthy' | 'debuffed' {
  return isKnockedDownOrStationary(debuffState) ? 'debuffed' : 'healthy';
}

/** Which of `situationOf`'s two "debuffed" triggers actually apply to `debuffState` - a target can
 *  in principle be BOTH Knocked Down and Stationary (e.g. also Ice Cage-stacked) at once, so this
 *  returns every cause that applies, not just one. See `FocusPolicyLog.debuffCausesByAttacker`. */
function debuffCausesOf(debuffState: DebuffState): ('knockedDown' | 'stationary')[] {
  const causes: ('knockedDown' | 'stationary')[] = [];
  if (debuffState.knockedDown) causes.push('knockedDown');
  if (isStationary(debuffState)) causes.push('stationary');
  return causes;
}

/** `weaponLabel` is the display label of the weapon this recording applies to - the row whose OWN
 *  roll is being decided for `boostAttack`/`boostDamage`, or the weapon actually fired for `buy`
 *  (see `FocusWeaponTally`'s own doc comment for why those can differ). `weaponType` is that same
 *  weapon's own `AttackType`, recorded once per weapon (redundant on repeat calls for the same
 *  weapon, but harmless - a weapon's type never changes mid-sequence). `bought` is only meaningful
 *  for `boostAttack`/`boostDamage` - whether this roll belongs to a configured attack or one bought
 *  with leftover Focus (see `resolveAttackChainForward`'s own `isBoughtAttack` param); a `buy`
 *  decision is inherently a "bought" concept already, so `bought` is ignored for it. */
function recordFocusPolicy(
  ctx: SequenceContext,
  attackerIndex: number,
  debuffState: DebuffState,
  action: 'boostAttack' | 'boostDamage' | 'buy',
  bought: boolean,
  mass: number,
  weaponLabel: string,
  weaponType: AttackType
): void {
  if (!ctx.focusPolicyLog || mass <= 0) return;
  const situation = situationOf(debuffState);
  if (situation === 'debuffed') {
    let causes = ctx.focusPolicyLog.debuffCausesByAttacker.get(attackerIndex);
    if (!causes) {
      causes = new Set();
      ctx.focusPolicyLog.debuffCausesByAttacker.set(attackerIndex, causes);
    }
    for (const cause of debuffCausesOf(debuffState)) causes.add(cause);
  }
  let byAttacker = ctx.focusPolicyLog.byAttackerAndSituation.get(attackerIndex);
  if (!byAttacker) {
    byAttacker = new Map();
    ctx.focusPolicyLog.byAttackerAndSituation.set(attackerIndex, byAttacker);
  }
  let byWeapon = byAttacker.get(situation);
  if (!byWeapon) {
    byWeapon = new Map();
    byAttacker.set(situation, byWeapon);
  }
  const tally = byWeapon.get(weaponLabel) ?? {
    weaponType,
    boostAttackMass: 0,
    boostAttackMassBought: 0,
    boostDamageMass: 0,
    boostDamageMassBought: 0,
    buyMass: 0,
  };
  const field: keyof Omit<FocusPolicyTally, 'weaponType'> =
    action === 'boostAttack' ? (bought ? 'boostAttackMassBought' : 'boostAttackMass')
    : action === 'boostDamage' ? (bought ? 'boostDamageMassBought' : 'boostDamageMass')
    : 'buyMass';
  tally[field] += mass;
  byWeapon.set(weaponLabel, tally);
}

/** Is `k` this attacker's own LAST attack in the sequence? Purely static (no debuff-state or
 *  randomness involved) - see the module doc comment's Puppet Master section. */
function isLastAttackOfAttacker(ctx: SequenceContext, k: number, atk: SequencedAttack): boolean {
  const list = ctx.pmAttackIndicesByAttacker.get(atk.attackerIndex ?? -1);
  return !!list && list[list.length - 1] === k;
}

/** Is `k` this attacker's own last CONFIGURED attack - the boundary after which a bought attack
 *  (see `buildBoughtAttacksValue`) can fire? Same idea as `isLastAttackOfAttacker`, but built on
 *  the UNCONDITIONAL `attackIndicesByAttacker` (every attacker, not just Puppet-Master-active
 *  ones) - deliberately a separate function, not a reuse of the PM one, since PM's own gating is
 *  load-bearing for `isAutoHitGuaranteedForRest` and must not be widened. */
function isLastAttackOfAttackerForFocus(ctx: SequenceContext, k: number, atk: SequencedAttack): boolean {
  const list = ctx.attackIndicesByAttacker.get(atk.attackerIndex ?? -1);
  return !!list && list[list.length - 1] === k;
}

/** This row's own slot in the `attackerFocusLeft` vector, or `undefined` if its attacker has no
 *  Focus active at all - the single check every Attacker Focus decision point gates on first. */
function focusSlotOf(ctx: SequenceContext, atk: SequencedAttack): number | undefined {
  return ctx.focusIndexOf.get(atk.attackerIndex ?? -1);
}

/** Every distinct attacker index with Focus active (`attackerFocus > 0` on at least one of their
 *  own rows), in first-seen order - the attacker-side counterpart to the Reload weapon scan in
 *  `computeSequenceOdds`'s own ctx-construction block. Exported (rather than inlined there, as it
 *  used to be) so `computeMultiTargetSequenceOdds` can independently compute the exact same list -
 *  it needs to know where the Focus slice of the shared `attackerFocusLeft` vector ends and the
 *  Reload slice begins, see that module's `hasSpendableFocus`. */
export function focusAttackerIndicesOf(attacks: SequencedAttack[]): number[] {
  return [...new Set(attacks.filter((a) => (a.attackerFocus ?? 0) > 0).map((a) => a.attackerIndex ?? 0))];
}

/** Rough estimated "reachable (Map-keyed-state x boxes) combination count" for one target's own
 *  computation against `attacks` - see `MAX_SEQUENCE_COMPLEXITY`'s own doc comment (constants.ts)
 *  for the full reasoning and calibration history. Exported (rather than kept as a local inside
 *  `computeSequenceOdds`, as it used to be) so `OddsEngine` can compute it on the MAIN thread,
 *  synchronously, before ever dispatching to the Worker - a cheap O(1) multiplication, unlike the
 *  actual computation it's estimating the cost of. This is purely advisory now: nothing in the
 *  engine itself rejects a high estimate (a hard cap here was tried and explicitly rejected - a
 *  player's own device may well be able to afford far more than this estimate's absolute number
 *  suggests, and there's no way to know that in advance). `OddsEngine`/`ResultsPanel` use it only to
 *  show a "this might take a long time" hint alongside the "Calculating" indicator, leaving the
 *  actual go/no-go call (wait it out, Cancel, or change the inputs) to the player. */
export function estimateSequenceComplexity(attacks: SequencedAttack[], target: SequenceTarget): number {
  const boxes = target.boxes;
  const focus = Math.floor(target.focusPoints ?? 0);
  const fury = Math.floor(target.furyPoints ?? 0);
  const shieldGuards = Math.floor(target.shieldGuards ?? 0);
  const scapegoats = Math.floor(target.scapegoats ?? 0);
  const kotdOff = Math.floor(target.offensiveKnowledgeOfTheDamned ?? 0);
  const kotdDef = Math.floor(target.defensiveKnowledgeOfTheDamned ?? 0);
  const pmAttackerCount = new Set(attacks.filter((a) => a.hasPuppetMaster).map((a) => a.attackerIndex ?? 0)).size;
  const focusProduct = focusAttackerIndicesOf(attacks).reduce((product, idx) => {
    const attackerFocus = Math.floor(attacks.find((a) => (a.attackerIndex ?? 0) === idx)?.attackerFocus ?? 0);
    return product * (attackerFocus + 1);
  }, 1);
  const reloadProduct = attacks
    .filter((a) => a.type === 'ranged' && Number.isFinite(a.reload) && (a.reload ?? 0) > 0)
    .reduce((product, a) => product * ((a.reload ?? 0) + 1), 1);

  return (
    (boxes + 1) *
    (focus + 1) *
    (fury + 1) *
    (shieldGuards + 1) *
    (scapegoats + 1) *
    (kotdOff + 1) *
    (kotdDef + 1) *
    2 ** pmAttackerCount *
    focusProduct *
    reloadProduct
  );
}

/** Is it ALREADY clear, given `debuffState` as of entering attack `k`, that every one of this
 *  attacker's own attacks from `k` onward (inclusive) is guaranteed to auto-hit? See the module
 *  doc comment's Knowledge of the Damned section. */
function isAutoHitGuaranteedForRest(ctx: SequenceContext, k: number, atk: SequencedAttack, debuffState: DebuffState): boolean {
  const list = ctx.pmAttackIndicesByAttacker.get(atk.attackerIndex ?? -1) ?? [];
  return list.filter((j) => j >= k).every((j) => rowIsAutoHitGuaranteed(ctx.attacks[j], debuffState));
}

/** Count of rolls, system-wide across EVERY attacker, that could still miss - from `k`'s own
 *  remaining shots (`shotsRemainingThisRow`, already exactly known once inside this row's own ROF
 *  volley - see the module doc comment's Rate of Fire section) through the end of the sequence.
 *  This is the "reserve" Offensive Knowledge of the Damned's damage-roll check needs, generalizing
 *  Puppet Master's own single-token "is there anything left to miss" rule to N pooled charges. A
 *  LATER row's own ROF shot count isn't decided yet at decision time `k`, so its worst case
 *  (`maxShots`) is used - a safe upper bound, never an under-count. A Critical-Shred-active row is
 *  deliberately NOT expanded into multiple units, matching `isAutoHitGuaranteedForRest`'s own
 *  row-level treatment exactly. Pure/no-lookahead, same reasoning as `isAutoHitGuaranteedForRest`. */
function remainingMissableRollCount(ctx: SequenceContext, k: number, debuffState: DebuffState, shotsRemainingThisRow: number): number {
  const thisRow = rowIsAutoHitGuaranteed(ctx.attacks[k], debuffState) ? 0 : shotsRemainingThisRow;
  const laterRows = ctx.attacks.slice(k + 1).reduce((sum, row) => {
    if (rowIsAutoHitGuaranteed(row, debuffState)) return sum;
    const maxShots = Math.max(...rofOutcomes(row).map((o) => o.count));
    return sum + maxShots;
  }, 0);
  return thisRow + laterRows;
}

/** The "reserve rule": safe to spend an Offensive Knowledge of the Damned charge on a
 *  below-average damage roll only when enough charges would remain AFTERWARD to cover every
 *  remaining roll that could still miss - see the module doc comment. Collapses exactly onto
 *  Puppet Master's own "isAutoHitGuaranteedForRest OR isLastAttackOfAttacker" rule when
 *  `kotdOffLeft` is 1 (the only way `kotdOffLeft - 1 >= 0` remaining-count can hold is when that
 *  count is itself 0, i.e. nothing left to miss - exactly Puppet Master's condition). */
function damageRerollEligibleForOffKotd(
  ctx: SequenceContext,
  kotdOffLeft: number,
  k: number,
  debuffState: DebuffState,
  shotsRemainingThisRow: number
): boolean {
  return kotdOffLeft > 0 && kotdOffLeft - 1 >= remainingMissableRollCount(ctx, k, debuffState, shotsRemainingThisRow);
}

/** The (usesAutoHit, def, arm) triple a given attack resolves against at this point in the
 *  sequence - shared by `profileFor` and `damageCheckPopulations` below (via `arm`), so Puppet
 *  Master's own damage-roll check resolves against the exact same target context `profileFor`
 *  already does. */
function contextFor(ctx: SequenceContext, atk: SequencedAttack, debuffState: DebuffState, sustained: boolean): { usesAutoHit: boolean; def: number; arm: number } {
  const immobilized = isKnockedDownOrStationary(debuffState);
  const usesAutoHit = !!atk.forceAutoHit || sustained || (atk.type === 'melee' && immobilized);
  // Blessed drops only the SPELL-flagged Stat-type bonus (DEF and ARM); the non-spell counterpart
  // (a feat, a non-spell aura) is never Blessed-ignorable. Dispel drops whichever half of each is
  // currently flagged Dispellable, regardless of spell/non-spell. Both can apply at once.
  const activeStatDefBonus =
    (atk.blessed ? 0 : debuffState.dispelled ? ctx.defBonusPostDispel : ctx.defBonus) +
    (debuffState.dispelled ? ctx.nonSpellDefBonusPostDispel : ctx.nonSpellDefBonus);
  const activeStatArmBonus =
    (atk.blessed ? 0 : debuffState.dispelled ? ctx.spellArmBonusPostDispel : ctx.spellArmBonus) +
    (debuffState.dispelled ? ctx.nonSpellArmBonusPostDispel : ctx.nonSpellArmBonus);
  // Chain Weapon drops Shield's ARM bonus specifically, regardless of Dispel (a spell-granted
  // Shield isn't reachable from the current UI, so Dispel never needs to touch this component).
  const activeShieldArm = atk.chainWeapon ? 0 : ctx.shieldArmBonus;
  const def = effectiveDef(ctx.baseDef, debuffState) + activeStatDefBonus;
  // Unyielding/Carapace only apply against their specific attack type, so - unlike Shield and
  // spell bonuses - they're resolved per attack here rather than folded into a flat bonus. Once
  // Dispel has fired, fall back to whichever half of each pair matches (see `SequenceTarget`).
  const activeUnyielding = debuffState.dispelled ? ctx.unyieldingPostDispel : ctx.unyielding;
  const activeCarapace = debuffState.dispelled ? ctx.carapacePostDispel : ctx.carapace;
  const conditionalArmBonus =
    (activeUnyielding && atk.type === 'melee' ? 2 : 0) + (activeCarapace && atk.type === 'ranged' ? 4 : 0);
  const arm = ctx.baseArm - debuffState.armPenalty + activeShieldArm + activeStatArmBonus + conditionalArmBonus;
  return { usesAutoHit, def, arm };
}

/** `attackBoosted` (default `false`) rebuilds this roll's own attack dice pool with one extra die
 *  (`boostDice + 1`) - Attacker Focus's boost-attack-roll spend, see `resolveAttackerAttackBoostChoice`.
 *  It must be part of the cache key: omitting it would silently hand a caller asking for the
 *  boosted profile the cached UNBOOSTED one (or vice versa) the second time this exact
 *  (k, context) combination is seen - the sharpest correctness trap in the whole Attacker Focus
 *  feature, since nothing else about the call site would look wrong. `atk.boostedAttack`/
 *  `boostedDamage` are ALSO part of the key, for the same reason: `ctx.profileCache` is one cache
 *  shared across the WHOLE computation, not scoped per shot, and `withChargeBoost` now means the
 *  `atk` object passed in for a given `k` is no longer necessarily the SAME one on every call (the
 *  row's own genuine first shot gets a locally-boosted view, later shots of the same row don't) -
 *  without these in the key, a later, unboosted shot's query would silently hit the first shot's
 *  own cached (boosted) profile instead of building its own. */
function profileFor(ctx: SequenceContext, k: number, atk: SequencedAttack, debuffState: DebuffState, sustained: boolean, attackBoosted = false): AttackProfile {
  const { usesAutoHit, def, arm } = contextFor(ctx, atk, debuffState, sustained);
  const cacheKey = `${k}|${usesAutoHit}|${def}|${arm}|${debuffState.knockedDown}|${isStationary(debuffState)}|${attackBoosted}|${atk.boostedAttack}|${atk.boostedDamage}`;
  const cached = ctx.profileCache.get(cacheKey);
  if (cached) return cached;

  const modifiers = attackBoosted ? { ...atk.modifiers, boostDice: (atk.modifiers?.boostDice ?? 0) + 1 } : atk.modifiers;
  const profile = buildAttackProfile(
    { type: atk.type, stat: atk.stat, autoHit: usesAutoHit, modifiers },
    { pow: atk.pow, modifiers: atk.damageModifiers },
    { def, arm, baseArm: ctx.baseArm, knockedDown: debuffState.knockedDown, stationary: isStationary(debuffState) },
    atk.effects,
    usesAutoHit
  );
  ctx.profileCache.set(cacheKey, profile);
  return profile;
}

/** One sub-population arising from a below/above-average-damage-roll check - `spent: true` means
 *  this rule's reroll actually fired in this slice. Shared by every FIXED reroll rule (Puppet
 *  Master, Offensive Knowledge of the Damned) - see the module doc comment's "two profiles, not
 *  one" section: `hitMassToCheck` is THIS STAGE's own current mass (how much, and which portion,
 *  is even eligible here), while `trueOriginal` is the roll's true unconditional distribution
 *  (what a fresh reroll actually draws from) - these coincide for Puppet Master (the first stage)
 *  but diverge once Offensive Knowledge of the Damned sits downstream of it. */
interface AverageRerollPopulation {
  profile: AttackProfile;
  spent: boolean;
}

/** The two (non-crit and, if it can even happen, crit) sub-populations arising from a
 *  below-average-damage-roll check on `hitMassToCheck` - shared by every place that needs it (an
 *  auto-hit roll's only possible hit flavor is non-crit; a non-auto-hit roll's hit could be
 *  either). Each hit flavor present in `hitMassToCheck` (nonzero chance) contributes an "at/above
 *  average, stays unspent" population (properly renormalized via `normalizeMap`, with
 *  `hitNonCritChance`/`hitCritChance` correspondingly REDUCED to the true absolute mass - see
 *  `normalizeMap`'s doc comment) and, if any mass is below average, a "rerolled, now spent"
 *  population using `trueOriginal`'s own FULL damage map again (a reroll is an i.i.d. redraw from
 *  the SAME pool - see the module doc comment). */
function damageRerollPopulations(
  ctx: SequenceContext,
  atk: SequencedAttack,
  debuffState: DebuffState,
  hitMassToCheck: Pick<AttackProfile, 'hitNonCritChance' | 'hitCritChance'>,
  trueOriginal: AttackProfile,
  sustained: boolean
): AverageRerollPopulation[] {
  const { arm } = contextFor(ctx, atk, debuffState, sustained);
  const target = { arm, baseArm: ctx.baseArm, knockedDown: debuffState.knockedDown, stationary: isStationary(debuffState) };
  const damage = { pow: atk.pow, modifiers: atk.damageModifiers };
  const populations: AverageRerollPopulation[] = [];

  if (hitMassToCheck.hitNonCritChance > 0) {
    const split = splitAttackDamageByAverage(damage, atk.effects, target, 'nonCrit', 'rerollBelowAverage');
    const keptMass = hitMassToCheck.hitNonCritChance * (1 - split.rerollMass);
    if (keptMass > 0) {
      populations.push({
        profile: { missChance: 0, hitNonCritChance: keptMass, hitCritChance: 0, nonCritDamage: normalizeMap(split.kept, 1 - split.rerollMass), critDamage: new Map() },
        spent: false,
      });
    }
    if (split.rerollMass > 0) {
      populations.push({
        profile: { missChance: 0, hitNonCritChance: hitMassToCheck.hitNonCritChance * split.rerollMass, hitCritChance: 0, nonCritDamage: trueOriginal.nonCritDamage, critDamage: new Map() },
        spent: true,
      });
    }
  }
  if (hitMassToCheck.hitCritChance > 0) {
    const split = splitAttackDamageByAverage(damage, atk.effects, target, 'crit', 'rerollBelowAverage');
    const keptMass = hitMassToCheck.hitCritChance * (1 - split.rerollMass);
    if (keptMass > 0) {
      populations.push({
        profile: { missChance: 0, hitNonCritChance: 0, hitCritChance: keptMass, nonCritDamage: new Map(), critDamage: normalizeMap(split.kept, 1 - split.rerollMass) },
        spent: false,
      });
    }
    if (split.rerollMass > 0) {
      populations.push({
        profile: { missChance: 0, hitNonCritChance: 0, hitCritChance: hitMassToCheck.hitCritChance * split.rerollMass, nonCritDamage: new Map(), critDamage: trueOriginal.critDamage },
        spent: true,
      });
    }
  }
  return populations;
}

/**
 * Every sub-population that genuinely happens when resolving attack `k` (for THIS attacker),
 * given `pmMask` as it reads entering this roll - see the module doc comment's Puppet Master
 * section for the exact rule. Unlike Focus/Fury's `bestAction`, this is never a CHOICE: every
 * returned population actually occurs, in a different slice of this roll, each pre-scaled to its
 * own share of the mass entering it - the caller just sums over them like any other outcome.
 * Degenerates to `[{ profile: trueOriginal, resultingMask: pmMask }]` (today's exact
 * pre-Puppet-Master behavior) whenever this attacker has no unspent token, which is always true
 * when no attacker has Puppet Master active at all. `trueOriginal` is `profileFor(k, atk,
 * debuffState)` - computed ONCE by the caller and shared with every later stage (Offensive/
 * Defensive Knowledge of the Damned), since Puppet Master is always the FIRST stage in the
 * composition pipeline (see the module doc comment) and so is the only stage where "the mass in
 * front of me" and "what a reroll draws" ever coincide.
 */
function resolvePmSplit(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  debuffState: DebuffState,
  pmMask: number,
  trueOriginal: AttackProfile,
  sustained: boolean
): PmPopulation[] {
  const pmBit = ctx.pmBitOf.get(atk.attackerIndex ?? -1);
  const pmAvailable = pmBit !== undefined && (pmMask & pmBit) === 0;
  if (!pmAvailable) return [{ profile: trueOriginal, resultingMask: pmMask }];

  const spentMask = pmMask | pmBit;
  const { usesAutoHit } = contextFor(ctx, atk, debuffState, sustained);
  const damageCheckEligible = isAutoHitGuaranteedForRest(ctx, k, atk, debuffState) || isLastAttackOfAttacker(ctx, k, atk);
  const populations: PmPopulation[] = [];

  if (!usesAutoHit) {
    // "The first missed attack roll": the miss portion gets a full fresh redraw from the SAME
    // pool (a reroll IS an i.i.d. redraw - see the module doc comment), which is mathematically
    // identical to `trueOriginal` itself, scaled down to just its own missChance-sized share.
    if (trueOriginal.missChance > 0) {
      populations.push({
        profile: {
          missChance: trueOriginal.missChance * trueOriginal.missChance,
          hitNonCritChance: trueOriginal.missChance * trueOriginal.hitNonCritChance,
          hitCritChance: trueOriginal.missChance * trueOriginal.hitCritChance,
          nonCritDamage: trueOriginal.nonCritDamage,
          critDamage: trueOriginal.critDamage,
        },
        resultingMask: spentMask,
      });
    }
    // The hit portion stays unspent, UNLESS this roll ALSO qualifies for the damage-roll check
    // (a second chance on a hit that turned out to be this attacker's last real opportunity) -
    // see the module doc comment's point 3.
    if (damageCheckEligible) {
      for (const p of damageRerollPopulations(ctx, atk, debuffState, trueOriginal, trueOriginal, sustained)) {
        populations.push({ profile: p.profile, resultingMask: p.spent ? spentMask : pmMask });
      }
    } else if (trueOriginal.hitNonCritChance + trueOriginal.hitCritChance > 0) {
      populations.push({
        profile: { missChance: 0, hitNonCritChance: trueOriginal.hitNonCritChance, hitCritChance: trueOriginal.hitCritChance, nonCritDamage: trueOriginal.nonCritDamage, critDamage: trueOriginal.critDamage },
        resultingMask: pmMask,
      });
    }
  } else if (damageCheckEligible) {
    // Auto-hit: there's no attack roll to miss, so the only possible check is the damage roll
    // (always non-crit - an auto-hit attack can never crit, see attack-model.ts).
    for (const p of damageRerollPopulations(ctx, atk, debuffState, trueOriginal, trueOriginal, sustained)) {
      populations.push({ profile: p.profile, resultingMask: p.spent ? spentMask : pmMask });
    }
  } else {
    // Auto-hit, but not (yet) eligible for the damage check either - nothing to do at this roll,
    // the token stays reserved for a later opportunity.
    populations.push({ profile: trueOriginal, resultingMask: pmMask });
  }

  return populations;
}

/** One genuinely-occurring sub-population arising from Offensive Knowledge of the Damned's fixed
 *  rule at THIS roll - shaped like `PmPopulation` but tracking a charge COUNT (`resultingLeft`)
 *  rather than a bitmask, since Offensive Knowledge of the Damned's charges are fungible (a GLOBAL
 *  pool shared by every attacker, unlike Puppet Master's per-attacker token) - only HOW MANY
 *  charges remain matters, not which one was spent. */
interface KotdPopulation {
  profile: AttackProfile;
  resultingLeft: number;
}

/**
 * Every sub-population that genuinely happens when resolving attack `k` under Offensive Knowledge
 * of the Damned's fixed rule, given `kotdOffLeft` charges remaining entering this roll - a GLOBAL
 * pool shared by every attacker (unlike Puppet Master's per-attacker token), generalizing Puppet
 * Master's exact rule via the "reserve" eligibility check (`damageRerollEligibleForOffKotd`)
 * instead of PM's own per-attacker `isAutoHitGuaranteedForRest`/`isLastAttackOfAttacker`.
 * `inputProfile` is whatever profile the PREVIOUS stage (Puppet Master) produced for this
 * population; `trueOriginal` is always `profileFor(k, atk, debuffState)`, shared by every stage -
 * see the module doc comment's "two profiles" section. Never a CHOICE - every population returned
 * genuinely happens, pre-scaled to its own share, exactly like `resolvePmSplit`.
 */
function resolveKotdOffSplit(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  debuffState: DebuffState,
  kotdOffLeft: number,
  shotsRemainingThisRow: number,
  inputProfile: AttackProfile,
  trueOriginal: AttackProfile,
  sustained: boolean
): KotdPopulation[] {
  if (kotdOffLeft === 0) return [{ profile: inputProfile, resultingLeft: 0 }];

  const { usesAutoHit } = contextFor(ctx, atk, debuffState, sustained);
  const damageEligible = damageRerollEligibleForOffKotd(ctx, kotdOffLeft, k, debuffState, shotsRemainingThisRow);
  const populations: KotdPopulation[] = [];

  if (!usesAutoHit) {
    // Unconditional: any miss gets rerolled immediately, mirroring Puppet Master's own rule 1 -
    // never gated by the reserve check (only the DAMAGE-roll fallback needs to reserve charges).
    if (inputProfile.missChance > 0) {
      populations.push({
        profile: {
          missChance: inputProfile.missChance * trueOriginal.missChance,
          hitNonCritChance: inputProfile.missChance * trueOriginal.hitNonCritChance,
          hitCritChance: inputProfile.missChance * trueOriginal.hitCritChance,
          nonCritDamage: trueOriginal.nonCritDamage,
          critDamage: trueOriginal.critDamage,
        },
        resultingLeft: kotdOffLeft - 1,
      });
    }
    if (damageEligible) {
      for (const p of damageRerollPopulations(ctx, atk, debuffState, inputProfile, trueOriginal, sustained)) {
        populations.push({ profile: p.profile, resultingLeft: p.spent ? kotdOffLeft - 1 : kotdOffLeft });
      }
    } else if (inputProfile.hitNonCritChance + inputProfile.hitCritChance > 0) {
      populations.push({
        profile: { missChance: 0, hitNonCritChance: inputProfile.hitNonCritChance, hitCritChance: inputProfile.hitCritChance, nonCritDamage: inputProfile.nonCritDamage, critDamage: inputProfile.critDamage },
        resultingLeft: kotdOffLeft,
      });
    }
  } else if (damageEligible) {
    for (const p of damageRerollPopulations(ctx, atk, debuffState, inputProfile, trueOriginal, sustained)) {
      populations.push({ profile: p.profile, resultingLeft: p.spent ? kotdOffLeft - 1 : kotdOffLeft });
    }
  } else {
    populations.push({ profile: inputProfile, resultingLeft: kotdOffLeft });
  }

  return populations;
}

/** Nudges a raw survival-value scalar toward the attacker's favor by how much downstream value
 *  (against LATER targets in a multi-target sequence) the given leftover-Focus vector is worth,
 *  weighted by how likely this candidate is to destroy the CURRENT target (`1 - survivalValue`) -
 *  see `SequenceOptions.attackerFocusDownstreamValue`'s own doc comment. `survivalValue` is
 *  already the whole-future survival probability from this point on (everything ultimately
 *  bottoms out at `getValueTableAt[n]`'s flat `() => 1` terminal), so `1 - survivalValue` is
 *  genuinely "P(this target ends up destroyed by the end of the sequence, given this candidate)" -
 *  the right weight for how much this candidate's own leftover Focus is worth downstream.
 *  `attackerFocusLeft` is whatever remains AFTER this candidate's own spend decision - exactly the
 *  Focus level that would carry over to the next target if this candidate is the one that ends up
 *  killing this one. `downstreamRow`/`downstreamShotsRemaining` is exactly the `(row,
 *  shotsRemaining)` position the NEXT target would enter at if THIS candidate's own kill happens
 *  right here (see every call site's own comment for how that's derived) - passed straight through
 *  to `ctx.attackerFocusDownstreamValue`, which needs it to know how much of this attacker's OWN
 *  weaponry would still be unconsumed by the time a later target is reached (see
 *  `SequenceOptions.attackerFocusDownstreamValue`'s own doc comment for why that can't be
 *  collapsed away). Used ONLY to bias a comparison between candidates at Attacker-Focus decision
 *  points (never to decide the TARGET's own Focus/Fury/KotD spending, which has no cross-target
 *  meaning) - the winning candidate's ORIGINAL, unadjusted value is what actually gets
 *  returned/cached, so this bonus can never leak into `bestAction`/`resolveKotdDefChoice`'s own
 *  value tables. A verified no-op whenever `ctx.attackerFocusDownstreamValue` is unset (every
 *  single-target call, and the last target of a multi-target one). */
function withAttackerFocusValue(
  ctx: SequenceContext,
  survivalValue: number,
  downstreamRow: number,
  downstreamShotsRemaining: number,
  attackerFocusLeft: number[]
): number {
  if (!ctx.attackerFocusDownstreamValue) return survivalValue;
  return survivalValue - (1 - survivalValue) * ctx.attackerFocusDownstreamValue(downstreamRow, downstreamShotsRemaining, attackerFocusLeft);
}

/** One genuinely-occurring sub-population arising from Attacker Focus's damage-roll boost choice -
 *  see `resolveAttackerDamageBoostChoice`. Shaped like `PmPopulation`/`KotdPopulation` but tracking
 *  the WHOLE `attackerFocusLeft` vector (only this attacker's own slot ever changes). */
interface AttackerFocusDamagePopulation {
  profile: AttackProfile;
  resultingAttackerFocusLeft: number[];
}

/**
 * Attacker Focus's damage-roll boost: a per-hit-flavor CHOICE (like Defensive Knowledge of the
 * Damned's own reroll choice), not a population that always happens (like Puppet Master/Offensive
 * Knowledge of the Damned) - by the time this runs, `finalProfile` already has a fixed
 * hitNonCritChance/hitCritChance split (Defensive Knowledge of the Damned's own choice, if any, has
 * already been made - see the module doc comment's Attacker Focus section for why this stage sits
 * AFTER `resolveKotdDefChoice` rather than before it), so each flavor can rationally decide
 * differently (e.g. always worth boosting a crit's damage, rarely worth it on an already-lethal
 * non-crit). Miss mass always passes through unchanged - there's no damage roll to boost on a miss.
 * Deliberate simplification: `resolveKotdDefChoice`'s OWN candidate comparison (via `profileScore`)
 * does not look ahead through THIS choice - Defensive Knowledge of the Damned is scored as if
 * Attacker Focus didn't exist. Folding this stage into `profileScore` itself would make it
 * self-referential (profileScore -> this function -> profileScore on a smaller slice -> this
 * function again, forever) - see the module doc comment for the full reasoning. A narrow, rare-in-
 * practice gap (both effects active on the very same roll), consistent with Phase 3's similar
 * Puppet-Master/Knowledge-of-the-Damned scope cut for bought attacks.
 */
function resolveAttackerDamageBoostChoice(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  attackerFocusLeft: number[],
  finalProfile: AttackProfile,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  resultingMask: number,
  resultingOffKotdLeft: number,
  resultingDefKotdLeft: number,
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): AttackerFocusDamagePopulation[] {
  const slot = focusSlotOf(ctx, atk);
  if (slot === undefined || attackerFocusLeft[slot] === 0 || atk.boostedDamage) {
    return [{ profile: finalProfile, resultingAttackerFocusLeft: attackerFocusLeft }];
  }

  const populations: AttackerFocusDamagePopulation[] = [];
  if (finalProfile.missChance > 0) {
    populations.push({
      profile: { missChance: finalProfile.missChance, hitNonCritChance: 0, hitCritChance: 0, nonCritDamage: new Map(), critDamage: new Map() },
      resultingAttackerFocusLeft: attackerFocusLeft,
    });
  }

  const { arm } = contextFor(ctx, atk, debuffState, sustained);
  const target = { arm, baseArm: ctx.baseArm, knockedDown: debuffState.knockedDown, stationary: isStationary(debuffState) };
  const damage = { pow: atk.pow, modifiers: atk.damageModifiers };
  const boostedAttackerFocusLeft = attackerFocusLeft.slice();
  boostedAttackerFocusLeft[slot] -= 1;

  const scoreOf = (profile: AttackProfile, candidateFocusLeft: number[]) =>
    profileScore(
      ctx, profile, k, atk, baseAtk, debuffState, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
      resultingMask, resultingOffKotdLeft, resultingDefKotdLeft, candidateFocusLeft, shotsRemainingThisRow,
      sustained, depthRemaining, outerValueAt, cache, downstreamRow, downstreamShotsRemaining
    );

  (['nonCrit', 'crit'] as const).forEach((variant) => {
    const hitChance = variant === 'nonCrit' ? finalProfile.hitNonCritChance : finalProfile.hitCritChance;
    if (hitChance <= 0) return;
    const keptProfile: AttackProfile =
      variant === 'nonCrit'
        ? { missChance: 0, hitNonCritChance: hitChance, hitCritChance: 0, nonCritDamage: finalProfile.nonCritDamage, critDamage: new Map() }
        : { missChance: 0, hitNonCritChance: 0, hitCritChance: hitChance, nonCritDamage: new Map(), critDamage: finalProfile.critDamage };
    const boostedMap = boostedDamageMap(damage, atk.effects, target, variant);
    const boostedProfile: AttackProfile =
      variant === 'nonCrit' ? { ...keptProfile, nonCritDamage: boostedMap } : { ...keptProfile, critDamage: boostedMap };

    const keptScore = scoreOf(keptProfile, attackerFocusLeft);
    const boostedScore = scoreOf(boostedProfile, boostedAttackerFocusLeft);
    const adjustedKept: [number, number, number] = [
      withAttackerFocusValue(ctx, keptScore[0], downstreamRow, downstreamShotsRemaining, attackerFocusLeft), keptScore[1], keptScore[2],
    ];
    const adjustedBoosted: [number, number, number] = [
      withAttackerFocusValue(ctx, boostedScore[0], downstreamRow, downstreamShotsRemaining, boostedAttackerFocusLeft), boostedScore[1], boostedScore[2],
    ];
    populations.push(
      isBetterForAttacker(adjustedBoosted, adjustedKept)
        ? { profile: boostedProfile, resultingAttackerFocusLeft: boostedAttackerFocusLeft }
        : { profile: keptProfile, resultingAttackerFocusLeft: attackerFocusLeft }
    );
  });

  return populations;
}

/** Reroll the damage roll if it's currently above average - the mirror image of Puppet
 *  Master/Offensive Knowledge of the Damned's own below-average check, via
 *  `splitAttackDamageByAverage(..., 'rerollAboveAverage')`. Produces ONE merged profile (via
 *  `mergeWeighted`) rather than splitting into two disjoint populations, since Defensive Knowledge
 *  of the Damned picks a single whole-profile CANDIDATE to compare, not a mixture that always
 *  happens. `hitNonCritChance`/`hitCritChance` stay exactly `inputProfile`'s own - only the damage
 *  MAPS change, since the reroll-or-keep mixture is folded entirely into them (see `mergeWeighted`). */
function rerollDamageIfAboveAverage(
  ctx: SequenceContext,
  atk: SequencedAttack,
  debuffState: DebuffState,
  inputProfile: AttackProfile,
  trueOriginal: AttackProfile,
  sustained: boolean
): AttackProfile {
  const { arm } = contextFor(ctx, atk, debuffState, sustained);
  const target = { arm, baseArm: ctx.baseArm, knockedDown: debuffState.knockedDown, stationary: isStationary(debuffState) };
  const damage = { pow: atk.pow, modifiers: atk.damageModifiers };

  let nonCritDamage = inputProfile.nonCritDamage;
  if (inputProfile.hitNonCritChance > 0) {
    const split = splitAttackDamageByAverage(damage, atk.effects, target, 'nonCrit', 'rerollAboveAverage');
    nonCritDamage = mergeWeighted(split.kept, split.rerollMass, trueOriginal.nonCritDamage);
  }
  let critDamage = inputProfile.critDamage;
  if (inputProfile.hitCritChance > 0) {
    const split = splitAttackDamageByAverage(damage, atk.effects, target, 'crit', 'rerollAboveAverage');
    critDamage = mergeWeighted(split.kept, split.rerollMass, trueOriginal.critDamage);
  }
  return { missChance: inputProfile.missChance, hitNonCritChance: inputProfile.hitNonCritChance, hitCritChance: inputProfile.hitCritChance, nonCritDamage, critDamage };
}

// `pmMask`/`kotdOffLeft`/`kotdDefLeft` are all small, densely-enumerated resource dimensions
// exactly like focus/fury, NOT a sparse reachability-pruned one like `DebuffState` - so they're
// folded into the same composite Map key `DebuffState` already uses (one `ValueTable` per
// reachable (debuffState, pmMask, kotdOffLeft, kotdDefLeft) tuple), rather than adding more array
// axes to `ValueTable` itself.
function tableKey(s: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]): string {
  return `${debuffKey(s)}|${pmMask}|${kotdOffLeft}|${kotdDefLeft}|${attackerFocusLeft.join(',')}`;
}

/** Rescales `map` so it sums to 1 - `splitAttackDamageByAverage`'s `kept` map deliberately sums
 *  to `1 - rerollMass` (a filtered SUBSET of the full dice pool, each entry keeping its own
 *  original probability), which is only safe to pair with an UNREDUCED `hitNonCritChance`/
 *  `hitCritChance` scalar if the resulting profile is consumed directly by `applyProfile` and
 *  never treated as a properly-normalized `AttackProfile` by anything downstream (as Defensive
 *  Knowledge of the Damned's `rerollDamageIfAboveAverage` does, via `mergeWeighted`) - see
 *  `damageRerollPopulations`, which uses this to keep every profile it returns honoring the
 *  normal `AttackProfile` contract (scalar x 1-summing map = absolute mass) throughout the whole
 *  pipeline, not just when Puppet Master is the only stage. */
function normalizeMap(map: Map<number, number>, sum: number): Map<number, number> {
  if (sum <= 0) return map;
  const normalized = new Map<number, number>();
  for (const [d, p] of map) normalized.set(d, p / sum);
  return normalized;
}

/** Reroll the attack roll if it's currently a hit - the mirror image of Puppet Master/Offensive
 *  Knowledge of the Damned's own miss-reroll (see the module doc comment's "two profiles"
 *  section): pure arithmetic on `AttackProfile`'s three chance scalars, no attack-model.ts helper
 *  needed (hit/crit/miss are exact `AttackProfile` aggregates, not lossy post-ARM buckets, unlike
 *  a damage roll). Only meaningful for a non-auto-hit roll - `resolveKotdDefChoice` guards that. */
function rerollAttackRollIfHit(inputProfile: AttackProfile, trueOriginal: AttackProfile): AttackProfile {
  const hitMass = inputProfile.hitNonCritChance + inputProfile.hitCritChance;
  return {
    missChance: inputProfile.missChance + hitMass * trueOriginal.missChance,
    hitNonCritChance: hitMass * trueOriginal.hitNonCritChance,
    hitCritChance: hitMass * trueOriginal.hitCritChance,
    nonCritDamage: trueOriginal.nonCritDamage,
    critDamage: trueOriginal.critDamage,
  };
}

/** Blends a below-average-rerolled-away damage map (`kept`, already scaled to sum to `1 -
 *  rerollMass`) with the rerolled-away mass redrawn fresh from `trueOriginalMap` (which sums to
 *  1) into ONE properly-normalized conditional distribution (summing back to 1) - used by
 *  `rerollDamageIfAboveAverage` to produce a single merged CANDIDATE profile, unlike
 *  `damageRerollPopulations`'s two disjoint populations (Defensive Knowledge of the Damned
 *  compares whole-profile candidates, it doesn't split mass into populations that all happen). */
function mergeWeighted(kept: Map<number, number>, rerollMass: number, trueOriginalMap: Map<number, number>): Map<number, number> {
  const merged = new Map<number, number>(kept);
  if (rerollMass > 0) {
    for (const [d, p] of trueOriginalMap) {
      merged.set(d, (merged.get(d) ?? 0) + rerollMass * p);
    }
  }
  return merged;
}

// Declared up here (rather than down by the forward simulation that mainly uses it) because
// `resolveAttackChainForward` needs the type for its `next` accumulator parameter.
interface FwdState {
  boxes: number;
  debuffState: DebuffState;
  focusLeft: number;
  furyLeft: number;
  shieldGuardsLeft: number;
  scapegoatsLeft: number;
  pmMask: number;
  kotdOffLeft: number;
  kotdDefLeft: number;
  /** This sequence's own combined attacker-resource vector: one slot per focus-enabled attacker
   *  (see `SequenceContext.focusIndexOf`), then one slot per Reload-capped weapon (see
   *  `SequenceContext.reloadIndexOf`) - persists across rows exactly like `pmMask`/`kotdOffLeft`
   *  (it's a resource, not a per-row flag), unlike `sustained` below. */
  attackerFocusLeft: number[];
  /** Sustained Attack/Critical Sustained Attack state for THIS row's own volley - see the module
   *  doc comment. Reset to `false` whenever a new row's shot loop begins (`resolveRofAttackForward`). */
  sustained: boolean;
}
const fwdKey = (s: FwdState) =>
  `${s.boxes}|${debuffKey(s.debuffState)}|${s.focusLeft}|${s.furyLeft}|${s.shieldGuardsLeft}|${s.scapegoatsLeft}|${s.pmMask}|${s.kotdOffLeft}|${s.kotdDefLeft}|${s.attackerFocusLeft.join(',')}|${s.sustained}`;

/** Resolves one already-realized `AppliedOutcome` of attack `k` into its `ResourceBranch[]` (via
 *  `bestAction`'s Focus/Fury/Shield-Guard/Scapegoat choice, unaffected by anything above this
 *  level) plus the `ValueLookup` continuation that actually produced them - shared by
 *  `attackChainValue`'s own outer accumulation loop AND `profileScore` (Defensive Knowledge of
 *  the Damned's candidate scorer), so Critical Shred's recursive continuation logic is never
 *  duplicated (the single biggest correctness risk in this feature - see the module doc comment).
 *
 *  Passes TWO lookups into `bestAction`: `shredValueAt` (may recurse into another Critical Shred
 *  instance on a crit) for the nothing/Focus/Fury candidates, and `outerFallback` (always "attack
 *  k+1 onward", never re-enters Shred) for the Shield Guard/Scapegoat block candidates - a block
 *  is a TRUE block of this hit's consequences, so even a blocked crit doesn't chain, though it
 *  still counts toward Hit%/Crit% (those are tallied upstream from `outcome.isCrit`/`isHit`
 *  directly, never touching this function - see the module doc comment). `bestAction` returns
 *  whichever of the two lookups matches the candidate it actually picked, which this function
 *  forwards as `continuationValueAt` - callers always score the returned branches with the
 *  lookup that's consistent with how they were chosen. Also returns `continuesChain`, the SAME
 *  fact expressed as a boolean (true only when the raw outcome would chain AND the winning
 *  candidate wasn't a block) - `resolveAttackChainForward` needs this to physically route
 *  probability mass, since it can't compare function references the way `continuationValueAt`
 *  implicitly does.
 *
 *  Also where Sustained Attack actually gets decided: `outcomeSustained` turns on (and stays on)
 *  once a shot in THIS row's volley hits (`atk.sustainedAttack === 'hit'`) or specifically crits
 *  (`atk.sustainedAttack === 'crit'`) - passed to BOTH the Shred-continuation recursion (so a
 *  Shred-triggered follow-up attack sees a just-turned-on flag too) and `outerValueAt` (so the
 *  NEXT shot in the volley, or the next row once shots run out, does too - see the module doc
 *  comment's "Sustained Attack" section). Returned so the forward pass, which builds explicit
 *  `FwdState` objects instead of closures, can store it the same way it already stores
 *  `resultingMask`/`resultingOffKotdLeft`/`resultingDefKotdLeft`. */
function resolveOneOutcome(
  ctx: SequenceContext,
  outcome: AppliedOutcome,
  k: number,
  atk: SequencedAttack,
  // The row's TRUE base attack (never a `withChargeBoost` view), used ONLY by `shredValueAt` below
  // for its own recursive `attackChainValue` call - a Critical-Shred bonus attack is a new, separate
  // attack (per a user report), never eligible for a charge boost even when it's chained off the
  // row's OWN charge-boosted first shot (`atk` here). Every other read of `atk` in this function
  // (statEffects, criticalShred, sustainedAttack) is identical either way, so only the recursion
  // needs the distinction.
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  resultingMask: number,
  resultingOffKotdLeft: number,
  resultingDefKotdLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): { branches: ResourceBranch[]; continuationValueAt: ValueLookup; continuesChain: boolean; outcomeSustained: boolean } {
  const newDebuffState = applyStatEffectsForOutcome(debuffState, atk.statEffects, outcome.isHit, outcome.isCrit);
  const rawContinuesChain = outcome.isCrit && !!atk.criticalShred && depthRemaining > 0;
  const outcomeSustained =
    sustained || (atk.sustainedAttack === 'hit' && outcome.isHit) || (atk.sustainedAttack === 'crit' && outcome.isCrit);

  const outerFallback: ValueLookup = (b, d, f, fu, sg, sc) =>
    outerValueAt(b, d, f, fu, sg, sc, resultingMask, resultingOffKotdLeft, resultingDefKotdLeft, attackerFocusLeft, outcomeSustained);

  // A Shred follow-up is still resolving THIS SAME row's own instance (see the module doc comment's
  // Critical Shred section) - `downstreamRow`/`downstreamShotsRemaining` describe "what happens if
  // the target dies here", which is exactly as true for a Shred-chained attack as for the original,
  // so they pass through unchanged rather than being recomputed. Recurses with `baseAtk` (NEVER
  // `atk`, which may be this shot's own charge-boosted view) and `isFirstShot: false` - both belt
  // and braces, since `depthRemaining - 1 !== MAX_SHRED_DEPTH` already independently rules out the
  // boost applying again on its own.
  const shredValueAt: ValueLookup = rawContinuesChain
    ? (b, d, f, fu, sg, sc) =>
        attackChainValue(
          ctx, k, baseAtk, baseAtk, d, b, f, fu, sg, sc, resultingMask, resultingOffKotdLeft, resultingDefKotdLeft, attackerFocusLeft, shotsRemainingThisRow, outcomeSustained, depthRemaining - 1, outerValueAt, cache,
          downstreamRow, downstreamShotsRemaining
        )
    : outerFallback;

  // Anatomical Precision (`atk.effects?.anatomicalPrecision`) makes THIS attack ignore Tough
  // entirely - Tough Steady is untouched (same precedent as Knocked Down/Stationary already only
  // ever negating plain Tough, never Tough Steady - see `ToughRules`'s own doc comment). Computed
  // fresh per call rather than cached on `ctx` since it depends on the row's own `atk`, not just
  // the target - cheap either way (a handful of booleans), unlike `ctx.toughRules` itself which is
  // genuinely shared/reused across every row.
  const toughRules = atk.effects?.anatomicalPrecision ? { ...ctx.toughRules, hasTough: false, hasToughPostDispel: false } : ctx.toughRules;

  const { branches, valueAt } = bestAction(
    boxes,
    outcome.damageDealt,
    debuffState /* old */,
    newDebuffState,
    focusLeft,
    furyLeft,
    shieldGuardsLeft,
    scapegoatsLeft,
    atk.type === 'ranged',
    atk.type === 'melee',
    toughRules,
    ctx.healingRules,
    shredValueAt,
    outerFallback
  );
  return { branches, continuationValueAt: valueAt, continuesChain: rawContinuesChain && valueAt !== outerFallback, outcomeSustained };
}

/** Aggregates `outcomeScore` (the SAME lexicographic survival-value/probability/expected-boxes
 *  triple `bestAction` already uses for Focus/Fury) across every outcome a WHOLE profile can
 *  produce, weighted by each outcome's own probability - the piece `bestAction` itself never
 *  needed, since it only ever scores a single already-realized outcome. Used ONLY to compare
 *  Defensive Knowledge of the Damned's candidate profiles against each other. */
function profileScore(
  ctx: SequenceContext,
  profile: AttackProfile,
  k: number,
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  resultingMask: number,
  resultingOffKotdLeft: number,
  candidateDefKotdLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): [number, number, number] {
  let score: [number, number, number] = [0, 0, 0];
  for (const outcome of applyProfile(profile)) {
    const { branches, continuationValueAt } = resolveOneOutcome(
      ctx, outcome, k, atk, baseAtk, debuffState, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
      resultingMask, resultingOffKotdLeft, candidateDefKotdLeft, attackerFocusLeft, shotsRemainingThisRow,
      sustained, depthRemaining, outerValueAt, cache, downstreamRow, downstreamShotsRemaining
    );
    const s = outcomeScore(branches, continuationValueAt);
    score = [score[0] + outcome.probability * s[0], score[1] + outcome.probability * s[1], score[2] + outcome.probability * s[2]];
  }
  return score;
}

/**
 * Defensive Knowledge of the Damned's genuine optimal choice (unlike Puppet Master/Offensive
 * Knowledge of the Damned's fixed-rule population splits): compares up to 3 whole-profile
 * candidates - don't spend / reroll the attack roll if it's a hit / reroll the damage roll if
 * it's above average - via `profileScore`, picking whichever candidate MAXIMIZES the target's
 * survival value, exactly the same `isBetterScore` comparison `bestAction` already uses for
 * Focus/Fury. `inputProfile` is Offensive Knowledge of the Damned's own output for this
 * population; `trueOriginal` is shared by every stage - see the module doc comment.
 */
function resolveKotdDefChoice(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  kotdDefLeft: number,
  inputProfile: AttackProfile,
  trueOriginal: AttackProfile,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  resultingMask: number,
  resultingOffKotdLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): { profile: AttackProfile; resultingLeft: number } {
  if (kotdDefLeft === 0) return { profile: inputProfile, resultingLeft: 0 };

  const scoreOf = (profile: AttackProfile, candidateLeft: number) =>
    profileScore(
      ctx, profile, k, atk, baseAtk, debuffState, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft, resultingMask, resultingOffKotdLeft, candidateLeft, attackerFocusLeft, shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache,
      downstreamRow, downstreamShotsRemaining
    );

  let best = { profile: inputProfile, resultingLeft: kotdDefLeft };
  let bestScore = scoreOf(inputProfile, kotdDefLeft);

  const { usesAutoHit } = contextFor(ctx, atk, debuffState, sustained);
  if (!usesAutoHit) {
    const candidate = rerollAttackRollIfHit(inputProfile, trueOriginal);
    const score = scoreOf(candidate, kotdDefLeft - 1);
    if (isBetterScore(score, bestScore)) {
      best = { profile: candidate, resultingLeft: kotdDefLeft - 1 };
      bestScore = score;
    }
  }

  const dmgCandidate = rerollDamageIfAboveAverage(ctx, atk, debuffState, inputProfile, trueOriginal, sustained);
  const dmgScore = scoreOf(dmgCandidate, kotdDefLeft - 1);
  if (isBetterScore(dmgScore, bestScore)) {
    best = { profile: dmgCandidate, resultingLeft: kotdDefLeft - 1 };
  }

  return best;
}

/**
 * Resolves one instance of attack `k` starting from the given state, and - if that instance
 * crits and `atk.criticalShred` is set - recurses into ANOTHER instance of itself instead of
 * falling through to `outerValueAt` (which represents "attacks k+1 onward"), up to
 * `MAX_SHRED_DEPTH` deep. Attacks without Critical Shred take the `outerValueAt` branch on
 * every outcome, so this degenerates to exactly the pre-Shred single-instance computation - it
 * replaces the plain `bestAction`+`branchesValue` call at every use site, shred or not.
 * Memoized per (depthRemaining, debuffState, boxes, focus, fury, pmMask, kotdOffLeft,
 * kotdDefLeft): the same state is frequently reachable via multiple different paths through both
 * the recursion and the surrounding grid this is called from.
 *
 * Composes the full Knowledge of the Damned pipeline (see the module doc comment): Puppet
 * Master's `resolvePmSplit` -> Offensive Knowledge of the Damned's `resolveKotdOffSplit` -> Defensive
 * Knowledge of the Damned's `resolveKotdDefChoice`, each stage consuming the previous stage's
 * output profile, all three sharing the SAME `trueOriginal` (the roll's true unconditional
 * distribution - what a fresh reroll actually draws from). The first two are pure SUMS over
 * every population that genuinely happens; the third is a genuine CHOICE, run once per (Puppet
 * Master population x Offensive Knowledge of the Damned population). The Shred self-recursion
 * inside `resolveOneOutcome` passes each stage's OWN resulting resource values forward, not the
 * incoming ones - which is what makes every one of these resources correctly re-evaluable on
 * every instance of a chain, not just its first roll.
 */
/**
 * Aggregates the full Puppet Master -> Offensive Knowledge of the Damned -> Defensive Knowledge of
 * the Damned -> Attacker Focus damage-boost pipeline for ONE already-chosen `trueOriginal` (either
 * the unboosted or the attack-roll-boosted profile - see `resolveAttackerAttackBoostChoice`),
 * returning the full `[survivalValue, survivalProbability, expectedBoxes]` triple instead of
 * collapsing to a scalar like the pre-Focus `attackChainValue` used to - so two `trueOriginal`
 * candidates can be compared via `isBetterForAttacker`. Composes exactly the same four stages
 * `attackChainValue` always ran, just factored out so the outermost boost-or-not choice can run the
 * whole thing twice.
 */
function pipelineScore(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  trueOriginal: AttackProfile,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  pmMask: number,
  kotdOffLeft: number,
  kotdDefLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): [number, number, number] {
  let score: [number, number, number] = [0, 0, 0];
  for (const { profile: pmProfile, resultingMask } of resolvePmSplit(ctx, k, atk, debuffState, pmMask, trueOriginal, sustained)) {
    for (const { profile: offProfile, resultingLeft: resultingOffKotdLeft } of resolveKotdOffSplit(
      ctx, k, atk, debuffState, kotdOffLeft, shotsRemainingThisRow, pmProfile, trueOriginal, sustained
    )) {
      const { profile: finalProfile, resultingLeft: resultingDefKotdLeft } = resolveKotdDefChoice(
        ctx, k, atk, baseAtk, debuffState, kotdDefLeft, offProfile, trueOriginal,
        boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft, resultingMask, resultingOffKotdLeft, attackerFocusLeft,
        shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache, downstreamRow, downstreamShotsRemaining
      );
      for (const { profile: boostedFinalProfile, resultingAttackerFocusLeft } of resolveAttackerDamageBoostChoice(
        ctx, k, atk, baseAtk, debuffState, attackerFocusLeft, finalProfile,
        boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft, resultingMask, resultingOffKotdLeft, resultingDefKotdLeft,
        shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache, downstreamRow, downstreamShotsRemaining
      )) {
        for (const outcome of applyProfile(boostedFinalProfile)) {
          const { branches, continuationValueAt } = resolveOneOutcome(
            ctx, outcome, k, atk, baseAtk, debuffState, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
            resultingMask, resultingOffKotdLeft, resultingDefKotdLeft, resultingAttackerFocusLeft, shotsRemainingThisRow,
            sustained, depthRemaining, outerValueAt, cache, downstreamRow, downstreamShotsRemaining
          );
          const s = outcomeScore(branches, continuationValueAt);
          score = [score[0] + outcome.probability * s[0], score[1] + outcome.probability * s[1], score[2] + outcome.probability * s[2]];
        }
      }
    }
  }
  return score;
}

/**
 * Attacker Focus's boost-attack-roll choice - the OUTERMOST decision in the whole pipeline, unlike
 * every other stage here: boosting the attack roll changes what `trueOriginal` itself IS (a bigger
 * dice pool), and every downstream stage's own reroll logic redraws from `trueOriginal` (see the
 * module doc comment's "two profiles" section) - so it cannot be inserted as a middle stage the way
 * Defensive Knowledge of the Damned or Attacker Focus's own damage-roll boost can. Builds both the
 * unboosted and boosted `trueOriginal` via `profileFor`'s own `attackBoosted` flag, runs each
 * through the ENTIRE rest of the pipeline via `pipelineScore`, and picks whichever is worse for the
 * target via `isBetterForAttacker`. A no-op (single `pipelineScore` call, no comparison) whenever
 * this row's attacker has no Focus slot or has none left - the common case. Returns the winning
 * `trueOriginal`/resulting Focus alongside its score so the forward pass
 * (`resolveAttackChainForward`) can replay the SAME choice instead of just its numeric value -
 * `resolveAttackerAttackBoostChoice` (used by the backward pass, which only ever needs the number)
 * is a thin wrapper around this.
 */
function chooseAttackerAttackBoost(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  pmMask: number,
  kotdOffLeft: number,
  kotdDefLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): { trueOriginal: AttackProfile; attackerFocusLeft: number[]; score: [number, number, number] } {
  const unboostedOriginal = profileFor(ctx, k, atk, debuffState, sustained, false);
  const unboostedScore = pipelineScore(
    ctx, k, atk, baseAtk, debuffState, unboostedOriginal, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
    pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft, shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache,
    downstreamRow, downstreamShotsRemaining
  );

  const slot = focusSlotOf(ctx, atk);
  if (slot === undefined || attackerFocusLeft[slot] === 0 || atk.boostedAttack) {
    return { trueOriginal: unboostedOriginal, attackerFocusLeft, score: unboostedScore };
  }

  const boostedOriginal = profileFor(ctx, k, atk, debuffState, sustained, true);
  const boostedAttackerFocusLeft = attackerFocusLeft.slice();
  boostedAttackerFocusLeft[slot] -= 1;
  const boostedScore = pipelineScore(
    ctx, k, atk, baseAtk, debuffState, boostedOriginal, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
    pmMask, kotdOffLeft, kotdDefLeft, boostedAttackerFocusLeft, shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache,
    downstreamRow, downstreamShotsRemaining
  );

  const adjustedBoosted: [number, number, number] = [
    withAttackerFocusValue(ctx, boostedScore[0], downstreamRow, downstreamShotsRemaining, boostedAttackerFocusLeft), boostedScore[1], boostedScore[2],
  ];
  const adjustedUnboosted: [number, number, number] = [
    withAttackerFocusValue(ctx, unboostedScore[0], downstreamRow, downstreamShotsRemaining, attackerFocusLeft), unboostedScore[1], unboostedScore[2],
  ];
  return isBetterForAttacker(adjustedBoosted, adjustedUnboosted)
    ? { trueOriginal: boostedOriginal, attackerFocusLeft: boostedAttackerFocusLeft, score: boostedScore }
    : { trueOriginal: unboostedOriginal, attackerFocusLeft, score: unboostedScore };
}

function resolveAttackerAttackBoostChoice(
  ctx: SequenceContext,
  k: number,
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  pmMask: number,
  kotdOffLeft: number,
  kotdDefLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): [number, number] {
  // Propagates survivalValue AND expectedBoxes upward (was survivalValue alone) - see
  // `outcomeScore`'s own doc comment for why a bare scalar can no longer represent "the value of
  // this state" on its own.
  const { score } = chooseAttackerAttackBoost(
    ctx, k, atk, baseAtk, debuffState, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
    pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft, shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache,
    downstreamRow, downstreamShotsRemaining
  );
  return [score[0], score[2]];
}

/**
 * Resolves one instance of attack `k` starting from the given state, and - if that instance
 * crits and `atk.criticalShred` is set - recurses into ANOTHER instance of itself instead of
 * falling through to `outerValueAt` (which represents "attacks k+1 onward"), up to
 * `MAX_SHRED_DEPTH` deep. Attacks without Critical Shred take the `outerValueAt` branch on
 * every outcome, so this degenerates to exactly the pre-Shred single-instance computation - it
 * replaces the plain `bestAction`+`branchesValue` call at every use site, shred or not.
 * Memoized per (depthRemaining, debuffState, boxes, focus, fury, pmMask, kotdOffLeft,
 * kotdDefLeft, attackerFocusLeft): the same state is frequently reachable via multiple different
 * paths through both the recursion and the surrounding grid this is called from. A thin wrapper
 * around `resolveAttackerAttackBoostChoice` (the outermost decision - see its own doc comment),
 * which in turn composes the rest of the Puppet Master/Knowledge of the Damned/Attacker Focus
 * pipeline via `pipelineScore`.
 */
function attackChainValue(
  ctx: SequenceContext,
  k: number,
  // `atk` is whatever the caller decided to resolve THIS call with (possibly a `withChargeBoost`
  // view, for a genuine first-shot entry from `buildShotsValue`) - `baseAtk` is always the row's
  // true, never-boosted attack, threaded straight through to `resolveOneOutcome`'s own Shred
  // recursion (see its doc comment for why a Shred bonus attack must never inherit `atk`'s own
  // possible boost). Every OTHER function in this pipeline only ever needs `atk`.
  atk: SequencedAttack,
  baseAtk: SequencedAttack,
  debuffState: DebuffState,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  pmMask: number,
  kotdOffLeft: number,
  kotdDefLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  depthRemaining: number,
  outerValueAt: ExtendedValueLookup,
  cache: Map<string, [number, number]>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): [number, number] {
  const key = `${depthRemaining}|${debuffKey(debuffState)}|${boxes}|${focusLeft}|${furyLeft}|${shieldGuardsLeft}|${scapegoatsLeft}|${pmMask}|${kotdOffLeft}|${kotdDefLeft}|${attackerFocusLeft.join(',')}|${sustained}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  const total = resolveAttackerAttackBoostChoice(
    ctx, k, atk, baseAtk, debuffState, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft,
    pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft, shotsRemainingThisRow, sustained, depthRemaining, outerValueAt, cache,
    downstreamRow, downstreamShotsRemaining
  );

  cache.set(key, total);
  return total;
}

/** Per-shot forward-pass accumulator (one instance per shot INDEX within a row's own volley, not
 *  one per row) - `occursMass` is the probability mass that actually attempts this shot (see
 *  `SequenceShotResult.occursChance`'s doc comment), summed by `resolveRofAttackForward` BEFORE
 *  calling `resolveAttackChainForward`, which then adds `hitMass`/`critMass`/`damageMass` to the
 *  SAME object. */
interface ShotStats {
  hitMass: number;
  critMass: number;
  damageMass: number;
  occursMass: number;
}

/** Destroyed probability mass for one shot-position bucket, broken down by each focus-enabled
 *  attacker's own remaining Focus at the moment of death - `mass` is the same total
 *  `destroyChanceByShotsRemaining` has always tracked; `byFocus` is the extra coordinate
 *  `computeMultiTargetSequenceOdds` needs to correctly hand Attacker Focus forward to the next
 *  target (see the module doc comment's Attacker Focus section) - empty whenever no attacker has
 *  Focus active (attackerFocusLeft is always `[]` then, one entry total). */
interface DestroyedAccumulator {
  mass: number;
  byFocus: Map<string, { attackerFocusRemaining: number[]; mass: number }>;
}

function recordDestroyed(acc: DestroyedAccumulator, attackerFocusRemaining: number[], pp: number): void {
  acc.mass += pp;
  const key = attackerFocusRemaining.join(',');
  const existing = acc.byFocus.get(key);
  if (existing) existing.mass += pp;
  else acc.byFocus.set(key, { attackerFocusRemaining, mass: pp });
}

/** Folds `from`'s own mass into `into` in place - used to fold a bought attack's own destroyed
 *  mass (attributed to `shotsRemaining: 0`, see `resolveBoughtAttacksForward`'s own doc comment)
 *  into the row's own accumulator for that bucket. */
function mergeDestroyed(into: DestroyedAccumulator, from: DestroyedAccumulator): void {
  for (const { attackerFocusRemaining, mass } of from.byFocus.values()) {
    recordDestroyed(into, attackerFocusRemaining, mass);
  }
}

/**
 * Forward-simulation counterpart of `attackChainValue`: resolves one instance of attack `k`
 * starting from `probability` of the sequence being in the given state, accumulating into
 * `stats`/`next`/`destroyed` by mutation rather than returning a value, matching the imperative
 * style the rest of the forward pass already uses. If `atk.criticalShred` is set, a crit
 * continues the chain into another instance of the SAME attack, resolved one depth level at a
 * time: every state reached at a given depth is merged (by `fwdKey`) into a single map BEFORE
 * resolving the next instance against it, rather than recursing per-branch. That merge is the
 * whole point - two different paths through the chain landing on the same (boxes, debuffState,
 * focus, fury) get resolved together instead of separately, so this stays proportional to the
 * number of DISTINCT states reached, exactly like `attackChainValue`'s cache does. A naive
 * per-branch recursion here would instead redo its ~11-way branch at every depth independently:
 * cheap for a couple of levels, but up to 11^`MAX_SHRED_DEPTH` in the worst case, which is why
 * this isn't written that way. `stats.hitMass`/`critMass` only accumulate for the FIRST instance
 * (depth === `MAX_SHRED_DEPTH`) - "Hit"/"Crit" chance are the ORIGINAL roll's own (a single
 * well-defined probability), unlike "Avg damage" which stays meaningful summed across however
 * many instances actually fired (see the module doc comment). `stats` is always THIS shot's own
 * `ShotStats` accumulator (see `resolveRofAttackForward`) - every shot gets its own tracked
 * hit/crit/damage, not just a row's first shot.
 */
function resolveAttackChainForward(
  ctx: SequenceContext,
  k: number,
  // Always the row's TRUE base attack (never a `withChargeBoost` view) - unlike an earlier version
  // of this function, which received a possibly-already-boosted `atk` from its caller and used it
  // uniformly for the WHOLE call including any Shred-continuation depth, silently handing the free
  // charge boost to shred-chained bonus attacks too. `isFirstShot` below is what now decides, PER
  // ITERATION of this function's own depth loop, whether THIS iteration's own resolution gets the
  // boost - a shred-chained bonus attack is a new, separate attack (per a user report), so it must
  // always resolve from the same unboosted `atk` every other non-first shot does.
  atk: SequencedAttack,
  // Is this call resolving a configured row (false) or an attack bought with leftover Focus
  // (true, from `resolveBoughtAttacksForward`)? Only used to route the two `recordFocusPolicy`
  // calls below into `FocusWeaponTally`'s `*Mass` vs `*MassBought` fields - see that type's own
  // doc comment for why the Focus strategy summary wants this distinction.
  isBoughtAttack: boolean,
  // True only when this call is resolving the row's own genuine first configured shot (see
  // `resolveRofAttackForward`'s own `resolveVolley` for exactly how that's determined) - combined
  // with `topLevel` below (never true for a Shred-continuation depth) to decide, once per depth
  // iteration, whether `withChargeBoost(atk)` applies to THAT iteration's own resolution. Always
  // `false` for a bought attack (`resolveBoughtAttacksForward`'s own call site).
  isFirstShot: boolean,
  debuffState: DebuffState,
  boxes: number,
  focusLeft: number,
  furyLeft: number,
  shieldGuardsLeft: number,
  scapegoatsLeft: number,
  pmMask: number,
  kotdOffLeft: number,
  kotdDefLeft: number,
  attackerFocusLeft: number[],
  shotsRemainingThisRow: number,
  sustained: boolean,
  probability: number,
  outerValueAt: ExtendedValueLookup,
  shredCache: Map<string, [number, number]>,
  stats: ShotStats,
  next: Map<string, { state: FwdState; probability: number }>,
  destroyed: DestroyedAccumulator,
  downstreamRow: number,
  downstreamShotsRemaining: number,
  // Optional observer, fired once per FINAL (non-Shred-continuing) branch with this whole attack
  // instance's own outcome flavor (the ORIGINAL roll's hit/crit/miss - see the module doc comment's
  // Critical Shred section for why a chain's own intermediate flavors never surface past this
  // function; any continuation depth implies the original roll crit, so `'crit'` is used there too),
  // the resulting box count, whether this branch destroys the target, and its own probability
  // (relative to this call's own `probability`). A pure side-effect callback - never changes what
  // flows into `next`/`destroyed`/`stats` for the two existing callers (`resolveRofAttackForward`,
  // `resolveBoughtAttacksForward`), which both omit it. Exists so the Focus decision tree's
  // point-query (`queryFocusTreeNode`) can observe a single query state's own concrete branch
  // outcomes without re-deriving any of this function's Puppet Master/Knowledge of the Damned/Tough/
  // Rapid Healing/Shred resolution logic.
  // `fwd` is `null` exactly when `destroyed` is true (nothing further to resolve into) - passes the
  // SAME `FwdState` object `next`/`continuing` below get keyed on, not just `boxes`, since a target's
  // own Focus/Fury/Shield Guard/Scapegoat spend and any newly-inflicted debuff can differ per branch
  // too (`bestAction`'s own adaptive choice - see `ResourceBranch`), not just box count. The trailing
  // `resultingAttackerFocusLeft` is passed even when `destroyed` (where `fwd` itself is `null`) - a
  // multi-target caller (`focus-tree.ts`) still needs it to correctly hand this attacker's own
  // leftover Focus to whatever target comes next, exactly like `recordDestroyed` already does.
  onBranch?: (flavor: 'miss' | 'hit' | 'crit', fwd: FwdState | null, destroyed: boolean, probability: number, resultingAttackerFocusLeft: number[]) => void,
  // Companion observer for the two Attacker Focus boost CHOICES themselves (as opposed to `onBranch`'s
  // own final outcomes) - fired at the exact same two points `recordFocusPolicy` already reports from
  // below, reusing its own "did attackerFocusLeft change" comparison rather than re-deriving the
  // decision independently. Only fired at `topLevel` (never for a Shred-continuation depth, matching
  // `stats.hitMass`/`critMass`'s own `topLevel` gate) - `queryFocusTreeNode` is the only caller.
  onBoostDecision?: (info: { stage: 'attackRoll' } | { stage: 'damageRoll'; flavor: 'hit' | 'crit' }, boosted: boolean) => void
): void {
  const initialState: FwdState = { boxes, debuffState, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft, sustained };
  let current = new Map<string, { state: FwdState; probability: number }>([
    [fwdKey(initialState), { state: initialState, probability }],
  ]);
  let depthRemaining = MAX_SHRED_DEPTH;

  while (current.size > 0) {
    const topLevel = depthRemaining === MAX_SHRED_DEPTH;
    // Only a genuinely fresh top-level resolution of this row's own first shot gets the boost -
    // never a Shred-continuation depth (`topLevel` false), matching `buildShotsValue`'s own
    // `shotsRemaining === maxShots` gate for the backward pass. `atk` itself (this function's own
    // parameter) stays the true base throughout, unaffected by `rollAtk` - so the NEXT iteration of
    // this same loop (a Shred-continuation depth) naturally resolves from the base again.
    const rollAtk = isFirstShot && topLevel ? withChargeBoost(atk) : atk;
    const continuing = new Map<string, { state: FwdState; probability: number }>();

    for (const { state, probability: p0 } of current.values()) {
      if (p0 <= 0) continue;
      // Re-derives the SAME pipeline the backward pass already ran for this exact state (not a
      // fresh/independent one) - see `resolvePmSplit`'s own doc comment for why this is
      // guaranteed to match whatever `attackChainValue` summed over/chose. Puppet Master and
      // Offensive Knowledge of the Damned are never a competing choice, so this loops over ALL
      // of their populations; Defensive Knowledge of the Damned's choice (and Attacker Focus's
      // own attack-roll/damage-roll boost choices) are recomputed fresh (pure functions of
      // reproducible inputs, exactly like `bestAction` already is in both passes today).
      const { trueOriginal, attackerFocusLeft: postBoostFocusLeft } = chooseAttackerAttackBoost(
        ctx, k, rollAtk, atk, state.debuffState, state.boxes, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
        state.pmMask, state.kotdOffLeft, state.kotdDefLeft, state.attackerFocusLeft, shotsRemainingThisRow,
        state.sustained, depthRemaining, outerValueAt, shredCache, downstreamRow, downstreamShotsRemaining
      );
      // Reference equality: `chooseAttackerAttackBoost` returns the SAME `attackerFocusLeft` array
      // it was given when it kept the unboosted candidate, and a freshly-sliced one when it picked
      // the boosted candidate - a cheap, reliable way to tell which one won without widening its
      // own return type just for this.
      if (postBoostFocusLeft !== state.attackerFocusLeft) {
        recordFocusPolicy(ctx, atk.attackerIndex ?? 0, state.debuffState, 'boostAttack', isBoughtAttack, p0, atk.label, atk.type);
      }
      if (topLevel) onBoostDecision?.({ stage: 'attackRoll' }, postBoostFocusLeft !== state.attackerFocusLeft);
      for (const { profile: pmProfile, resultingMask } of resolvePmSplit(ctx, k, rollAtk, state.debuffState, state.pmMask, trueOriginal, state.sustained)) {
        for (const { profile: offProfile, resultingLeft: resultingOffKotdLeft } of resolveKotdOffSplit(
          ctx, k, rollAtk, state.debuffState, state.kotdOffLeft, shotsRemainingThisRow, pmProfile, trueOriginal, state.sustained
        )) {
          const { profile: finalProfile, resultingLeft: resultingDefKotdLeft } = resolveKotdDefChoice(
            ctx, k, rollAtk, atk, state.debuffState, state.kotdDefLeft, offProfile, trueOriginal,
            state.boxes, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
            resultingMask, resultingOffKotdLeft, postBoostFocusLeft, shotsRemainingThisRow,
            state.sustained, depthRemaining, outerValueAt, shredCache, downstreamRow, downstreamShotsRemaining
          );
          for (const { profile: boostedFinalProfile, resultingAttackerFocusLeft } of resolveAttackerDamageBoostChoice(
            ctx, k, rollAtk, atk, state.debuffState, postBoostFocusLeft, finalProfile,
            state.boxes, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
            resultingMask, resultingOffKotdLeft, resultingDefKotdLeft, shotsRemainingThisRow,
            state.sustained, depthRemaining, outerValueAt, shredCache, downstreamRow, downstreamShotsRemaining
          )) {
            if (resultingAttackerFocusLeft !== postBoostFocusLeft) {
              const populationMass = boostedFinalProfile.missChance + boostedFinalProfile.hitNonCritChance + boostedFinalProfile.hitCritChance;
              recordFocusPolicy(ctx, atk.attackerIndex ?? 0, state.debuffState, 'boostDamage', isBoughtAttack, p0 * populationMass, atk.label, atk.type);
            }
            if (topLevel && onBoostDecision) {
              const populationFlavor: 'miss' | 'hit' | 'crit' =
                boostedFinalProfile.missChance > 0 ? 'miss' : boostedFinalProfile.hitCritChance > 0 ? 'crit' : 'hit';
              if (populationFlavor !== 'miss') {
                onBoostDecision({ stage: 'damageRoll', flavor: populationFlavor }, resultingAttackerFocusLeft !== postBoostFocusLeft);
              }
            }
            for (const outcome of applyProfile(boostedFinalProfile)) {
              const p = p0 * outcome.probability;
              if (p <= 0) continue;
              if (topLevel) {
                if (outcome.isHit) stats.hitMass += p;
                if (outcome.isCrit) stats.critMass += p;
              }
              stats.damageMass += p * outcome.damageDealt;
              // See `onBranch`'s own doc comment: any non-top-level (Shred-continuation) iteration
              // is only ever reached via an original top-level crit, so its own final branches still
              // report as `'crit'`, not this iteration's own outcome.
              const flavor: 'miss' | 'hit' | 'crit' = topLevel ? (outcome.isCrit ? 'crit' : outcome.isHit ? 'hit' : 'miss') : 'crit';

              const { branches, continuesChain, outcomeSustained } = resolveOneOutcome(
                ctx, outcome, k, rollAtk, atk, state.debuffState, state.boxes, state.focusLeft, state.furyLeft,
                state.shieldGuardsLeft, state.scapegoatsLeft,
                resultingMask, resultingOffKotdLeft, resultingDefKotdLeft, resultingAttackerFocusLeft, shotsRemainingThisRow,
                state.sustained, depthRemaining, outerValueAt, shredCache, downstreamRow, downstreamShotsRemaining
              );

              for (const b of branches) {
                const pp = p * b.probability;
                if (pp <= 0) continue;
                if (b.destroyed) {
                  if (!continuesChain) onBranch?.(flavor, null, true, pp, resultingAttackerFocusLeft);
                  recordDestroyed(destroyed, resultingAttackerFocusLeft, pp);
                  continue;
                }
                const fwd: FwdState = {
                  boxes: b.boxes, debuffState: b.debuffState, focusLeft: b.focusLeft, furyLeft: b.furyLeft,
                  shieldGuardsLeft: b.shieldGuardsLeft, scapegoatsLeft: b.scapegoatsLeft,
                  pmMask: resultingMask, kotdOffLeft: resultingOffKotdLeft, kotdDefLeft: resultingDefKotdLeft,
                  attackerFocusLeft: resultingAttackerFocusLeft,
                  sustained: outcomeSustained,
                };
                if (!continuesChain) onBranch?.(flavor, fwd, false, pp, resultingAttackerFocusLeft);
                const key = fwdKey(fwd);
                const target = continuesChain ? continuing : next;
                const existing = target.get(key);
                if (existing) existing.probability += pp;
                else target.set(key, { state: fwd, probability: pp });
              }
            }
          }
        }
      }
    }

    current = continuing;
    depthRemaining--;
  }
}

/** `onProgress`, if given, is called once per attack in the forward simulation with `(k + 1) / n`
 *  (1.0 on the last attack) - a coarse, UNEVEN proxy for "how much work is left": the backward
 *  induction/lazy value-table building that happens before the forward loop even starts (see the
 *  module doc comment's "Lazy value tables" section) isn't itself instrumented, and the FIRST
 *  attack's own forward step is typically what triggers most of that work (later steps mostly
 *  reuse what's already cached) - so progress can jump straight to a large fraction on step 1, then
 *  crawl for the rest, rather than advancing smoothly. */
export interface SequenceEngine {
  ctx: SequenceContext;
  n: number;
  initialBoxes: number;
  maxFocus: number;
  maxFury: number;
  maxShieldGuards: number;
  maxScapegoats: number;
  maxKotdOff: number;
  maxKotdDef: number;
  rowActive: boolean[];
  injectionsByRow: Map<number, RowInjection[]>;
  startsKnockedDown: boolean;
  focusIndexOf: Map<number, number>;
  initialAttackerFocus: number[];
  getValueTableAt: ((debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]) => ValueTable)[];
  shotsValueByAttack: ((
    shotsRemaining: number,
    debuffState: DebuffState,
    boxes: number,
    focusLeft: number,
    furyLeft: number,
    shieldGuardsLeft: number,
    scapegoatsLeft: number,
    pmMask: number,
    kotdOffLeft: number,
    kotdDefLeft: number,
    attackerFocusLeft: number[],
    sustained: boolean
  ) => [number, number])[];
  boughtAttacksValueAtByAttacker: Map<number, { valueAt: ExtendedValueLookup; stopValueAt: ExtendedValueLookup }>;
  terminalBoughtLookups: Map<number, { valueAt: ExtendedValueLookup; stopValueAt: ExtendedValueLookup }>;
}

/**
 * Builds every piece of the backward-induction machinery `computeSequenceOdds` needs for its own
 * forward replay - split out from that function (pure code motion, no logic change) so a point-query
 * API (the interactive Focus decision tree) can reuse the exact same tables/closures without
 * re-deriving any of the scoring logic they encode. Nothing in here performs a forward walk or
 * produces a `SequenceResult` - see `computeSequenceOdds`'s own doc comment for that half.
 */
export function buildSequenceEngine(attacks: SequencedAttack[], target: SequenceTarget, options?: SequenceOptions): SequenceEngine {
  const initialBoxes = target.boxes;
  const maxFocus = Math.floor(target.focusPoints ?? 0);
  const maxFury = Math.floor(target.furyPoints ?? 0);
  if (maxFocus < 0 || maxFury < 0) {
    throw new Error('focusPoints and furyPoints must not be negative');
  }
  if (maxFocus > MAX_RESOURCE_POINTS || maxFury > MAX_RESOURCE_POINTS) {
    throw new Error(`focusPoints/furyPoints=${maxFocus}/${maxFury} is unrealistically large (cap: ${MAX_RESOURCE_POINTS})`);
  }
  const maxKotdOff = Math.floor(target.offensiveKnowledgeOfTheDamned ?? 0);
  const maxKotdDef = Math.floor(target.defensiveKnowledgeOfTheDamned ?? 0);
  if (maxKotdOff < 0 || maxKotdDef < 0) {
    throw new Error('offensiveKnowledgeOfTheDamned and defensiveKnowledgeOfTheDamned must not be negative');
  }
  if (maxKotdOff > MAX_RESOURCE_POINTS || maxKotdDef > MAX_RESOURCE_POINTS) {
    throw new Error(`Knowledge of the Damned charges=${maxKotdOff}/${maxKotdDef} is unrealistically large (cap: ${MAX_RESOURCE_POINTS})`);
  }
  const maxShieldGuards = Math.floor(target.shieldGuards ?? 0);
  const maxScapegoats = Math.floor(target.scapegoats ?? 0);
  if (maxShieldGuards < 0 || maxScapegoats < 0) {
    throw new Error('shieldGuards and scapegoats must not be negative');
  }
  if (maxShieldGuards > MAX_RESOURCE_POINTS) {
    throw new Error(`shieldGuards=${maxShieldGuards} is unrealistically large (cap: ${MAX_RESOURCE_POINTS})`);
  }
  if (maxScapegoats > MAX_SCAPEGOATS) {
    throw new Error(`scapegoats=${maxScapegoats} is unrealistically large (cap: ${MAX_SCAPEGOATS})`);
  }
  // `ValueTable` grows these two as DENSE array axes (like focus/fury), not folded into `tableKey`
  // like Puppet Master/Knowledge of the Damned (see the module doc comment's Shield Guards/
  // Scapegoats section) - so unlike those Map-folded dimensions, this multiplies the size of every
  // table actually built, by up to (maxShieldGuards+1)*(maxScapegoats+1), on top of the existing
  // (maxFocus+1)*(maxFury+1) factor already there. There's no laziness benefit inside a dense
  // array the way `getValueTableAt` gives Puppet Master/Knowledge of the Damned - this is a
  // different kind of cost, not a restatement of that one. At realistic UI ranges (boxes <= 99)
  // this stays bounded and acceptable.
  const toughRules: ToughRules = {
    hasTough: !!target.tough,
    hasToughSteady: !!target.toughSteady,
    hasToughPostDispel: !!target.toughPostDispel,
    hasToughSteadyPostDispel: !!target.toughSteadyPostDispel,
    failChance: 0,
  };
  const hasAnyTough = toughRules.hasTough || toughRules.hasToughSteady;
  toughRules.failChance = hasAnyTough ? ((target.toughOn ?? 5) - 1) / 6 : 0;
  const healingRules: HealingRules = { hasRapidHealing: !!target.rapidHealing, initialBoxes };
  const n = attacks.length;

  // See the module doc comment's "Multiple targets" section. Omitted entirely (every existing
  // caller/test), this reproduces today's exact single-target behavior: every row active, 100% of
  // the mass starting fresh before row 0.
  const rowActive = options?.rowActive ?? attacks.map(() => true);
  const injectionsByRow = new Map<number, RowInjection[]>();
  for (const inj of options?.injection ?? [{ row: 0, shotsRemaining: 0, probability: 1 }]) {
    const list = injectionsByRow.get(inj.row);
    if (list) list.push(inj);
    else injectionsByRow.set(inj.row, [inj]);
  }

  // DEF = 'KD' means the target starts the sequence Knocked Down (see SequenceTarget doc).
  const startsKnockedDown = target.def === 'KD';
  // `baseDef`/`baseArm` stay the target's PRINTED stats, with no buffs (Shield/Unyielding/Carapace/
  // spell bonuses) or debuffs folded in - Armor Piercing explicitly ignores both (see `profileFor`).
  const baseDef = typeof target.def === 'number' ? target.def : DEF_FLOOR;
  const baseArm = target.arm;
  const defBonus = target.defBonus ?? 0;
  const defBonusPostDispel = target.defBonusPostDispel ?? 0;
  const shieldArmBonus = target.shieldArmBonus ?? 0;
  const spellArmBonus = target.spellArmBonus ?? 0;
  const spellArmBonusPostDispel = target.spellArmBonusPostDispel ?? 0;
  const nonSpellDefBonus = target.nonSpellDefBonus ?? 0;
  const nonSpellDefBonusPostDispel = target.nonSpellDefBonusPostDispel ?? 0;
  const nonSpellArmBonus = target.nonSpellArmBonus ?? 0;
  const nonSpellArmBonusPostDispel = target.nonSpellArmBonusPostDispel ?? 0;
  const unyielding = !!target.unyielding;
  const unyieldingPostDispel = !!target.unyieldingPostDispel;
  const carapace = !!target.carapace;
  const carapacePostDispel = !!target.carapacePostDispel;

  // Puppet Master: one bit per DISTINCT attacker index that has it active (not per attack, and
  // never shared across attackers) - see the module doc comment's Puppet Master section. With no
  // attacker active, `pmAttackerIndices` is empty and `maxPmMask === 1` (only mask 0 ever exists),
  // which is what makes every new code path below a verified no-op when the feature isn't used.
  const pmAttackerIndices = [...new Set(attacks.filter((a) => a.hasPuppetMaster).map((a) => a.attackerIndex ?? 0))];
  if (pmAttackerIndices.length > MAX_PM_ATTACKERS) {
    throw new Error(`Puppet Master active on ${pmAttackerIndices.length} attackers (cap: ${MAX_PM_ATTACKERS})`);
  }
  const pmBitOf = new Map<number, number>(pmAttackerIndices.map((idx, i) => [idx, 1 << i]));

  // Every attack index (in `attacks`, in order) belonging to a given PM-active attacker - used by
  // `isLastAttackOfAttacker`/`isAutoHitGuaranteedForRest` below. `hasPuppetMaster` is always set
  // uniformly true on EVERY attack of a PM-active attacker (see attacker.model.ts/attack-row.model.ts),
  // so filtering by it already scopes this to exactly that attacker's own attacks.
  const pmAttackIndicesByAttacker = new Map<number, number[]>();
  attacks.forEach((a, k) => {
    if (!a.hasPuppetMaster) return;
    const idx = a.attackerIndex ?? 0;
    const list = pmAttackIndicesByAttacker.get(idx);
    if (list) list.push(k);
    else pmAttackIndicesByAttacker.set(idx, [k]);
  });

  // Attacker Focus: one slot per DISTINCT attacker index with `attackerFocus` set - see the module
  // doc comment's Attacker Focus section. With no attacker using Focus, `focusAttackerIndices` is
  // empty and every new code path below (boost-attack-roll, boost-damage-roll, bought attacks) is a
  // verified no-op, same reasoning as `pmAttackerIndices` above.
  const focusAttackerIndices = focusAttackerIndicesOf(attacks);
  const focusIndexOf = new Map<number, number>(focusAttackerIndices.map((idx, i) => [idx, i]));
  const initialFocusValues = focusAttackerIndices.map((idx) => {
    const focus = Math.floor(attacks.find((a) => (a.attackerIndex ?? 0) === idx)?.attackerFocus ?? 0);
    if (focus > MAX_RESOURCE_POINTS) {
      throw new Error(`attackerFocus=${focus} is unrealistically large (cap: ${MAX_RESOURCE_POINTS})`);
    }
    return focus;
  });

  // Reload: one slot per DISTINCT ranged weapon row with a FINITE reload cap (1 or 2) - a weapon
  // with `reload: Infinity` behaves exactly like melee (unlimited buying) and gets no slot at all.
  // Slots are appended right after every Focus slot, on the SAME `attackerFocusLeft` vector - see
  // `SequenceContext.reloadIndexOf`'s own doc comment for why sharing one vector (rather than
  // threading a second parallel one everywhere) is safe. Empty `reloadWeaponIndices` (no weapon
  // has Reload set) is a verified no-op, same reasoning as `focusAttackerIndices` above.
  const reloadWeaponIndices = attacks
    .map((_, i) => i)
    .filter((i) => attacks[i].type === 'ranged' && Number.isFinite(attacks[i].reload) && (attacks[i].reload ?? 0) > 0);
  const reloadIndexOf = new Map<number, number>(reloadWeaponIndices.map((idx, i) => [idx, focusAttackerIndices.length + i]));
  const initialReloadValues = reloadWeaponIndices.map((idx) => {
    const reload = attacks[idx].reload ?? 0;
    if (!Number.isInteger(reload) || reload < 1 || reload > 2) {
      throw new Error(`reload=${reload} is not a supported finite value (expected 1 or 2)`);
    }
    return reload;
  });
  const initialAttackerFocus = [...initialFocusValues, ...initialReloadValues];

  // Every ACTIVE attack index (in `attacks`, in order) belonging to a given attacker - UNCONDITIONAL
  // on Puppet Master (every attacker, not PM-gated like `pmAttackIndicesByAttacker`) - see
  // `SequenceContext.attackIndicesByAttacker`'s own doc comment for why this can't reuse that map.
  // Filtered by `rowActive`: in a multi-target sequence, a row scoped to a LATER target still sits
  // in `attacks` (just inactive for THIS target's own computation) - counting it here would make
  // `isLastAttackOfAttackerForFocus` miss this target's own true last active row, silently
  // disabling buying for the whole rest of this target's fight. Also correctly keeps a row that's
  // out of range for this target from ever being offered as a bought-attack candidate weapon.
  const attackIndicesByAttacker = new Map<number, number[]>();
  attacks.forEach((a, k) => {
    if (!rowActive[k]) return;
    const idx = a.attackerIndex ?? 0;
    const list = attackIndicesByAttacker.get(idx);
    if (list) list.push(k);
    else attackIndicesByAttacker.set(idx, [k]);
  });

  // Attack profiles depend on the target's CURRENT debuffs (DEF/ARM/status), so they can't be
  // built once per attack like before a target could change mid-sequence - but the number of
  // distinct (autoHit, DEF, ARM, knockedDown, stationary) contexts actually encountered is
  // small, so caching per attack index keeps the expensive dice enumeration from ever repeating.
  const profileCache = new Map<string, AttackProfile>();

  const ctx: SequenceContext = {
    attacks,
    n,
    initialBoxes,
    toughRules,
    healingRules,
    rowActive,
    baseDef,
    baseArm,
    defBonus,
    defBonusPostDispel,
    spellArmBonus,
    spellArmBonusPostDispel,
    nonSpellDefBonus,
    nonSpellDefBonusPostDispel,
    nonSpellArmBonus,
    nonSpellArmBonusPostDispel,
    shieldArmBonus,
    unyielding,
    unyieldingPostDispel,
    carapace,
    carapacePostDispel,
    pmBitOf,
    pmAttackIndicesByAttacker,
    focusIndexOf,
    reloadIndexOf,
    attackIndicesByAttacker,
    profileCache,
    focusPolicyLog: focusAttackerIndices.length > 0 ? { byAttackerAndSituation: new Map(), debuffCausesByAttacker: new Map() } : undefined,
    attackerFocusDownstreamValue: options?.attackerFocusDownstreamValue,
  };



  /**
   * A Rate of Fire attack fires its shot count K (see `rofOutcomes`) ALL decided upfront, before
   * any dice are rolled - so by the time the target is deciding whether to spend Focus/Fury on
   * shot i, it already knows exactly how many shots remain in THIS volley (i < K), not merely an
   * average over an unknown future (see the module doc comment). `shotsValue(s, ...)` is built as
   * a small recursive value function, one memoized "level" per remaining-shot-count s (0..maxShots
   * for this attack), rather than a single blended lookahead: `shotsValue(0, ...)` is exactly
   * "attacks k+1 onward" (`getNextTable`); `shotsValue(s, ...)` for s > 0 is "resolve one more shot
   * of this attack (`attackChainValue`, which already handles that one shot's own Critical Shred
   * chain if any), then `shotsValue(s-1, ...)` afterward". A single cache PER LEVEL s (not one per
   * grid point) is safe and sufficient, exactly like the plain per-attack `shredCache` used to be:
   * `shotsValue(s-1, ...)` is a pure function of (boxes, debuffState, focus, fury) alone, identical
   * no matter which debuffState/grid-point this level was entered from. Returned rather than
   * inlined so the forward pass below can reuse the exact same functions (and their caches) as its
   * own per-shot lookahead, keeping the replayed Focus/Fury policy consistent with what the
   * backward pass actually optimized for. `getNextTable` is a LAZY, memoized accessor (see "Lazy
   * value tables" below) rather than a pre-built `Map` - `shotsValue`'s own base case is exactly
   * the point where "attacks k+1 onward" is first actually needed, so this is where that laziness
   * bottoms out into a real (and then cached) computation.
   */
  function buildShotsValue(
    k: number,
    atk: SequencedAttack,
    getNextTable: (debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]) => ValueTable
  ): (
    shotsRemaining: number,
    debuffState: DebuffState,
    boxes: number,
    focusLeft: number,
    furyLeft: number,
    shieldGuardsLeft: number,
    scapegoatsLeft: number,
    pmMask: number,
    kotdOffLeft: number,
    kotdDefLeft: number,
    attackerFocusLeft: number[],
    sustained: boolean
  ) => [number, number] {
    const maxShots = Math.max(...rofOutcomes(atk).map((o) => o.count));
    const cachesByShotsRemaining: Map<string, [number, number]>[] = Array.from({ length: maxShots + 1 }, () => new Map());

    function shotsValue(
      shotsRemaining: number,
      debuffState: DebuffState,
      boxes: number,
      focusLeft: number,
      furyLeft: number,
      shieldGuardsLeft: number,
      scapegoatsLeft: number,
      pmMask: number,
      kotdOffLeft: number,
      kotdDefLeft: number,
      attackerFocusLeft: number[],
      sustained: boolean
    ): [number, number] {
      if (shotsRemaining === 0) {
        const table = getNextTable(debuffState, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft);
        return readValueTable(table, boxes, focusLeft, furyLeft, shieldGuardsLeft, scapegoatsLeft);
      }
      // If a kill happens resolving THIS shot, the next target (see `SequenceOptions.attackerFocusDownstreamValue`)
      // would enter at exactly the same `(row, shotsRemaining)` position this row's own bookkeeping
      // already uses elsewhere for a real cross-target handoff (see `computeMultiTargetSequenceOdds`'s
      // own `nextInjection` construction) - `shotsRemaining - 1 === 0` means this was the row's own
      // last shot (next row fresh), otherwise the row itself continues with that many shots still owed.
      const downstreamShotsRemaining = shotsRemaining - 1;
      const downstreamRow = downstreamShotsRemaining === 0 ? k + 1 : k;
      // `shotsRemaining === maxShots` is always the OUTERMOST call for this row (the entry point
      // built by `getValueTableAt[k]`'s own `rofDist.reduce(...)`) - i.e. genuinely about to
      // resolve this row's own first shot. See `withChargeBoost`'s own doc comment.
      return attackChainValue(
        ctx,
        k,
        shotsRemaining === maxShots ? withChargeBoost(atk) : atk,
        atk,
        debuffState,
        boxes,
        focusLeft,
        furyLeft,
        shieldGuardsLeft,
        scapegoatsLeft,
        pmMask,
        kotdOffLeft,
        kotdDefLeft,
        attackerFocusLeft,
        shotsRemaining - 1,
        sustained,
        MAX_SHRED_DEPTH,
        (b, d, f, fu, sg, sc, m, o, dk, afl, sus) => shotsValue(shotsRemaining - 1, d, b, f, fu, sg, sc, m, o, dk, afl, sus),
        cachesByShotsRemaining[shotsRemaining],
        downstreamRow,
        downstreamShotsRemaining
      );
    }

    return shotsValue;
  }

  /**
   * Attacker Focus's "buy an extra melee attack" ladder - the value of everything AFTER attacker
   * `attackerIndex`'s own last configured row, as a function of how much Focus that ONE attacker
   * still has left (every other coordinate - debuffState, the target's own resources, pmMask,
   * Knowledge of the Damned charges, every OTHER attacker's own Focus slot - is already fixed by
   * the caller). Shaped like `buildShotsValue`'s own `shotsValue(shotsRemaining, ...)` ladder
   * (`boughtTable(0, ...)` bottoms out at `getNextTable`), but choosing a WEAPON at each level (the
   * best of the attacker's own melee candidates, or stopping) instead of resolving one fixed
   * attack, and recursing on the ACTUAL resulting Focus count (`afl[slot]`) rather than a fixed
   * decrement - a bought shot can ALSO spend Focus boosting its own attack/damage roll (Phase 2),
   * so "how much is left after this bought shot" isn't always exactly one less. Buying is naturally
   * bounded by `focusLeft` itself (<= `MAX_RESOURCE_POINTS`), so no separate cap is needed.
   *
   * Each candidate weapon is resolved via `attackChainValue` with `shotsRemainingThisRow: 0` (a
   * bought attack is always a standalone singleton, never part of a Rate of Fire volley) - it goes
   * through the FULL pipeline (Tough/Rapid Healing/target Focus-Fury/Shield Guard/Critical
   * Shred/Sustained Attack/this attacker's own further boost choices all apply normally, since a
   * bought attack is a genuine attack), returning `[survivalValue, expectedBoxes]` (see
   * `outcomeScore`'s own doc comment). Picks the BEST candidate (stop, or one of the melee weapons)
   * via `isBetterForAttacker` on a `[survivalValue, expectedBoxes, weaponPow]` triple - survival
   * first, then the genuinely-downstream `expectedBoxes` as a tiebreak (this is what makes the
   * buy-vs-boost decision damage-aware, not just destroy-chance-aware - a user-reported bug where
   * spending Focus buying a whole extra attack kept losing to boosting a single roll's damage, even
   * when destroying the target was already impossible either way, because `expectedBoxes` used to
   * be a MYOPIC "boxes right after this one hit" number with no visibility into what a saved point
   * could still buy), then weapon POW as a final tiebreak between two otherwise-identical
   * candidates. "stop" uses `-Infinity` as its own POW, so a real weapon always wins a stop/weapon
   * tie at that third level - this is what makes buying never lose to stopping on a tie without a
   * special-cased exemption: firing another attack can only ever add non-negative expected damage
   * on top of whatever "stop" nets, on BOTH the survival and expectedBoxes axes, so a real weapon's
   * triple can never score worse than `[stopSurvival, stopBoxes, -Infinity]` (see
   * `resolveBoughtAttacksForward`'s identical comparison, which must stay in lockstep since it
   * replays the SAME policy this table encodes).
   *
   * Deliberate scope cut: a bought attack reuses its weapon's own row index for Puppet Master/
   * Offensive Knowledge of the Damned eligibility - exactly right for Puppet Master (a pure mask
   * check, unaffected by which instance of the row spends the token) but can slightly mis-estimate
   * Offensive Knowledge of the Damned's own "reserve" heuristic (it sees whatever rows originally
   * followed this weapon's row, not "nothing else, this is the last roll of the fight"). Narrow,
   * and only affects that heuristic's own accuracy - never the bought attack's own hit/damage math,
   * nor how much it consumes/produces target-side resources.
   *
   * Returns `nextTable` (the `getNextTable`-shaped accessor, wired into `buildShotsValue` for this
   * attacker's own last row) alongside `valueAt` (the read-through `ExtendedValueLookup` view of
   * the SAME ladder - "value of playing this ladder optimally from here, including further buying")
   * and `stopValueAt` (a read-through of the ORIGINAL, UNWRAPPED `getNextTable` - "value of
   * genuinely stopping, no more buying at all"). The forward pass (`resolveBoughtAttacksForward`)
   * needs BOTH, not just `valueAt`: comparing a candidate weapon's own value against `valueAt`
   * itself would be comparing against an already-optimal (possibly-still-buying) baseline instead
   * of a genuine "stop" baseline - the same two roles `boughtTable`'s own fill function below keeps
   * separate (`getNextTable` for its `best` baseline vs recursing into itself for continued buying).
   */
  function buildBoughtAttacksValue(
    attackerIndex: number,
    getNextTable: (debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]) => ValueTable,
    // The `row` a later multi-target target would enter at if a bought shot HERE ends up being the
    // one that kills the current target - `shotsRemaining` is always 0 there (a bought attack is
    // always a standalone singleton, see this function's own doc comment), so only `row` varies:
    // the mid-sequence hook (this attacker's own last configured row `k`) passes `k + 1` (the SAME
    // row a normal last-shot-of-the-row death would hand off to); the true terminal ladder (rooted
    // at `getValueTableAt[n]`) passes `n` itself, since further buying there always re-enters the
    // exact same terminal marker (see `postSequenceBuyingDestroyMass`/`RowInjection.row === n`).
    downstreamRow: number
  ): {
    nextTable: (debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]) => ValueTable;
    valueAt: ExtendedValueLookup;
    stopValueAt: ExtendedValueLookup;
  } {
    const slot = ctx.focusIndexOf.get(attackerIndex)!;
    // A ranged weapon is a candidate once it has a Reload value at all (1, 2, or Infinity) -
    // `reloadSlot`/the per-weapon gate below is what actually enforces a FINITE cap; `Infinity`
    // gets no slot (see `SequenceContext.reloadIndexOf`) and so is never gated, exactly like melee.
    const candidateWeapons = (ctx.attackIndicesByAttacker.get(attackerIndex) ?? []).filter((w) => {
      const a = ctx.attacks[w];
      return a.type === 'melee' || (a.type === 'ranged' && (a.reload ?? 0) > 0);
    });
    const tableCachesByFocusLeft: Map<string, ValueTable>[] = Array.from({ length: MAX_RESOURCE_POINTS + 1 }, () => new Map());
    // One attackChainValue cache PER (focus level, weapon) - never shared across different weapons
    // at the same level, since attackChainValue's own cache key doesn't include `k`/the weapon
    // index (safe everywhere else in this file because a single cache is always scoped to one
    // fixed `k` already - see buildShotsValue). Sharing one cache across multiple weapons here
    // would let one weapon's cached value get silently returned for a different weapon's query.
    const chainCachesByFocusLeftAndWeapon: Map<number, Map<string, [number, number]>>[] = Array.from({ length: MAX_RESOURCE_POINTS + 1 }, () => new Map());

    function boughtTable(focusLeftHere: number, debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]): ValueTable {
      const key = tableKey(debuffState, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft);
      const cache = tableCachesByFocusLeft[focusLeftHere];
      const cached = cache.get(key);
      if (cached) return cached;

      const table = buildValueTable(initialBoxes, maxFocus, maxFury, maxShieldGuards, maxScapegoats, (boxes, focus, fury, shieldGuards, scapegoats) => {
        const stopFocusLeft = attackerFocusLeft.slice();
        stopFocusLeft[slot] = focusLeftHere;
        let best = readValueTable(getNextTable(debuffState, pmMask, kotdOffLeft, kotdDefLeft, stopFocusLeft), boxes, focus, fury, shieldGuards, scapegoats);
        let bestAdjusted = withAttackerFocusValue(ctx, best[0], downstreamRow, 0, stopFocusLeft);
        let bestWeapon = -1;

        if (focusLeftHere > 0) {
          for (const w of candidateWeapons) {
            // This weapon's own Reload cap (if any) exhausted - a melee/Infinity-reload weapon has
            // no slot here and is never gated, only a finite-Reload ranged weapon can skip.
            const reloadSlot = ctx.reloadIndexOf.get(w);
            if (reloadSlot !== undefined && attackerFocusLeft[reloadSlot] <= 0) continue;
            const spentFocusLeft = attackerFocusLeft.slice();
            spentFocusLeft[slot] = focusLeftHere - 1;
            if (reloadSlot !== undefined) spentFocusLeft[reloadSlot] -= 1;

            let weaponCache = chainCachesByFocusLeftAndWeapon[focusLeftHere].get(w);
            if (!weaponCache) {
              weaponCache = new Map<string, [number, number]>();
              chainCachesByFocusLeftAndWeapon[focusLeftHere].set(w, weaponCache);
            }
            const value = attackChainValue(
              ctx, w, attacks[w], attacks[w], debuffState, boxes, focus, fury, shieldGuards, scapegoats,
              pmMask, kotdOffLeft, kotdDefLeft, spentFocusLeft, 0, false, MAX_SHRED_DEPTH,
              (b, d, f, fu, sg, sc, m, o, dk, afl) => readValueTable(boughtTable(afl[slot], d, m, o, dk, afl), b, f, fu, sg, sc),
              weaponCache,
              downstreamRow, 0
            );
            const adjustedValue = withAttackerFocusValue(ctx, value[0], downstreamRow, 0, spentFocusLeft);
            // 3-level lexicographic comparison via the SAME `isBetterForAttacker` the rest of the
            // pipeline uses: survival value first, then the now-genuinely-downstream `expectedBoxes`
            // (`value[1]`/`best[1]` - see `outcomeScore`'s own doc comment for why this used to be
            // myopic and silently biased this exact comparison toward NOT buying), then weapon POW as
            // a final tiebreak between two otherwise-identical candidates. "stop" uses `-Infinity` as
            // its own POW so a real weapon always wins a stop/weapon tie at that third level - this
            // is what makes buying never lose to stopping on a tie (firing another attack can only
            // ever add non-negative expected damage on top of whatever "stop" nets, on BOTH axes, so
            // `[adjustedValue, value[1], pow]` can never score worse than `[bestAdjusted, best[1],
            // -Infinity]` for "stop") without needing a special-cased exemption the way an earlier,
            // narrower fix here used to (see `resolveBoughtAttacksForward`'s identical comparison,
            // which must stay in lockstep since it replays the SAME policy this table encodes).
            const isBetter = isBetterForAttacker(
              [adjustedValue, value[1], attacks[w].pow],
              [bestAdjusted, best[1], bestWeapon === -1 ? -Infinity : attacks[bestWeapon].pow]
            );
            if (isBetter) {
              best = value;
              bestAdjusted = adjustedValue;
              bestWeapon = w;
            }
          }
        }

        return best;
      });

      cache.set(key, table);
      return table;
    }

    const nextTable = (debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]) =>
      boughtTable(attackerFocusLeft[slot], debuffState, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft);
    const valueAt: ExtendedValueLookup = (boxes, debuffState, focus, fury, shieldGuards, scapegoats, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft) =>
      readValueTable(nextTable(debuffState, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft), boxes, focus, fury, shieldGuards, scapegoats);
    const stopValueAt: ExtendedValueLookup = (boxes, debuffState, focus, fury, shieldGuards, scapegoats, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft) =>
      readValueTable(getNextTable(debuffState, pmMask, kotdOffLeft, kotdDefLeft, attackerFocusLeft), boxes, focus, fury, shieldGuards, scapegoats);

    return { nextTable, valueAt, stopValueAt };
  }

  // --- Backward induction ---
  // getValueTableAt[k](debuffState, pmMask, kotdOffLeft, kotdDefLeft) gives one (boxes x focus x
  // fury) table, giving P(survive attacks[k..n-1] onward | state), playing the optimal Focus/Fury
  // policy. getValueTableAt[n] is the base case: no attacks left, so any alive state has already
  // survived - the SAME table regardless of state, built once and shared, never keyed at all.
  //
  // Lazy value tables: earlier versions of this engine eagerly built a table for EVERY reachable
  // debuffState (via a dedicated `computeReachableDebuffStates` precomputation pass) x every
  // `pmMask`/`kotdOffLeft`/`kotdDefLeft` combination, at every step k, before any of it was known
  // to be needed. Once Knowledge of the Damned's charge counters made that cross product genuinely
  // large (up to 11 x 11 per debuffState x mask), most of that eager work turned out to be wasted:
  // a short sequence can never actually reach a state that has spent more charges than it has had
  // rolls, for instance, so entire slices of the grid were built and then never read. Each
  // `getValueTableAt[k]` below is instead a memoized accessor (`cache`, one `Map` per k, replacing
  // the old eager `valueTables[k]` Map one-for-one) that builds a table THE FIRST TIME it's asked
  // for a given `(debuffState, pmMask, kotdOffLeft, kotdDefLeft)` tuple, and returns the cached
  // table on every later ask - so only combinations some real branch of the computation actually
  // reaches ever get built at all, and each still only ever gets built once. This is exactly the
  // same "compute on demand, remember it" idea `attackChainValue`'s own `cache` parameter already
  // uses one level down - just applied to the (boxes x focus x fury) table as a whole instead of a
  // single number. Building the accessors bottom-up (`k = n` down to `0`, same order as before)
  // still matters: `getValueTableAt[k]`'s own build step calls `shotsValueByAttack[k]`, which in
  // turn calls `getValueTableAt[k + 1]` at its own base case - so accessors must exist before a
  // LATER one's build step can call into them, even though no actual TABLE gets built until the
  // forward simulation below first asks for one.
  const baseValueTable = buildValueTable(initialBoxes, maxFocus, maxFury, maxShieldGuards, maxScapegoats, (boxes) => [1, boxes]);
  const getValueTableAt: ((debuffState: DebuffState, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[]) => ValueTable)[] = new Array(n + 1);
  getValueTableAt[n] = () => baseValueTable;

  // Attacker Focus's own "keep buying after every configured row is done" ladder - deliberately
  // SEPARATE from `boughtAttacksValueAtByAttacker` below (built per-attacker at THAT attacker's own
  // last configured row, which can sit strictly before `n` when a LATER row belongs to a different,
  // non-Focus-enabled attacker - wrong to reuse here, since that ladder still expects those later
  // rows to fire). This one is always rooted at the true terminal table (`getValueTableAt[n]`,
  // "nothing else happens") and exists purely for `RowInjection.row === n` mass arriving from an
  // EARLIER multi-target target - an attacker who already exhausted every configured row against
  // that earlier target, but still has Focus left over, gets one more chance to keep buying against
  // THIS target instead of that leftover Focus silently vanishing (see the module doc comment's
  // Multiple targets / Attacker Focus sections, and `computeMultiTargetSequenceOdds`'s own routing
  // of such entries into `ownInjection` only when they carry spendable Focus). Chained
  // attacker-by-attacker in a fixed (ascending index) order, exactly like the normal per-row hook
  // chains through `getValueTableAt[k+1]` - each later attacker's own "stop" baseline is "the
  // earlier attacker already bought optimally", not the bare terminal table. A complete no-op
  // (empty map) whenever no attacker has Focus active, and never touched at all unless a `row: n`
  // injection actually exists (never true for a plain single-target call).
  const terminalBoughtLookups = new Map<number, { valueAt: ExtendedValueLookup; stopValueAt: ExtendedValueLookup }>();
  {
    let chainTable = getValueTableAt[n];
    for (const attackerIdx of [...ctx.focusIndexOf.keys()].sort((a, b) => a - b)) {
      const bought = buildBoughtAttacksValue(attackerIdx, chainTable, n);
      terminalBoughtLookups.set(attackerIdx, { valueAt: bought.valueAt, stopValueAt: bought.stopValueAt });
      chainTable = bought.nextTable;
    }
  }

  // Built once per attack as the backward pass reaches it, then reused by the forward pass below.
  const shotsValueByAttack: ((shotsRemaining: number, debuffState: DebuffState, boxes: number, focusLeft: number, furyLeft: number, shieldGuardsLeft: number, scapegoatsLeft: number, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[], sustained: boolean) => [number, number])[] =
    new Array(n);

  // Attacker Focus's own "buy an extra attack" ladder, one per focus-enabled attacker, built once
  // at that attacker's own last-configured-row boundary and reused (its `valueAt`/`stopValueAt`) by
  // the forward pass at that exact same boundary - see `buildBoughtAttacksValue`'s own doc comment.
  const boughtAttacksValueAtByAttacker = new Map<number, { valueAt: ExtendedValueLookup; stopValueAt: ExtendedValueLookup }>();

  for (let k = n - 1; k >= 0; k--) {
    const atk = attacks[k];
    if (!rowActive[k]) {
      // No-op row for this target (weapon out of range - see the module doc comment's "Multiple
      // targets" section): "attacks k..n-1" is worth exactly what "attacks k+1..n-1" is worth, so
      // alias straight through rather than building a table nobody needs.
      getValueTableAt[k] = getValueTableAt[k + 1];
      continue;
    }
    const attackerIdx = atk.attackerIndex ?? 0;
    let nextTableForShots = getValueTableAt[k + 1];
    if (ctx.focusIndexOf.has(attackerIdx) && isLastAttackOfAttackerForFocus(ctx, k, atk)) {
      const bought = buildBoughtAttacksValue(attackerIdx, getValueTableAt[k + 1], k + 1);
      nextTableForShots = bought.nextTable;
      boughtAttacksValueAtByAttacker.set(attackerIdx, { valueAt: bought.valueAt, stopValueAt: bought.stopValueAt });
    }
    const shotsValue = buildShotsValue(k, atk, nextTableForShots);
    shotsValueByAttack[k] = shotsValue;
    const rofDist = rofOutcomes(atk);
    const cache = new Map<string, ValueTable>();

    getValueTableAt[k] = (debuffState, mask, off, def, attackerFocusLeft) => {
      const key = tableKey(debuffState, mask, off, def, attackerFocusLeft);
      const cached = cache.get(key);
      if (cached) return cached;
      const table = buildValueTable(initialBoxes, maxFocus, maxFury, maxShieldGuards, maxScapegoats, (boxes, focus, fury, shieldGuards, scapegoats) => {
        let survivalSum = 0;
        let boxesSum = 0;
        for (const { count, probability } of rofDist) {
          const [survival, boxesRemaining] = shotsValue(count, debuffState, boxes, focus, fury, shieldGuards, scapegoats, mask, off, def, attackerFocusLeft, false);
          survivalSum += probability * survival;
          boxesSum += probability * boxesRemaining;
        }
        return [survivalSum, boxesSum];
      });
      cache.set(key, table);
      return table;
    };
  }

  return {
    ctx,
    n,
    initialBoxes,
    maxFocus,
    maxFury,
    maxShieldGuards,
    maxScapegoats,
    maxKotdOff,
    maxKotdDef,
    rowActive,
    injectionsByRow,
    startsKnockedDown,
    focusIndexOf,
    initialAttackerFocus,
    getValueTableAt,
    shotsValueByAttack,
    boughtAttacksValueAtByAttacker,
    terminalBoughtLookups,
  };
}

/**
 * Runs the full sequence: backward-induction to find the true-optimal Focus/Fury/... policy (via
 * `buildSequenceEngine`), then a forward replay of that exact policy to produce step-by-step stats,
 * the final destroy chance, and the Focus strategy summary data.
 */
export function computeSequenceOdds(
  attacks: SequencedAttack[],
  target: SequenceTarget,
  onProgress?: (fraction: number) => void,
  options?: SequenceOptions
): SequenceResult {
  const engine = buildSequenceEngine(attacks, target, options);
  const {
    ctx,
    n,
    initialBoxes,
    maxFocus,
    maxFury,
    maxShieldGuards,
    maxScapegoats,
    maxKotdOff,
    maxKotdDef,
    rowActive,
    injectionsByRow,
    startsKnockedDown,
    focusIndexOf,
    initialAttackerFocus,
    shotsValueByAttack,
    boughtAttacksValueAtByAttacker,
    terminalBoughtLookups,
  } = engine;

  /**
   * Forward-simulation counterpart of `buildShotsValue`: fires attack `k`'s full Rate of Fire
   * volley starting from `initialDist`, splitting each incoming state's probability mass across
   * every possible shot count (`rofDist`), then resolving that many `resolveAttackChainForward`
   * calls in sequence per branch - each shot's survivors becoming the next shot's starting
   * distribution WITHIN THAT SAME branch, exactly mirroring `shotsValue`'s own per-branch
   * recursion above (so `bestAction`'s Focus/Fury lookahead, called from inside
   * `resolveAttackChainForward`, sees the correct value for "however many shots THIS branch's own
   * K actually leaves remaining", not a blended average). `shotStats[shotIndex - 1]` is THAT shot
   * index's own `ShotStats` accumulator (shared across every `count` branch that reaches this far -
   * see `SequenceShotResult`'s doc comment) - before resolving a given shot index, the incoming
   * `current` map's probability is summed into that shot's own `occursMass` (the mass that actually
   * attempts it), then `resolveAttackChainForward` adds its `hitMass`/`critMass`/`damageMass` on top.
   */
  function resolveRofAttackForward(
    k: number,
    atk: SequencedAttack,
    initialDist: Map<string, { state: FwdState; probability: number }>,
    shotsValue: (shotsRemaining: number, debuffState: DebuffState, boxes: number, focusLeft: number, furyLeft: number, shieldGuardsLeft: number, scapegoatsLeft: number, pmMask: number, kotdOffLeft: number, kotdDefLeft: number, attackerFocusLeft: number[], sustained: boolean) => [number, number],
    shotStats: ShotStats[],
    destroyedByShotsRemaining: DestroyedAccumulator[],
    next: Map<string, { state: FwdState; probability: number }>,
    partialInjections: RowInjection[]
  ): void {
    /** Resolves exactly `count` sequential shots of this row's weapon starting from `initial`,
     *  feeding survivors of the LAST shot into `next` - shared by every branch below (a normally
     *  ROF-rolled count, or a fixed count resumed mid-volley via `partialInjections` - see the
     *  module doc comment's "Multiple targets" section), since both are just "some number of this
     *  row's own shots, resolved in sequence" once `count` itself is already known.
     *
     *  `reportOffset` is where this volley's OWN first shot lands in `shotStats`/the returned
     *  `SequenceStepResult.shots[]` (absolute-position-indexed, `shotStats.length` = this row's
     *  overall max shot count). For a normal branch that's always 0 (shot 1 IS absolute shot 1).
     *  For a `partialInjections` branch there's no single true absolute position (different
     *  original ROF branches can reach the SAME `shotsRemaining` at different absolute shot
     *  indices) - it's reported as if resuming at the position that leaves exactly this many shots
     *  before the row's own maximum possible count ends, i.e. `shotStats.length - count`. This is a
     *  reporting simplification only (which `shots[]` ROW a mid-volley handoff's stats land in) -
     *  it never affects `shotsRemainingAfter`, `shotsValue`, or `destroyedByShotsRemaining` below,
     *  which stay exactly correct regardless of `reportOffset`. */
    const resolveVolley = (initial: Map<string, { state: FwdState; probability: number }>, count: number, reportOffset: number): void => {
      let current = initial;
      for (let i = 1; i <= count; i++) {
        const entry = shotStats[reportOffset + i - 1];
        for (const { probability } of current.values()) entry.occursMass += probability;

        const shotsRemainingAfter = count - i;
        const isLastShot = i === count;
        // Mirrors `shotsValue`'s own backward-pass computation of "where the next target would
        // enter if a kill happens resolving THIS shot" - see that function's own comment.
        const downstreamShotsRemaining = shotsRemainingAfter;
        const downstreamRow = downstreamShotsRemaining === 0 ? k + 1 : k;
        const shredCache = new Map<string, [number, number]>();
        const survivors = new Map<string, { state: FwdState; probability: number }>();
        const valueAt: ExtendedValueLookup = (b, d, f, fu, sg, sc, m, o, dk, afl, sus) => shotsValue(shotsRemainingAfter, d, b, f, fu, sg, sc, m, o, dk, afl, sus);

        // `i === 1 && reportOffset === 0` is this row's own genuine first shot: a fresh volley
        // (not `partialInjections`, which by construction always resumes mid-volley - at least one
        // shot already fired - see this function's own doc comment) starting its very first shot.
        // `resolveAttackChainForward` itself decides, per Shred depth, whether to actually apply
        // the boost (`atk` passed here always stays the true base) - see its own doc comment.
        const isFirstShot = i === 1 && reportOffset === 0;
        for (const { state, probability } of current.values()) {
          resolveAttackChainForward(
            ctx,
            k,
            atk,
            false,
            isFirstShot,
            state.debuffState,
            state.boxes,
            state.focusLeft,
            state.furyLeft,
            state.shieldGuardsLeft,
            state.scapegoatsLeft,
            state.pmMask,
            state.kotdOffLeft,
            state.kotdDefLeft,
            state.attackerFocusLeft,
            shotsRemainingAfter,
            state.sustained,
            probability,
            valueAt,
            shredCache,
            entry,
            isLastShot ? next : survivors,
            destroyedByShotsRemaining[shotsRemainingAfter],
            downstreamRow,
            downstreamShotsRemaining
          );
        }

        current = survivors;
      }
    };

    for (const { count, probability: rofP } of rofOutcomes(atk)) {
      // `initialDist` is the PREVIOUS row's own ending distribution (plus any fresh mass injected
      // right before this row for a newly-engaged target - see computeSequenceOdds) - `sustained`
      // must never carry forward into a new row's volley, so every copied state is reset to
      // `sustained: false` here, regardless of what it was (see the module doc comment's
      // "Sustained Attack" section).
      const current = new Map<string, { state: FwdState; probability: number }>();
      for (const { state, probability } of initialDist.values()) {
        const p = probability * rofP;
        if (p <= 0) continue;
        const freshState: FwdState = { ...state, sustained: false };
        const key = fwdKey(freshState);
        const existing = current.get(key);
        if (existing) existing.probability += p;
        else current.set(key, { state: freshState, probability: p });
      }
      resolveVolley(current, count, 0);
    }

    // Mid-volley handoff from an earlier target's own destroyed mass (see the module doc comment's
    // "Multiple targets" section): each entry resumes THIS row's own weapon with a FIXED,
    // already-known shot count (no fresh ROF roll - `RowInjection`'s own doc comment explains why),
    // starting from a completely fresh state (full boxes, no debuffs, full resources) rather than
    // `initialDist` (which is mass already alive from earlier rows of THIS target's own fight -
    // irrelevant to a target that's only just now coming under fire).
    for (const { shotsRemaining, probability, attackerFocusRemaining } of partialInjections) {
      if (probability <= 0 || shotsRemaining <= 0) continue;
      const state = attackerFocusRemaining ? freshStateWithFocus(attackerFocusRemaining) : initialState;
      resolveVolley(new Map([[fwdKey(state), { state, probability }]]), shotsRemaining, shotStats.length - shotsRemaining);
    }
  }

  /**
   * Forward-simulation counterpart of `buildBoughtAttacksValue`: replays the SAME "buy or stop, and
   * with which weapon" policy the backward pass computed, for the mass now sitting in `dist` (this
   * attacker's own last configured row has just fully resolved). A bought attack's own destroy mass
   * is folded into `destroyedByShotsRemaining[0]` by the caller (the same bucket a normal
   * last-shot kill uses - see multi-target.ts's own `RowInjection` handoff, which only
   * distinguishes "died on this row's own last shot" from "died mid-volley"; a bought attack always
   * happens after the volley's very last shot). Bought attacks aren't reported as their own
   * `SequenceStepResult`/shot entries (see the module doc comment's UI/reporting gap note) - this
   * only needs `dist` itself to come out correct (boxes/debuffState/every resource, post-buying) so
   * the next real row's own forward step starts from the right distribution. Mirrors
   * `resolveAttackChainForward`'s own depth-loop shape (merge states by key per level BEFORE
   * resolving the next one, not per-branch recursion), looping over "this attacker's own remaining
   * Focus" instead of Critical Shred depth - each state independently stops once IT runs out of
   * Focus or the "stop" candidate wins for it, so different branches can buy different amounts.
   */
  function resolveBoughtAttacksForward(
    attackerIndex: number,
    dist: Map<string, { state: FwdState; probability: number }>,
    valueAt: ExtendedValueLookup,
    stopValueAt: ExtendedValueLookup,
    // See `buildBoughtAttacksValue`'s own `downstreamRow` doc comment - must match whatever that
    // call was built with, since this replays the SAME policy for real forward-pass reporting.
    downstreamRow: number
  ): { dist: Map<string, { state: FwdState; probability: number }>; destroyed: DestroyedAccumulator } {
    const slot = ctx.focusIndexOf.get(attackerIndex)!;
    const candidateWeapons = (ctx.attackIndicesByAttacker.get(attackerIndex) ?? []).filter((w) => {
      const a = attacks[w];
      return a.type === 'melee' || (a.type === 'ranged' && (a.reload ?? 0) > 0);
    });
    const destroyed: DestroyedAccumulator = { mass: 0, byFocus: new Map() };
    const result = new Map<string, { state: FwdState; probability: number }>();
    let current = dist;

    while (current.size > 0) {
      const continuing = new Map<string, { state: FwdState; probability: number }>();

      for (const { state, probability: p0 } of current.values()) {
        if (p0 <= 0) continue;

        const stopValue = stopValueAt(
          state.boxes, state.debuffState, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
          state.pmMask, state.kotdOffLeft, state.kotdDefLeft, state.attackerFocusLeft, false
        );

        let bestWeapon = -1;
        let bestBoxes = stopValue[1];
        let bestAdjusted = withAttackerFocusValue(ctx, stopValue[0], downstreamRow, 0, state.attackerFocusLeft);
        let bestSpentFocusLeft: number[] | undefined;
        if (state.attackerFocusLeft[slot] > 0) {
          for (const w of candidateWeapons) {
            const reloadSlot = ctx.reloadIndexOf.get(w);
            if (reloadSlot !== undefined && state.attackerFocusLeft[reloadSlot] <= 0) continue;
            const spentFocusLeft = state.attackerFocusLeft.slice();
            spentFocusLeft[slot] -= 1;
            if (reloadSlot !== undefined) spentFocusLeft[reloadSlot] -= 1;
            // A fresh cache per weapon here (not shared across the loop, and not the same cache
            // `resolveAttackChainForward` uses below for the actually-chosen weapon) - reusing one
            // cache across DIFFERENT weapons would let one weapon's cached value get silently
            // returned for a different weapon's query, since `attackChainValue`'s own cache key
            // doesn't include `k`/the weapon index (see `buildBoughtAttacksValue`'s own doc comment
            // for why that's normally safe and why it wouldn't be here).
            const value = attackChainValue(
              ctx, w, attacks[w], attacks[w], state.debuffState, state.boxes, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
              state.pmMask, state.kotdOffLeft, state.kotdDefLeft, spentFocusLeft, 0, false, MAX_SHRED_DEPTH, valueAt, new Map<string, [number, number]>(),
              downstreamRow, 0
            );
            const adjustedValue = withAttackerFocusValue(ctx, value[0], downstreamRow, 0, spentFocusLeft);
            // Must stay in lockstep with `buildBoughtAttacksValue`'s own identical
            // `[survivalValue, expectedBoxes, weaponPow]` comparison via `isBetterForAttacker` - see
            // that function's own doc comment for the full reasoning (this is a forward replay of
            // the SAME policy, not an independent decision).
            const isBetter = isBetterForAttacker(
              [adjustedValue, value[1], attacks[w].pow],
              [bestAdjusted, bestBoxes, bestWeapon === -1 ? -Infinity : attacks[bestWeapon].pow]
            );
            if (isBetter) {
              bestAdjusted = adjustedValue;
              bestBoxes = value[1];
              bestWeapon = w;
              bestSpentFocusLeft = spentFocusLeft;
            }
          }
        }

        if (bestWeapon === -1) {
          const key = fwdKey(state);
          const existing = result.get(key);
          if (existing) existing.probability += p0;
          else result.set(key, { state, probability: p0 });
          continue;
        }

        recordFocusPolicy(ctx, attackerIndex, state.debuffState, 'buy', true, p0, attacks[bestWeapon].label, attacks[bestWeapon].type);

        const spentFocusLeft = bestSpentFocusLeft!;
        const shredCache = new Map<string, [number, number]>();
        const boughtStats: ShotStats = { hitMass: 0, critMass: 0, damageMass: 0, occursMass: 0 };
        resolveAttackChainForward(
          ctx, bestWeapon, attacks[bestWeapon], true, false, state.debuffState, state.boxes, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
          state.pmMask, state.kotdOffLeft, state.kotdDefLeft, spentFocusLeft, 0, false, p0, valueAt, shredCache, boughtStats, continuing, destroyed,
          downstreamRow, 0
        );
      }

      current = continuing;
    }

    return { dist: result, destroyed };
  }

  // --- Forward simulation, replaying the policy above to get step-by-step stats ---
  // `dist` starts EMPTY (not pre-seeded with probability 1) - all of a target's mass, including
  // today's default single-target case, enters exclusively through the `injection` mechanism below
  // (defaulting to `[{ row: 0, shotsRemaining: 0, probability: 1 }]`, i.e. "100% fresh before row
  // 0" - see the module doc comment's "Multiple targets" section). Seeding it here TOO would
  // double-count that same mass once row 0's own injection merge runs.
  let dist = new Map<string, { state: FwdState; probability: number }>();
  const initialDebuffs = startsKnockedDown ? { ...INITIAL_DEBUFFS, knockedDown: true } : INITIAL_DEBUFFS;
  // Every "enter fresh" state (target 0's own default injection, a later multi-target target's own
  // fresh-row entry, or a mid-volley resume's own starting point) shares this SAME shape except for
  // `attackerFocusLeft` - see `freshStateWithFocus`, which an injection's own `attackerFocusRemaining`
  // (carried forward from an earlier target - see RowInjection's doc comment) can override.
  const freshStateWithFocus = (attackerFocusLeft: number[]): FwdState => ({
    boxes: initialBoxes,
    debuffState: initialDebuffs,
    focusLeft: maxFocus,
    furyLeft: maxFury,
    shieldGuardsLeft: maxShieldGuards,
    scapegoatsLeft: maxScapegoats,
    pmMask: 0,
    kotdOffLeft: maxKotdOff,
    kotdDefLeft: maxKotdDef,
    attackerFocusLeft,
    sustained: false,
  });
  const initialState = freshStateWithFocus(initialAttackerFocus);

  const steps: SequenceStepResult[] = [];
  let cumulativeDestroy = 0;
  const postSequenceBuyingDestroyMass: { attackerFocusRemaining: number[]; probability: number }[] = [];

  for (let k = 0; k < n; k++) {
    const atk = attacks[k];

    if (!rowActive[k]) {
      // No-op row for this target (see the module doc comment's "Multiple targets" section) -
      // `dist` passes through unchanged, contributing no shots and no destroy chance.
      const expectedBoxesRemaining = [...dist.values()].reduce((acc, { state, probability }) => acc + state.boxes * probability, 0);
      steps.push({
        attack: atk,
        shots: [],
        destroyChanceAtThisStep: 0,
        cumulativeDestroyChance: cumulativeDestroy,
        expectedBoxesRemaining,
        destroyChanceByShotsRemaining: [],
        destroyMassByShotsRemainingAndFocus: [],
      });
      onProgress?.((k + 1) / n);
      continue;
    }

    const shotsValue = shotsValueByAttack[k];
    const maxShots = Math.max(...rofOutcomes(atk).map((o) => o.count));

    // Fresh mass ("enter this row completely fresh, roll its own ROF count") merges into the SAME
    // mass `dist` already carries forward from earlier rows before the normal per-K-branch split;
    // a mid-volley resume ("this many of this row's own shots still owed, no fresh ROF roll") is
    // handled separately inside resolveRofAttackForward - see RowInjection's doc comment.
    const rowInjections = injectionsByRow.get(k) ?? [];
    const freshInjections = rowInjections.filter((inj) => inj.shotsRemaining === 0);
    const partialInjections = rowInjections.filter((inj) => inj.shotsRemaining > 0);

    const enteringDist = new Map(dist);
    // Grouped by `attackerFocusRemaining` (defaulting to this call's own configured
    // `initialAttackerFocus`) rather than summed into one blob - two fresh-entry injections can
    // carry DIFFERENT Focus remaining (mass that reached this target via different earlier-target
    // branches), each needing its own distinct starting `FwdState` - see RowInjection's doc comment.
    for (const inj of freshInjections) {
      if (inj.probability <= 0) continue;
      const state = inj.attackerFocusRemaining ? freshStateWithFocus(inj.attackerFocusRemaining) : initialState;
      const key = fwdKey(state);
      const existing = enteringDist.get(key);
      enteringDist.set(key, { state, probability: (existing?.probability ?? 0) + inj.probability });
    }

    const next = new Map<string, { state: FwdState; probability: number }>();
    const shotStats: ShotStats[] = Array.from({ length: maxShots }, () => ({ hitMass: 0, critMass: 0, damageMass: 0, occursMass: 0 }));
    const destroyedByShotsRemaining: DestroyedAccumulator[] = Array.from({ length: maxShots }, () => ({ mass: 0, byFocus: new Map() }));
    // Includes `partialInjections`' own mass too, even though it never enters `enteringDist` (it
    // resolves via its own synthetic branches inside resolveRofAttackForward, not the normal
    // rofOutcomes split) - otherwise a row entered ENTIRELY via a mid-volley handoff would divide
    // occursChance by zero alive mass despite 100% of this target's mass genuinely being present.
    let aliveMass = 0;
    for (const { probability } of enteringDist.values()) aliveMass += probability;
    for (const { probability } of partialInjections) aliveMass += probability;

    resolveRofAttackForward(k, atk, enteringDist, shotsValue, shotStats, destroyedByShotsRemaining, next, partialInjections);

    const attackerIdx = atk.attackerIndex ?? 0;
    const boughtLookups = boughtAttacksValueAtByAttacker.get(attackerIdx);
    let afterBuying = next;
    if (boughtLookups && isLastAttackOfAttackerForFocus(ctx, k, atk)) {
      const bought = resolveBoughtAttacksForward(attackerIdx, next, boughtLookups.valueAt, boughtLookups.stopValueAt, k + 1);
      afterBuying = bought.dist;
      mergeDestroyed(destroyedByShotsRemaining[0], bought.destroyed);
    }

    const destroyChanceAtThisStep = destroyedByShotsRemaining.reduce((sum, d) => sum + d.mass, 0);
    cumulativeDestroy += destroyChanceAtThisStep;
    dist = afterBuying;

    const expectedBoxesRemaining = [...dist.values()].reduce(
      (acc, { state, probability }) => acc + state.boxes * probability,
      0
    );

    const shots: SequenceShotResult[] = shotStats.map((s) => ({
      occursChance: aliveMass > 0 ? s.occursMass / aliveMass : 0,
      hitChance: s.occursMass > 0 ? s.hitMass / s.occursMass : 0,
      critChance: s.occursMass > 0 ? s.critMass / s.occursMass : 0,
      averageDamage: s.occursMass > 0 ? s.damageMass / s.occursMass : 0,
    }));

    const destroyMassByShotsRemainingAndFocus: { shotsRemaining: number; attackerFocusRemaining: number[]; probability: number }[] = [];
    destroyedByShotsRemaining.forEach((d, shotsRemaining) => {
      for (const { attackerFocusRemaining, mass } of d.byFocus.values()) {
        destroyMassByShotsRemainingAndFocus.push({ shotsRemaining, attackerFocusRemaining, probability: mass });
      }
    });

    steps.push({
      attack: atk,
      shots,
      destroyChanceAtThisStep,
      cumulativeDestroyChance: cumulativeDestroy,
      expectedBoxesRemaining,
      destroyChanceByShotsRemaining: destroyedByShotsRemaining.map((d) => d.mass),
      destroyMassByShotsRemainingAndFocus,
    });

    onProgress?.((k + 1) / n);
  }

  // `RowInjection.row === n` mass (see `terminalBoughtLookups` above): an attacker who already
  // exhausted every configured row against an EARLIER multi-target target, but still has Focus left
  // over, entering THIS target completely fresh - not "row 0 fresh" (that would let every OTHER
  // row fire again, which is wrong, every row already had its turn), just this attacker's own
  // remaining Focus getting one more chance to buy attacks here. A no-op whenever no such injection
  // exists (every existing single-target call, and every multi-target call with no Focus active).
  const rowNInjections = injectionsByRow.get(n) ?? [];
  if (rowNInjections.length > 0) {
    let postBuyingDist = new Map<string, { state: FwdState; probability: number }>();
    for (const inj of rowNInjections) {
      if (inj.probability <= 0) continue;
      const state = freshStateWithFocus(inj.attackerFocusRemaining ?? initialAttackerFocus);
      const key = fwdKey(state);
      const existing = postBuyingDist.get(key);
      if (existing) existing.probability += inj.probability;
      else postBuyingDist.set(key, { state, probability: inj.probability });
    }
    for (const attackerIdx of [...ctx.focusIndexOf.keys()].sort((a, b) => a - b)) {
      const lookups = terminalBoughtLookups.get(attackerIdx)!;
      const bought = resolveBoughtAttacksForward(attackerIdx, postBuyingDist, lookups.valueAt, lookups.stopValueAt, n);
      postBuyingDist = bought.dist;
      for (const { attackerFocusRemaining, mass } of bought.destroyed.byFocus.values()) {
        postSequenceBuyingDestroyMass.push({ attackerFocusRemaining, probability: mass });
      }
      cumulativeDestroy += bought.destroyed.mass;
    }
    for (const { state, probability } of postBuyingDist.values()) {
      const key = fwdKey(state);
      const existing = dist.get(key);
      if (existing) existing.probability += probability;
      else dist.set(key, { state, probability });
    }
  }

  const survivalByBoxes = new Map<number, number>();
  for (const { state, probability } of dist.values()) {
    survivalByBoxes.set(state.boxes, (survivalByBoxes.get(state.boxes) ?? 0) + probability);
  }
  const survivalDistribution = [...survivalByBoxes.entries()]
    .map(([boxes, probability]) => ({ boxes, probability }))
    .sort((a, b) => a.boxes - b.boxes);

  // Seeded from `focusIndexOf` (every Focus-enabled attacker), not just `focusPolicyLog`'s own
  // recorded events - an attacker whose true-optimal policy never once found spending worthwhile
  // (see `summarizeFocusStrategy`'s "rarely worth it" fallback) would otherwise be silently
  // indistinguishable from an attacker with no Focus configured at all.
  const weaponTalliesFor = (byWeapon: Map<string, FocusPolicyTally> | undefined): FocusWeaponTally[] | undefined =>
    byWeapon && [...byWeapon.entries()].map(([weaponLabel, tally]) => ({ weaponLabel, ...tally }));
  const focusStrategy: FocusStrategyEntry[] = [...focusIndexOf.keys()].map((attackerIndex) => {
    const bySituation = ctx.focusPolicyLog?.byAttackerAndSituation.get(attackerIndex);
    const debuffCauses = ctx.focusPolicyLog?.debuffCausesByAttacker.get(attackerIndex);
    return {
      attackerIndex,
      healthy: weaponTalliesFor(bySituation?.get('healthy')),
      debuffed: weaponTalliesFor(bySituation?.get('debuffed')),
      debuffCauses: debuffCauses && debuffCauses.size > 0 ? [...debuffCauses] : undefined,
    };
  });

  return { steps, finalDestroyChance: cumulativeDestroy, survivalDistribution, focusStrategy, postSequenceBuyingDestroyMass };
}

// --- Interactive Focus decision tree: point-query API ---
//
// Everything below answers ONE question at a time - "given this exact state, what does the
// true-optimal policy recommend for the upcoming roll, and what does each possible outcome lead
// to" - reusing `chooseAttackerAttackBoost`/`resolveAttackerDamageBoostChoice` (via
// `resolveAttackChainForward`'s own `onBoostDecision`/`onBranch` observers, see their doc comments)
// rather than any new scoring logic. This is deliberately NOT a full forward replay: it never sums
// probability mass across a whole distribution the way `computeSequenceOdds`'s own forward pass
// does - `queryFocusTreeNode` is called once per node the player actually clicks into, lazily,
// exactly like `getValueTableAt` only builds a table the first time it's actually asked for (see
// the module doc comment's "Lazy value tables" section).
//
// A Rate of Fire row's own random extra shot count (`SequencedAttack.rof`) is resolved as its own
// `'rofRoll'` node, right at that row's own fresh entry, BEFORE any attack/damage dice - matching
// the real tabletop rule and the module doc comment's own "Rate of Fire" section (the whole volley's
// shot count is common knowledge the moment ROF is rolled, before the target ever gets to react to
// shot 1). See `queryRofRoll`.
//
// Buying extra attacks with leftover Focus, once an attacker's own last configured row is done, is
// its own `'buyDecision'` node (see `queryBuyDecision`) - reusing `boughtAttacksValueAtByAttacker`'s
// `valueAt`/`stopValueAt` and the exact `[survivalValue, expectedBoxes, weaponPow]` comparison via
// `isBetterForAttacker` that `resolveBoughtAttacksForward` itself replays, so the recommendation can
// never drift from what the real forward pass actually does. A bought attack's own roll
// (`queryBoughtRoll`) loops back to the SAME buy decision afterward (`pendingBuyForAttacker`) -
// buying can repeat while Focus remains, exactly like the real policy.
//
// Handing a target's own unresolved rows/shots off to the NEXT target in a multi-target sequence
// (`focus-tree.ts`, layered on top of this single-target module) only ever happens via a `'destroyed'`
// bucket's own `destroyedAt` position - matching the tabletop rule precisely ("attacks go against
// the first target until it's destroyed, then spill onto the next", see the module doc comment's
// own "Multiple targets" section): a target that survives every one of its own configured rows never
// hands anything off, regardless of how many later targets exist (`RowInjection`'s own doc comment).
// Deliberate scope cut inherited from there: a weapon scoped EXCLUSIVELY to a later target (never
// even aimed at an earlier one) doesn't surface in this tree at all until that later target is
// reached some other way - the rarer "passthrough" case, not the common sequential-kill flow this
// tree is built around.
//
// Deliberate v1 scope cut: a Critical Shred chain is not expanded into its own nodes - see
// `resolveAttackChainForward`'s `onBranch` doc comment for why a shredding crit still reports as one
// `'crit'` branch.

/** One point in the tree - see `queryFocusTreeNode`. Every field is plain, structured-cloneable
 *  data (no functions) so it can cross a Worker's `postMessage` boundary unchanged - the UI hands
 *  a `next`/`missNext` state straight back on the next click, with no need to interpret it itself. */
export interface RowQueryState {
  /** Index into `attacks[]` of the row about to fire - `>= attacks.length` means every configured
   *  row is already resolved (see the scope-cut note above). */
  row: number;
  /** How many of this row's own shots (including the one about to resolve) are still owed - `0`
   *  paired with `isFirstShot: true` is a special sentinel meaning "entering `row` completely
   *  fresh, real shot count not resolved yet" (the caller building the very first, root query
   *  state should always use this pair) - `queryFocusTreeNode` resolves it into either a concrete
   *  count directly (a plain `attackCount`-only row) or a `'rofRoll'` node (a row with genuine Rate
   *  of Fire randomness) the first time such a state is actually queried. */
  shotsRemainingThisRow: number;
  /** True only for this row's own genuine first shot - see `withChargeBoost`'s own doc comment for
   *  why that matters (Charge/Cavalry Charge's free boost only ever applies there). */
  isFirstShot: boolean;
  /** Set exactly when this state represents "attacker `pendingBuyForAttacker`'s own last configured
   *  row just finished, and it still has Focus left" - `queryFocusTreeNode` checks this FIRST, before
   *  `row`, and returns a `'buyDecision'` node for this attacker instead of proceeding into `row`.
   *  `row` still holds wherever the sequence should resume once buying concludes (via `'stop'`). */
  pendingBuyForAttacker?: number;
  /** Set exactly when this state represents "about to resolve a bought attack with this weapon" (a
   *  `queryBuyDecision` recommendation being followed) - `row` is unused/stale in this case; the
   *  bought attack's own `attackerIndex` comes from `attacks[boughtWeaponRow]` itself. */
  boughtWeaponRow?: number;
  debuffState: DebuffState;
  boxes: number;
  focusLeft: number;
  furyLeft: number;
  shieldGuardsLeft: number;
  scapegoatsLeft: number;
  pmMask: number;
  kotdOffLeft: number;
  kotdDefLeft: number;
  attackerFocusLeft: number[];
  sustained: boolean;
}

/** One damage-outcome bucket within a `RowQueryHitBranch` - a CONTIGUOUS range of resulting boxes
 *  that all lead to the exact same next recommendation (or, for `'destroyed'`, no next state at
 *  all) - see `queryFocusTreeNode`'s own doc comment for why buckets, not one branch per exact
 *  damage value or a single blended average. */
export interface RowQueryBucket {
  boxesRange: [number, number] | 'destroyed';
  /** Conditional on this hit/crit flavor already having happened. */
  probability: number;
  next: RowQueryState | null;
  /** Only set when `boxesRange === 'destroyed'`: the exact `(row, shotsRemaining)` position a LATER
   *  multi-target target would resume at if this target died here, plus this attacker's own
   *  leftover Focus at that moment (mirroring `RowInjection`'s own doc comment) - `focus-tree.ts`
   *  uses this to redirect into the next target instead of treating `'destroyed'` as a dead end,
   *  whenever one exists. Ignored by a genuinely single-target caller. */
  destroyedAt?: { row: number; shotsRemaining: number; attackerFocusLeft: number[] };
}

export interface RowQueryHitBranch {
  flavor: 'hit' | 'crit';
  /** Conditional on this roll happening at all (i.e. reaching this `RowQueryResult`). */
  probability: number;
  /** True-optimal recommendation for THIS flavor's own damage roll - decided once, before the
   *  damage dice are rolled, so it applies to every bucket below uniformly. */
  boostDamageRoll: boolean;
  buckets: RowQueryBucket[];
}

/** One possible total shot count from a Rate of Fire row's own volley - see `queryRofRoll`. */
export interface RowQueryRofBranch {
  count: number;
  probability: number;
  next: RowQueryState;
}

export type RowQueryResult =
  | {
      kind: 'roll';
      row: number;
      attackerIndex: number;
      weaponLabel: string;
      weaponType: AttackType;
      /** False whenever this row's own attacker has no Focus configured at all - the UI uses this
       *  to skip showing boost annotations for a row that was never a real decision. */
      hasFocus: boolean;
      boostAttackRoll: boolean;
      missChance: number;
      missNext: RowQueryState;
      /** Only flavors with nonzero probability - a guaranteed-hit weapon's `'hit'`/`'crit'` split
       *  never includes an impossible flavor at all, rather than a zero-probability placeholder. */
      hitBranches: RowQueryHitBranch[];
    }
  | {
      /** This row's own Rate of Fire roll - see the module doc comment above. Always exactly one
       *  branch per DISTINCT possible total shot count (`rofOutcomes`), e.g. 3 for a `'d3'` weapon,
       *  up to 5 for `'2d3'` - never one branch per die face, matching `rofOutcomes`'s own already-
       *  collapsed distribution. */
      kind: 'rofRoll';
      row: number;
      attackerIndex: number;
      weaponLabel: string;
      weaponType: AttackType;
      branches: RowQueryRofBranch[];
    }
  | {
      /** Attacker `attackerIndex`'s own "buy another attack, or stop?" decision, right after its
       *  own last configured row - see the module doc comment above and `queryBuyDecision`. Not an
       *  interactive CHOICE for the player (the true-optimal policy already picked one side) - the
       *  UI just shows the recommendation and a single "continue" click into `next`. */
      kind: 'buyDecision';
      attackerIndex: number;
      /** This attacker's own remaining Focus at the moment of this decision. */
      focusLeft: number;
      recommendation: { weaponLabel: string; weaponType: AttackType } | 'stop';
      next: RowQueryState;
    }
  | {
      /** A non-Focus prefix's own randomness genuinely changed what happens next - see
       *  `resolveNonFocusPrefix`'s own doc comment for why this is rare (most non-Focus rows are
       *  small next to the target's own box count, so every reachable path agrees on the next
       *  recommendation and this node is skipped entirely). Buckets exactly like a hit/crit
       *  branch's own damage buckets - grouped by resulting boxes, never by raw hit/miss/crit. */
      kind: 'priorOutcomeSplit';
      buckets: RowQueryBucket[];
    }
  | {
      /** Reached via a non-Focus prefix whose OWN randomness certainly destroys the target before
       *  any further Focus decision could ever come up - `destroyedAt` mirrors `RowQueryBucket`'s
       *  own field, letting a multi-target caller (`focus-tree.ts`) still redirect into the next
       *  target correctly, exactly as if this had surfaced as an ordinary bucket. */
      kind: 'destroyed';
      destroyedAt: { row: number; shotsRemaining: number; attackerFocusLeft: number[] };
    }
  | { kind: 'endOfRows' };

function rowQueryStateKey(state: RowQueryState): string {
  return `${state.pendingBuyForAttacker ?? ''}|${state.boughtWeaponRow ?? ''}|${state.row}|${state.shotsRemainingThisRow}|${state.isFirstShot}|${debuffKey(state.debuffState)}|${state.boxes}|${state.focusLeft}|${state.furyLeft}|${state.shieldGuardsLeft}|${state.scapegoatsLeft}|${state.pmMask}|${state.kotdOffLeft}|${state.kotdDefLeft}|${state.attackerFocusLeft.join(',')}|${state.sustained}`;
}

/** A shallow summary of a `RowQueryResult`'s own DECISION fields, ignoring its own `buckets`/
 *  `missNext` (i.e. ignoring everything further downstream) - used by `bucketHitOutcomes` to decide
 *  whether two different damage values lead to a meaningfully different next recommendation, without
 *  needing their full downstream trees to already match exactly (which would fragment buckets far
 *  more than the recommendation itself actually changes). */
function rowQuerySignature(result: RowQueryResult): string {
  if (result.kind === 'endOfRows') return 'endOfRows';
  if (result.kind === 'destroyed') return 'destroyed';
  if (result.kind === 'rofRoll') return `rofRoll|${result.row}`;
  if (result.kind === 'buyDecision') return `buyDecision|${result.attackerIndex}|${result.recommendation === 'stop' ? 'stop' : result.recommendation.weaponLabel}`;
  // A `priorOutcomeSplit` is already the "genuine disagreement" fallback one level down - treated as
  // always its own distinct signature (never silently merged into a sibling) rather than trying to
  // compare two splits' own nested buckets for equivalence.
  if (result.kind === 'priorOutcomeSplit') return `priorOutcomeSplit|${JSON.stringify(result.buckets.map((b) => [b.boxesRange, b.next?.row, b.next?.boxes]))}`;
  return `roll|${result.row}|${result.boostAttackRoll}|${result.hitBranches.map((b) => `${b.flavor}:${b.boostDamageRoll}`).join(',')}`;
}

/** Groups a hit/crit flavor's own finitely-many damage outcomes into buckets by resulting
 *  recommendation - see `RowQueryBucket`'s own doc comment. `outcomes` must already be sorted by
 *  `fwd.boxes` ascending (equivalently, damage descending) so equal-signature runs are contiguous.
 *  `downstreamRow`/`downstreamShotsRemaining` are the SAME pair the roll itself was resolved with -
 *  attached to the `'destroyed'` bucket (if any) as `destroyedAt`, since every destroyed outcome
 *  here shares the identical position regardless of which exact damage value caused it. */
function bucketHitOutcomes(
  engine: SequenceEngine,
  attacks: SequencedAttack[],
  outcomes: { fwd: FwdState | null; destroyed: boolean; probability: number; resultingAttackerFocusLeft: number[] }[],
  toNextState: (fwd: FwdState) => RowQueryState,
  cache: Map<string, RowQueryResult>,
  downstreamRow: number,
  downstreamShotsRemaining: number
): RowQueryBucket[] {
  const destroyedOutcomes = outcomes.filter((o) => o.destroyed);
  const destroyedProbability = destroyedOutcomes.reduce((sum, o) => sum + o.probability, 0);
  const survivors = outcomes
    .filter((o): o is { fwd: FwdState; destroyed: boolean; probability: number; resultingAttackerFocusLeft: number[] } => !o.destroyed && o.fwd !== null)
    .map((o) => ({ fwd: o.fwd, probability: o.probability }))
    .sort((a, b) => a.fwd.boxes - b.fwd.boxes);

  const buckets: RowQueryBucket[] = [];
  let current: { min: number; max: number; probability: number; signature: string; next: RowQueryState } | null = null;
  for (const { fwd, probability } of survivors) {
    const nextState = toNextState(fwd);
    const signature = rowQuerySignature(queryFocusTreeNode(engine, attacks, nextState, cache));
    if (current && current.signature === signature) {
      current.max = fwd.boxes;
      current.probability += probability;
    } else {
      if (current) buckets.push({ boxesRange: [current.min, current.max], probability: current.probability, next: current.next });
      current = { min: fwd.boxes, max: fwd.boxes, probability, signature, next: nextState };
    }
  }
  if (current) buckets.push({ boxesRange: [current.min, current.max], probability: current.probability, next: current.next });
  if (destroyedProbability > 0) {
    // Attack-roll boost is decided once per roll, damage-roll boost once per flavor - every entry
    // here (already filtered to one flavor by the caller) shares the identical resulting Focus, so
    // the first one is representative of all of them.
    buckets.push({
      boxesRange: 'destroyed',
      probability: destroyedProbability,
      next: null,
      destroyedAt: { row: downstreamRow, shotsRemaining: downstreamShotsRemaining, attackerFocusLeft: destroyedOutcomes[0].resultingAttackerFocusLeft },
    });
  }
  return buckets;
}

/**
 * The interactive Focus decision tree's own entry point: given a `SequenceEngine` (`buildSequenceEngine`)
 * and a single concrete state, returns the true-optimal policy's recommendation for the upcoming
 * roll and the states each possible outcome leads to - see this section's own module-level doc
 * comment for the full design and current scope cuts. `cache` is optional (a fresh one is created
 * when omitted) but should be REUSED across every call belonging to one top-level query session
 * (e.g. one Worker instance's lifetime) - `bucketHitOutcomes` recurses into this function once per
 * distinct damage value to compute bucket boundaries, and without memoization that recursion is
 * exponential in tree depth; with it, total work is bounded by the same (boxes x resources) state
 * space `getValueTableAt` already covers, since the underlying value tables are already built.
 */
/** True when `atk` has at least one effect that behaves differently on a critical hit than on a
 *  plain hit - as opposed to EVERY attack always having a structurally nonzero chance to crit
 *  regardless of whether that distinction means anything for it. `EffectTrigger`'s own `'hit'` value
 *  applies uniformly to both a plain hit and a crit (a crit is also a hit) - only `'crit'` is
 *  actually crit-SPECIFIC (see `attack-model.ts`'s own `EffectTrigger` doc comment). Used by
 *  `resolveRollOutcomes` to decide whether the interactive Focus decision tree's own roll node needs
 *  a separate 'crit' branch at all, or whether showing one would just be noise (same damage
 *  distribution, same recommendation, same everything a plain hit already has). */
function hasCriticalEffect(atk: SequencedAttack): boolean {
  return (
    !!atk.criticalShred ||
    !!atk.effects?.brutalDamageDice ||
    atk.effects?.armorPiercing === 'crit' ||
    atk.effects?.decapitation === 'crit' ||
    atk.sustainedAttack === 'crit' ||
    !!atk.statEffects?.some((e) => e.trigger === 'crit')
  );
}

/** One row's own raw outcomes from a single call to `resolveAttackChainForward`, before any of it
 *  turns into a displayable `RowQueryResult` - shared by `resolveRollOutcomes` (which turns this
 *  into a visible `'roll'` node) and `resolveNonFocusPrefix` (which needs the SAME raw outcomes but
 *  never builds a node for them at all, since there's no Focus decision to show). Kept as one
 *  function so both paths can never drift on how a roll's own outcomes/boost decisions are computed
 *  or how a not-`hasCriticalEffect` row's crit branch gets folded into hit. */
function collectRowOutcomes(
  engine: SequenceEngine,
  k: number,
  atk: SequencedAttack,
  isBoughtAttack: boolean,
  isFirstShot: boolean,
  state: RowQueryState,
  shotsRemainingThisRow: number,
  outerValueAt: ExtendedValueLookup,
  downstreamRow: number,
  downstreamShotsRemaining: number
): {
  boostAttackRoll: boolean;
  boostDamageRoll: Partial<Record<'hit' | 'crit', boolean>>;
  outcomes: { flavor: 'miss' | 'hit' | 'crit'; fwd: FwdState | null; destroyed: boolean; probability: number; resultingAttackerFocusLeft: number[] }[];
} {
  // Whether this row has ANY effect that behaves differently on a critical hit than on a plain hit
  // (see `hasCriticalEffect`'s own doc comment) - every attack always has a structurally nonzero
  // chance to crit, but a separate 'crit' branch in the tree is only meaningful information when
  // something actually depends on it. When it doesn't, every 'crit' outcome/boost-decision below is
  // folded into 'hit' as it's collected, rather than reported as its own (redundant) branch.
  const critMatters = hasCriticalEffect(atk);
  let boostAttackRoll = false;
  const boostDamageRoll: Partial<Record<'hit' | 'crit', boolean>> = {};
  const outcomes: { flavor: 'miss' | 'hit' | 'crit'; fwd: FwdState | null; destroyed: boolean; probability: number; resultingAttackerFocusLeft: number[] }[] = [];

  resolveAttackChainForward(
    engine.ctx, k, atk, isBoughtAttack, isFirstShot, state.debuffState, state.boxes, state.focusLeft, state.furyLeft,
    state.shieldGuardsLeft, state.scapegoatsLeft, state.pmMask, state.kotdOffLeft, state.kotdDefLeft, state.attackerFocusLeft,
    shotsRemainingThisRow, state.sustained, 1, outerValueAt, new Map(),
    { hitMass: 0, critMass: 0, damageMass: 0, occursMass: 0 },
    new Map(), { mass: 0, byFocus: new Map() },
    downstreamRow, downstreamShotsRemaining,
    (flavor, fwd, destroyed, probability, resultingAttackerFocusLeft) =>
      outcomes.push({ flavor: flavor === 'crit' && !critMatters ? 'hit' : flavor, fwd, destroyed, probability, resultingAttackerFocusLeft }),
    (info, boosted) => {
      if (info.stage === 'attackRoll') boostAttackRoll = boosted;
      else boostDamageRoll[info.flavor === 'crit' && !critMatters ? 'hit' : info.flavor] = boosted;
    }
  );

  return { boostAttackRoll, boostDamageRoll, outcomes };
}

/** Shared by every "resolve one roll and report its outcomes" path (a configured row's own shot, or
 *  a bought attack's singleton roll) - calls `collectRowOutcomes` once, then builds the `'roll'`-
 *  shaped `RowQueryResult` from it, including `bucketHitOutcomes`'s own recursive bucketing. Kept as
 *  one function so the two call sites (`queryFocusTreeNode`, `queryBoughtRoll`) can never drift on
 *  how a roll's outcomes turn into buckets - only how `k`/`shotsRemainingThisRow`/`outerValueAt`/
 *  `downstreamRow` are computed differs between them. */
function resolveRollOutcomes(
  engine: SequenceEngine,
  attacks: SequencedAttack[],
  k: number,
  atk: SequencedAttack,
  isBoughtAttack: boolean,
  isFirstShot: boolean,
  state: RowQueryState,
  shotsRemainingThisRow: number,
  outerValueAt: ExtendedValueLookup,
  downstreamRow: number,
  downstreamShotsRemaining: number,
  toNextState: (fwd: FwdState) => RowQueryState,
  cache: Map<string, RowQueryResult>
): RowQueryResult {
  const { boostAttackRoll, boostDamageRoll, outcomes } = collectRowOutcomes(
    engine, k, atk, isBoughtAttack, isFirstShot, state, shotsRemainingThisRow, outerValueAt, downstreamRow, downstreamShotsRemaining
  );

  const missOutcome = outcomes.find((o) => o.flavor === 'miss');
  const missNext = missOutcome?.fwd ? toNextState(missOutcome.fwd) : toNextState({ ...state, sustained: state.sustained });
  const missChance = missOutcome?.probability ?? 0;

  const hitBranches: RowQueryHitBranch[] = (['hit', 'crit'] as const)
    .map((flavor) => {
      const flavorOutcomes = outcomes.filter((o) => o.flavor === flavor);
      const probability = flavorOutcomes.reduce((sum, o) => sum + o.probability, 0);
      return {
        flavor,
        probability,
        boostDamageRoll: boostDamageRoll[flavor] ?? false,
        buckets: probability > 0 ? bucketHitOutcomes(engine, attacks, flavorOutcomes, toNextState, cache, downstreamRow, downstreamShotsRemaining) : [],
      };
    })
    .filter((b) => b.probability > 0);

  return {
    kind: 'roll',
    row: k,
    attackerIndex: atk.attackerIndex ?? 0,
    weaponLabel: atk.label,
    weaponType: atk.type,
    hasFocus: engine.focusIndexOf.has(atk.attackerIndex ?? 0),
    boostAttackRoll,
    missChance,
    missNext,
    hitBranches,
  };
}

/**
 * Silently resolves EVERY row belonging to an attacker with no Focus configured - there's no boost
 * or buy decision to show at any of them, so instead of a visible `'roll'` node per row (forcing the
 * player to click through hit/miss/crit that changes nothing they can act on), this fully resolves
 * the row (its own Rate of Fire roll and every one of its shots, merging identical resulting states
 * exactly like the real forward pass's own distribution-tracking does - see the module doc comment's
 * "Performance note") and recurses into `queryFocusTreeNode` for whatever comes after, for EACH
 * distinct resulting state.
 *
 * "What matters is the state of the target when the player has to make a choice" - so the results of
 * those recursive calls are grouped by `rowQuerySignature` (the same recommendation-agreement check
 * `bucketHitOutcomes` already uses one level down): when every reachable path through this row (and
 * any FURTHER non-Focus rows it leads into - the recursion naturally keeps going transparently)
 * agrees on what happens next, that ONE shared result is returned directly, as if this row never
 * existed at all. Only when the row's own randomness genuinely changes the next recommendation (a
 * rare case - most non-Focus rows are small next to the target's own box count) does this fall back
 * to a `'priorOutcomeSplit'` node, bucketed by resulting boxes exactly like any other damage bucket -
 * never raw hit/miss/crit buttons for a row nobody can act on.
 */
function resolveNonFocusPrefix(engine: SequenceEngine, attacks: SequencedAttack[], state: RowQueryState, cache: Map<string, RowQueryResult>): RowQueryResult {
  const k = state.row;
  const atk = attacks[k];

  let stillInRowK = new Map<string, { state: RowQueryState; probability: number }>();
  if (state.isFirstShot && state.shotsRemainingThisRow === 0) {
    for (const { count, probability } of rofOutcomes(atk)) {
      const s: RowQueryState = { ...state, shotsRemainingThisRow: count };
      const key = rowQueryStateKey(s);
      const existing = stillInRowK.get(key);
      if (existing) existing.probability += probability;
      else stillInRowK.set(key, { state: s, probability });
    }
  } else {
    stillInRowK.set(rowQueryStateKey(state), { state, probability: 1 });
  }

  const advancedPastRowK = new Map<string, { state: RowQueryState; probability: number }>();
  let destroyedProbability = 0;
  let destroyedAt: { row: number; shotsRemaining: number; attackerFocusLeft: number[] } | undefined;

  while (stillInRowK.size > 0) {
    const nextInRowK = new Map<string, { state: RowQueryState; probability: number }>();
    for (const { state: s, probability: p } of stillInRowK.values()) {
      if (p <= 0) continue;
      const downstreamShotsRemaining = s.shotsRemainingThisRow - 1;
      const downstreamRow = downstreamShotsRemaining === 0 ? k + 1 : k;
      const shotsValue = engine.shotsValueByAttack[k];
      const outerValueAt: ExtendedValueLookup = (b, d, f, fu, sg, sc, m, o, dk, afl, sus) =>
        shotsValue(downstreamShotsRemaining, d, b, f, fu, sg, sc, m, o, dk, afl, sus);
      const { outcomes } = collectRowOutcomes(engine, k, atk, false, s.isFirstShot, s, s.shotsRemainingThisRow, outerValueAt, downstreamRow, downstreamShotsRemaining);

      for (const o of outcomes) {
        const pp = p * o.probability;
        if (pp <= 0) continue;
        if (o.destroyed) {
          destroyedProbability += pp;
          destroyedAt ??= { row: downstreamRow, shotsRemaining: downstreamShotsRemaining, attackerFocusLeft: o.resultingAttackerFocusLeft };
          continue;
        }
        const fwd = o.fwd!;
        const nextState: RowQueryState = {
          row: downstreamRow,
          shotsRemainingThisRow: downstreamShotsRemaining,
          isFirstShot: downstreamShotsRemaining === 0,
          debuffState: fwd.debuffState,
          boxes: fwd.boxes,
          focusLeft: fwd.focusLeft,
          furyLeft: fwd.furyLeft,
          shieldGuardsLeft: fwd.shieldGuardsLeft,
          scapegoatsLeft: fwd.scapegoatsLeft,
          pmMask: fwd.pmMask,
          kotdOffLeft: fwd.kotdOffLeft,
          kotdDefLeft: fwd.kotdDefLeft,
          attackerFocusLeft: fwd.attackerFocusLeft,
          sustained: fwd.sustained,
        };
        // A branch with a shorter Rate of Fire count than another finishes this row (`downstreamRow
        // !== k`) sooner - it must stop looping over row k's own shots immediately rather than
        // being resolved again on a later iteration meant for the still-mid-volley branches.
        const bucket = downstreamRow === k ? nextInRowK : advancedPastRowK;
        const key = rowQueryStateKey(nextState);
        const existing = bucket.get(key);
        if (existing) existing.probability += pp;
        else bucket.set(key, { state: nextState, probability: pp });
      }
    }
    stillInRowK = nextInRowK;
  }

  const groups = new Map<string, { result: RowQueryResult; probability: number; minBoxes: number; maxBoxes: number; sampleNext: RowQueryState }>();
  for (const { state: s, probability } of advancedPastRowK.values()) {
    if (probability <= 0) continue;
    const result = queryFocusTreeNode(engine, attacks, s, cache);
    const signature = rowQuerySignature(result);
    const group = groups.get(signature);
    if (group) {
      group.probability += probability;
      group.minBoxes = Math.min(group.minBoxes, s.boxes);
      group.maxBoxes = Math.max(group.maxBoxes, s.boxes);
    } else {
      groups.set(signature, { result, probability, minBoxes: s.boxes, maxBoxes: s.boxes, sampleNext: s });
    }
  }

  const totalGroups = groups.size + (destroyedProbability > 0 ? 1 : 0);
  if (totalGroups <= 1) {
    if (destroyedProbability > 0) return { kind: 'destroyed', destroyedAt: destroyedAt! };
    return [...groups.values()][0].result;
  }

  const buckets: RowQueryBucket[] = [...groups.values()]
    .sort((a, b) => a.minBoxes - b.minBoxes)
    .map((g) => ({ boxesRange: [g.minBoxes, g.maxBoxes] as [number, number], probability: g.probability, next: g.sampleNext }));
  if (destroyedProbability > 0) {
    buckets.push({ boxesRange: 'destroyed', probability: destroyedProbability, next: null, destroyedAt });
  }
  return { kind: 'priorOutcomeSplit', buckets };
}

/** Attacker `attackerIndex`'s own "buy another attack, or stop?" decision - a direct point-query
 *  mirror of `resolveBoughtAttacksForward`'s own per-state loop body (see that function's doc
 *  comment), reusing the EXACT SAME `[survivalValue, expectedBoxes, weaponPow]` comparison via
 *  `isBetterForAttacker`, `attackChainValue`, and `withAttackerFocusValue` so this can never
 *  recommend something the real forward pass wouldn't. Only resolves ONE buy (not the whole
 *  remaining ladder) - `queryBoughtRoll`'s own `toNextState` loops back here afterward, so the
 *  player clicks through repeated buys one at a time, same as every other roll. */
function queryBuyDecision(engine: SequenceEngine, attacks: SequencedAttack[], state: RowQueryState, attackerIndex: number, cache: Map<string, RowQueryResult>): RowQueryResult {
  const { ctx } = engine;
  const slot = ctx.focusIndexOf.get(attackerIndex);
  const lookups = engine.boughtAttacksValueAtByAttacker.get(attackerIndex);
  const resumeState: RowQueryState = { ...state, pendingBuyForAttacker: undefined };

  if (slot === undefined || !lookups || state.attackerFocusLeft[slot] <= 0) {
    // Nothing to buy here (no melee/reloadable-ranged candidate weapon ever got a ladder built for
    // this attacker, or its own Focus is already spent) - resume wherever the sequence was headed.
    return queryFocusTreeNode(engine, attacks, resumeState, cache);
  }

  const candidateWeapons = (ctx.attackIndicesByAttacker.get(attackerIndex) ?? []).filter((w) => {
    const a = attacks[w];
    return a.type === 'melee' || (a.type === 'ranged' && (a.reload ?? 0) > 0);
  });
  const ownRows = ctx.attackIndicesByAttacker.get(attackerIndex) ?? [];
  const downstreamRow = (ownRows.length > 0 ? Math.max(...ownRows) : -1) + 1;

  const stopValue = lookups.stopValueAt(
    state.boxes, state.debuffState, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
    state.pmMask, state.kotdOffLeft, state.kotdDefLeft, state.attackerFocusLeft, state.sustained
  );
  let bestWeapon = -1;
  let bestBoxes = stopValue[1];
  let bestAdjusted = withAttackerFocusValue(ctx, stopValue[0], downstreamRow, 0, state.attackerFocusLeft);
  let bestSpentFocusLeft: number[] | undefined;

  for (const w of candidateWeapons) {
    const reloadSlot = ctx.reloadIndexOf.get(w);
    if (reloadSlot !== undefined && state.attackerFocusLeft[reloadSlot] <= 0) continue;
    const spentFocusLeft = state.attackerFocusLeft.slice();
    spentFocusLeft[slot] -= 1;
    if (reloadSlot !== undefined) spentFocusLeft[reloadSlot] -= 1;
    const value = attackChainValue(
      ctx, w, attacks[w], attacks[w], state.debuffState, state.boxes, state.focusLeft, state.furyLeft, state.shieldGuardsLeft, state.scapegoatsLeft,
      state.pmMask, state.kotdOffLeft, state.kotdDefLeft, spentFocusLeft, 0, false, MAX_SHRED_DEPTH, lookups.valueAt, new Map(),
      downstreamRow, 0
    );
    const adjustedValue = withAttackerFocusValue(ctx, value[0], downstreamRow, 0, spentFocusLeft);
    const isBetter = isBetterForAttacker(
      [adjustedValue, value[1], attacks[w].pow],
      [bestAdjusted, bestBoxes, bestWeapon === -1 ? -Infinity : attacks[bestWeapon].pow]
    );
    if (isBetter) {
      bestAdjusted = adjustedValue;
      bestBoxes = value[1];
      bestWeapon = w;
      bestSpentFocusLeft = spentFocusLeft;
    }
  }

  if (bestWeapon === -1) {
    return { kind: 'buyDecision', attackerIndex, focusLeft: state.attackerFocusLeft[slot], recommendation: 'stop', next: resumeState };
  }
  const boughtNext: RowQueryState = { ...state, attackerFocusLeft: bestSpentFocusLeft!, pendingBuyForAttacker: undefined, boughtWeaponRow: bestWeapon };
  return {
    kind: 'buyDecision',
    attackerIndex,
    focusLeft: state.attackerFocusLeft[slot],
    recommendation: { weaponLabel: attacks[bestWeapon].label, weaponType: attacks[bestWeapon].type },
    next: boughtNext,
  };
}

/** Resolves one bought attack's own roll (`state.boughtWeaponRow`) - always a standalone singleton,
 *  never part of a Rate of Fire volley (mirrors `buildBoughtAttacksValue`'s own doc comment) - using
 *  the SAME `boughtAttacksValueAtByAttacker` ladder `queryBuyDecision` compared candidates against
 *  as this roll's own `outerValueAt`, so further buying after this one is valued consistently.
 *  Afterward, `toNextState` routes back to `pendingBuyForAttacker` - buying can repeat while Focus
 *  remains, exactly like the real policy. */
function queryBoughtRoll(engine: SequenceEngine, attacks: SequencedAttack[], state: RowQueryState, weaponRow: number, cache: Map<string, RowQueryResult>): RowQueryResult {
  const { ctx } = engine;
  const atk = attacks[weaponRow];
  const attackerIndex = atk.attackerIndex ?? 0;
  const lookups = engine.boughtAttacksValueAtByAttacker.get(attackerIndex)!;
  const ownRows = ctx.attackIndicesByAttacker.get(attackerIndex) ?? [];
  const downstreamRow = (ownRows.length > 0 ? Math.max(...ownRows) : -1) + 1;

  const toNextState = (fwd: FwdState): RowQueryState => ({
    row: state.row,
    shotsRemainingThisRow: 0,
    isFirstShot: false,
    pendingBuyForAttacker: attackerIndex,
    debuffState: fwd.debuffState,
    boxes: fwd.boxes,
    focusLeft: fwd.focusLeft,
    furyLeft: fwd.furyLeft,
    shieldGuardsLeft: fwd.shieldGuardsLeft,
    scapegoatsLeft: fwd.scapegoatsLeft,
    pmMask: fwd.pmMask,
    kotdOffLeft: fwd.kotdOffLeft,
    kotdDefLeft: fwd.kotdDefLeft,
    attackerFocusLeft: fwd.attackerFocusLeft,
    sustained: fwd.sustained,
  });

  return resolveRollOutcomes(engine, attacks, weaponRow, atk, true, false, state, 0, lookups.valueAt, downstreamRow, 0, toNextState, cache);
}

export function queryFocusTreeNode(
  engine: SequenceEngine,
  attacks: SequencedAttack[],
  state: RowQueryState,
  cache: Map<string, RowQueryResult> = new Map()
): RowQueryResult {
  const key = rowQueryStateKey(state);
  const cached = cache.get(key);
  if (cached) return cached;
  // Placeholder while `queryFocusTreeNode` itself is mid-computation, in case a pathological cycle
  // ever occurred (it shouldn't - boxes only ever decreases or the row only ever advances) - avoids
  // infinite recursion turning into a stack overflow with no diagnostic.
  cache.set(key, { kind: 'endOfRows' });

  if (state.pendingBuyForAttacker !== undefined) {
    const result = queryBuyDecision(engine, attacks, state, state.pendingBuyForAttacker, cache);
    cache.set(key, result);
    return result;
  }
  if (state.boughtWeaponRow !== undefined) {
    const result = queryBoughtRoll(engine, attacks, state, state.boughtWeaponRow, cache);
    cache.set(key, result);
    return result;
  }

  let k = state.row;
  while (k < engine.n && !engine.rowActive[k]) k++;
  if (k >= engine.n) {
    const result: RowQueryResult = { kind: 'endOfRows' };
    cache.set(key, result);
    return result;
  }

  const atk = attacks[k];
  const attackerIndex = atk.attackerIndex ?? 0;

  if (!engine.focusIndexOf.has(attackerIndex)) {
    // This row's own attacker has no Focus configured at all - there's no boost/buy decision to
    // show here or at any row it leads into, so resolve it (and any further non-Focus rows)
    // silently instead - see `resolveNonFocusPrefix`'s own doc comment.
    const result = resolveNonFocusPrefix(engine, attacks, { ...state, row: k }, cache);
    cache.set(key, result);
    return result;
  }

  // Entering `row` completely fresh (see `RowQueryState.shotsRemainingThisRow`'s own doc comment) -
  // resolve its real shot count before anything else, since Rate of Fire's own extra shots are
  // decided by a single roll BEFORE any attack/damage dice (see the module doc comment above).
  // `rofOutcomes` already collapses to one certain outcome for a plain `attackCount`-only row, so
  // only a genuine multi-outcome distribution surfaces as its own `'rofRoll'` node.
  if (state.isFirstShot && state.shotsRemainingThisRow === 0) {
    const dist = rofOutcomes(atk);
    if (dist.length > 1) {
      const branches: RowQueryRofBranch[] = dist.map(({ count, probability }) => ({
        count,
        probability,
        next: { ...state, shotsRemainingThisRow: count },
      }));
      const result: RowQueryResult = { kind: 'rofRoll', row: k, attackerIndex, weaponLabel: atk.label, weaponType: atk.type, branches };
      cache.set(key, result);
      return result;
    }
    state = { ...state, shotsRemainingThisRow: dist[0].count };
  }

  const shotsValue = engine.shotsValueByAttack[k];
  const downstreamShotsRemaining = state.shotsRemainingThisRow - 1;
  const downstreamRow = downstreamShotsRemaining === 0 ? k + 1 : k;
  const outerValueAt: ExtendedValueLookup = (b, d, f, fu, sg, sc, m, o, dk, afl, sus) =>
    shotsValue(downstreamShotsRemaining, d, b, f, fu, sg, sc, m, o, dk, afl, sus);

  const toNextState = (fwd: FwdState): RowQueryState => {
    const base: RowQueryState = {
      row: downstreamRow,
      // `0` here is exactly the "fresh, unresolved" sentinel this function's own top checks for -
      // a genuine mid-row continuation always has `downstreamShotsRemaining > 0` instead.
      shotsRemainingThisRow: downstreamShotsRemaining,
      isFirstShot: downstreamShotsRemaining === 0,
      debuffState: fwd.debuffState,
      boxes: fwd.boxes,
      focusLeft: fwd.focusLeft,
      furyLeft: fwd.furyLeft,
      shieldGuardsLeft: fwd.shieldGuardsLeft,
      scapegoatsLeft: fwd.scapegoatsLeft,
      pmMask: fwd.pmMask,
      kotdOffLeft: fwd.kotdOffLeft,
      kotdDefLeft: fwd.kotdDefLeft,
      attackerFocusLeft: fwd.attackerFocusLeft,
      sustained: fwd.sustained,
    };
    // This row was attacker `attackerIndex`'s own last configured (active) row for this target, and
    // it still has Focus left - defer into a buy decision before whatever comes next (see the module
    // doc comment above and `queryBuyDecision`), exactly where the backward pass's own
    // `isLastAttackOfAttackerForFocus` boundary sits.
    if (downstreamShotsRemaining === 0 && engine.focusIndexOf.has(attackerIndex) && isLastAttackOfAttackerForFocus(engine.ctx, k, atk) && fwd.attackerFocusLeft[engine.focusIndexOf.get(attackerIndex)!] > 0) {
      return { ...base, pendingBuyForAttacker: attackerIndex };
    }
    return base;
  };

  const result = resolveRollOutcomes(engine, attacks, k, atk, false, state.isFirstShot, state, state.shotsRemainingThisRow, outerValueAt, downstreamRow, downstreamShotsRemaining, toNextState, cache);
  cache.set(key, result);
  return result;
}

/** How much of a situation/phase bucket's own strongest action's mass (across EVERY weapon, not
 *  just one) a weapon's own action needs before it's worth mentioning - see
 *  `summarizeFocusStrategy`'s own doc comment for why this can't be "pick the single biggest one":
 *  the tallies within a weapon are NOT a mutually-exclusive partition (a boost-attack-roll decision
 *  and a boost-damage-roll decision on that SAME roll routinely both fire for the SAME underlying
 *  probability mass), and DIFFERENT weapons' own tallies aren't mutually exclusive either (Focus is
 *  one shared pool, so time spent on one weapon's own roll is time NOT spent on another's). A
 *  50%-of-the-GLOBAL-max threshold is a readable, if inexact, stand-in for "clearly part of the
 *  real strategy" - deliberately computed across every weapon in the bucket at once (not per
 *  weapon), so a weapon with only a sliver of genuinely-reachable mass doesn't get flagged as
 *  "significant" purely because it's the largest of its own small numbers. */
const SIGNIFICANT_ACTION_RATIO = 0.5;

/** Below this, a phase's own local "strongest action" (see `weaponPhrasesForPhase`) is treated as
 *  noise rather than a real recommendation, regardless of how it compares to its (possibly also
 *  tiny) siblings within the same phase. Necessary on top of `SIGNIFICANT_ACTION_RATIO`: a phase
 *  where every weapon's own mass is near 0 (e.g. "initial attacks" for an attacker whose MAT/RAT
 *  already guarantees a hit on every configured weapon, so boosting the attack/damage roll almost
 *  never actually matters) still has SOME weapon with the largest of those near-0 numbers, which
 *  would otherwise trivially "win" its own phase by default and get phrased as confidently as a
 *  genuinely dominant action in the OTHER phase (e.g. "buy attacks with the strongest weapon",
 *  whose own mass - spent from the very same attacker's Focus pool - can be 50-100x larger). A
 *  phase's two "opportunity budgets" genuinely aren't comparable in magnitude (an initial-attack
 *  boost decision is capped at mass 1 - one roll, decided once - while buying/boosting bought
 *  rolls can accumulate mass well past 1 across several bought attacks), so this floor deliberately
 *  stays a small ABSOLUTE cutoff rather than a threshold relative to the other phase's own numbers -
 *  that relative comparison was tried and reverted (see git history) after it silently dropped
 *  legitimate, real advice whenever one phase's mass was just structurally smaller than the other's
 *  (e.g. "sometimes also worth buying more" at 30-something% mass, dwarfed by a mass-1 "always
 *  worth boosting the guaranteed initial roll" in the SAME entry, but still true and worth saying).
 *  Kept low - a `debuffed` situation in particular can legitimately have a real, low-double-digit-
 *  percent mass overall (it's inherently capped by how often the debuff is even reached at all, not
 *  by how good the advice is once there) - so this only ever needs to catch genuine near-zero noise
 *  (a couple of percent or less), not a real but minority branch of the true-optimal policy. */
const PHASE_WORTH_MENTIONING_FLOOR = 0.05;

type FocusAction = 'boostAttack' | 'boostDamage' | 'buy';

function joinPhrases(phrases: string[]): string {
  const nonEmpty = phrases.filter(Boolean);
  if (nonEmpty.length <= 1) return nonEmpty[0] ?? '';
  if (nonEmpty.length === 2) return nonEmpty.join(' and ');
  return `${nonEmpty.slice(0, -1).join(', ')}, and ${nonEmpty.at(-1)}`;
}

/** One weapon's own phrase fragment, e.g. "boost 🗡️ Melee1's initial attack and damage rolls" or
 *  "buy attacks with 🗡️ Melee1 and boost 🗡️ Melee1's attack rolls" (buy clause always FIRST when
 *  both apply, since buying is the step that actually triggers the roll being boosted) -
 *  `weaponType`'s emoji (see `TYPE_EMOJI`) is prefixed onto the weapon's own label everywhere it's
 *  named, so a bullet reads correctly even out of context (e.g. after a "vs Target" prefix has
 *  already used up the sentence's own capitalized start). No separate static "weapon" word is
 *  needed alongside it - an unnamed weapon's own label is already "Weapon N" (see
 *  `toSequencedAttack` in `attack-row.model.ts`), so the emoji+label pair alone already reads as
 *  "buy attacks with 🗡️ Weapon 1" without repeating the word. `phase === 'initial'` names the roll
 *  as "initial" (this weapon's own ONE configured attack, as opposed to one bought later) and, when
 *  only ONE of attack/damage is being boosted, uses singular "roll" - there's exactly one such roll
 *  to boost; `'bought'` stays plural "rolls" regardless (a bought weapon can fire, and so be
 *  boosted, more than once) and never says "initial". */
function phraseForWeapon(weaponLabel: string, weaponType: AttackType, actions: FocusAction[], phase: 'initial' | 'bought'): string {
  const namedWeapon = `${TYPE_EMOJI[weaponType]} ${weaponLabel}`;
  const boostedRolls: string[] = [];
  if (actions.includes('boostAttack')) boostedRolls.push('attack');
  if (actions.includes('boostDamage')) boostedRolls.push('damage');
  const clauses: string[] = [];
  if (actions.includes('buy')) clauses.push(`buy attacks with ${namedWeapon}`);
  if (boostedRolls.length > 0) {
    const rollWord = phase === 'initial' && boostedRolls.length === 1 ? 'roll' : 'rolls';
    const initialWord = phase === 'initial' ? 'initial ' : '';
    clauses.push(`boost ${namedWeapon}'s ${initialWord}${boostedRolls.join(' and ')} ${rollWord}`);
  }
  return joinPhrases(clauses);
}

/** One weapon's own phrase fragment for ONE phase's own mass - `'initial'` reads a weapon's own
 *  configured-attack boost mass (`boostAttackMass`/`boostDamageMass`, no `buy` - buying only ever
 *  happens once configured attacks are done); `'bought'` reads the boost mass recorded on attacks
 *  bought with leftover Focus (`*MassBought`) together with `buyMass` itself, since "buy this
 *  weapon" and "boost the roll you just bought" are both "once you're buying" advice.
 *  `SIGNIFICANT_ACTION_RATIO`'s threshold is computed within this phase's own values only - a
 *  phase's own "which weapon dominates THIS phase" question, independent of the other phase's own
 *  numbers - EXCEPT that the phase's own strongest action must also clear `PHASE_WORTH_MENTIONING_
 *  FLOOR` in absolute terms, or the whole phase is treated as empty (see that constant's doc
 *  comment for why a purely-relative, single-phase comparison isn't enough on its own). Always
 *  returns one entry per weapon in `weaponTallies` (empty `phrase` when it doesn't clear the
 *  threshold), rather than dropping insignificant weapons - callers (the hoist-vs-branch algorithm
 *  in `summarizeFocusStrategy`) need to tell "this weapon reaches this phase but nothing here is
 *  worth doing" (present, empty phrase) apart from "this weapon never reaches this phase/situation
 *  at all" (absent from `weaponTallies` altogether).
 *
 *  A user-reported bug: in the `'bought'` phase, `buy` and the two boost actions used to share ONE
 *  "strongest" pool - but `buyMass` accumulates across however many attacks actually get bought
 *  (can run well past 1.0), while a boost mass is capped at whatever fraction of ONE roll's own
 *  mass gets boosted (at most 1.0, same "opportunity budget" ceiling `PHASE_WORTH_MENTIONING_
 *  FLOOR`'s own doc comment already describes for the initial-vs-bought split) - exactly the same
 *  mismatched-budget problem that split was built to avoid, just recurring one level down, WITHIN
 *  the bought phase itself. Since `buyMass` structurally tends to dominate, a real, substantial
 *  boost-bought mass (e.g. 38% of a weapon's own bought rolls getting a boosted damage roll) could
 *  fall under `SIGNIFICANT_ACTION_RATIO`'s threshold purely because buying alone reached 200%+ of a
 *  single roll's ceiling - silently dropping genuine "boost the attacks you buy too" advice from
 *  the summary even though the underlying policy does exactly that. Fixed by scoring `buy` against
 *  its own strongest-across-weapons pool (still answering "which weapon is worth buying") and the
 *  two boost actions against a SEPARATE pool (still answering "which weapon's roll is worth
 *  boosting"), rather than mixing every candidate from both categories into one comparison. */
function weaponPhrasesForPhase(
  weaponTallies: FocusWeaponTally[] | undefined,
  phase: 'initial' | 'bought'
): { weaponLabel: string; phrase: string }[] {
  if (!weaponTallies || weaponTallies.length === 0) return [];
  const boostAttackOf = (t: FocusWeaponTally) => (phase === 'initial' ? t.boostAttackMass : t.boostAttackMassBought);
  const boostDamageOf = (t: FocusWeaponTally) => (phase === 'initial' ? t.boostDamageMass : t.boostDamageMassBought);
  const strongestBoost = Math.max(0, ...weaponTallies.flatMap((t) => [boostAttackOf(t), boostDamageOf(t)]));
  const boostThreshold = strongestBoost * SIGNIFICANT_ACTION_RATIO;
  const strongestBuy = phase === 'bought' ? Math.max(0, ...weaponTallies.map((t) => t.buyMass)) : 0;
  const buyThreshold = strongestBuy * SIGNIFICANT_ACTION_RATIO;
  return weaponTallies.map((t) => {
    const actions: FocusAction[] = [];
    if (strongestBoost >= PHASE_WORTH_MENTIONING_FLOOR) {
      if (boostAttackOf(t) >= boostThreshold) actions.push('boostAttack');
      if (boostDamageOf(t) >= boostThreshold) actions.push('boostDamage');
    }
    if (phase === 'bought' && strongestBuy >= PHASE_WORTH_MENTIONING_FLOOR && t.buyMass >= buyThreshold) actions.push('buy');
    return { weaponLabel: t.weaponLabel, phrase: actions.length > 0 ? phraseForWeapon(t.weaponLabel, t.weaponType, actions, phase) : '' };
  });
}

/** Joins every weapon's own phrase fragment for one phase into a single sentence, e.g. "boost 🏹
 *  Ranged's attack rolls, boost 🗡️ Melee1's attack and damage rolls, and buy attacks with 🗡️
 *  Melee1". Used for the "buying" phase, which stays ONE combined step in the walkthrough (see
 *  `summarizeFocusStrategy`) rather than being decomposed per weapon the way the "initial
 *  attacks" step is (see `collectInitialAttackLines`) - buying only ever happens at one point in
 *  the sequence (after every configured attack), so there's no earlier/later weapon ordering to
 *  preserve the way there is for each weapon's own configured roll. */
function summarizePhase(weaponTallies: FocusWeaponTally[] | undefined, phase: 'initial' | 'bought'): string {
  return joinPhrases(weaponPhrasesForPhase(weaponTallies, phase).map((f) => f.phrase));
}

function capitalize(s: string): string {
  return s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

/**
 * Builds the "initial attacks" portion of a `summarizeFocusStrategy` walkthrough: one line per
 * weapon (in configured-row order, read off `weaponPhrasesForPhase`'s own array order) whose own
 * advice doesn't depend on target situation - pushed onto `hoisted`, unconditioned - and one line
 * per weapon whose advice genuinely differs, pushed onto whichever of `healthyLines`/
 * `debuffedLines` it actually applies to (so the caller can nest them under an "if Knocked Down" /
 * "if not Knocked Down" branch). A weapon reachable in only ONE of `entry.healthy`/`entry.debuffed`
 * - not just insignificant there, but literally ABSENT (e.g. an attacker's first weapon can never
 * fire while the target is already debuffed, since nothing could have knocked it down before that
 * first roll) - is ALSO hoisted rather than nested: there's no real branch to speak of when a step
 * structurally only ever happens in one situation, and nesting it under "if not Knocked Down"
 * would wrongly imply its advice depends on what happens LATER in the sequence, when really it was
 * already decided before the target's situation could even be in question.
 */
function collectInitialAttackLines(entry: FocusStrategyEntry, hoisted: string[], healthyLines: string[], debuffedLines: string[]): void {
  const healthyFragments = weaponPhrasesForPhase(entry.healthy, 'initial');
  const debuffedFragments = weaponPhrasesForPhase(entry.debuffed, 'initial');
  const healthyPhraseOf = new Map(healthyFragments.map((f) => [f.weaponLabel, f.phrase]));
  const debuffedPhraseOf = new Map(debuffedFragments.map((f) => [f.weaponLabel, f.phrase]));
  const weaponOrder = [
    ...healthyFragments.map((f) => f.weaponLabel),
    ...debuffedFragments.map((f) => f.weaponLabel).filter((label) => !healthyPhraseOf.has(label)),
  ];

  for (const weaponLabel of weaponOrder) {
    const reachesHealthy = healthyPhraseOf.has(weaponLabel);
    const reachesDebuffed = debuffedPhraseOf.has(weaponLabel);
    const healthyPhrase = healthyPhraseOf.get(weaponLabel) ?? '';
    const debuffedPhrase = debuffedPhraseOf.get(weaponLabel) ?? '';
    if (!(reachesHealthy && reachesDebuffed)) {
      const onlyPhrase = healthyPhrase || debuffedPhrase;
      if (onlyPhrase) hoisted.push(onlyPhrase);
      continue;
    }
    if (healthyPhrase === debuffedPhrase) {
      if (healthyPhrase) hoisted.push(healthyPhrase);
    } else {
      if (healthyPhrase) healthyLines.push(healthyPhrase);
      if (debuffedPhrase) debuffedLines.push(debuffedPhrase);
    }
  }
}

/**
 * Turns one attacker's own `FocusStrategyEntry` (raw, probability-weighted tallies recorded during
 * the forward replay - see `recordFocusPolicy`) into a short, player-facing step-by-step
 * walkthrough of the true-optimal Focus policy actually computed - an ordered list of
 * `FocusStrategyItem`s, each either a plain unconditioned step or a branch (`condition` plus its
 * own nested `lines`) for a step whose advice genuinely depends on whether the target ends up
 * Knocked Down/Stationary. A step only gets wrapped in a branch when it actually needs one -
 * `collectInitialAttackLines` hoists any weapon's own configured-attack advice that doesn't vary
 * (or structurally can only ever happen in one situation) into an unconditioned line instead, and
 * the "buying" step (always a single combined step, since it happens once, after every configured
 * attack) is compared the same way: identical (or only reachable in one situation) hoists it as a
 * final unconditioned line; genuinely different appends it to whichever branch(es) it applies to.
 * Never a hand-authored heuristic or raw numbers - which action(s) dominate on which weapon, and
 * whether the policy branches by situation at all, is read directly off whatever
 * `computeSequenceOdds` actually decided for THIS specific attacker/target combination, so two
 * different setups can legitimately produce different walkthroughs. The caller is expected to show
 * the attacker's own name as a heading ABOVE the returned items (one full walkthrough per target
 * the attacker's Focus reaches, since it's one pool spent across the whole sequence - see the
 * module doc comment's Attacker Focus section) rather than repeating it inside the text itself -
 * `targetLabel`, when given (a multi-target sequence), is folded in as a "vs {targetLabel}: "
 * prefix on every unconditioned line's `text` and on each branch's own `condition` (once per
 * branch, not repeated on every one of its nested lines); omit it for a single-target sequence.
 */
const DEBUFF_CAUSE_LABEL: Record<'knockedDown' | 'stationary', string> = { knockedDown: 'Knocked Down', stationary: 'Stationary' };

/** Turns `entry.debuffCauses` into the real debuff name(s) that actually put this attacker's own
 *  decisions into the "debuffed" bucket - "Knocked Down", "Stationary", or "Knocked Down or
 *  Stationary" only when BOTH are genuinely reachable causes for this attacker/target. Falls back
 *  to the umbrella phrase if `debuffCauses` is missing/empty (shouldn't happen whenever the
 *  debuffed bucket has real data, but keeps this defensive rather than producing an empty label). */
function debuffConditionLabel(debuffCauses: readonly ('knockedDown' | 'stationary')[] | undefined): string {
  const names = (debuffCauses ?? []).map((cause) => DEBUFF_CAUSE_LABEL[cause]);
  return names.length > 0 ? names.join(' or ') : 'Knocked Down or Stationary';
}

export function summarizeFocusStrategy(entry: FocusStrategyEntry, targetLabel?: string): readonly FocusStrategyItem[] {
  const prefix = targetLabel ? `vs ${targetLabel}: ` : '';
  const debuffLabel = debuffConditionLabel(entry.debuffCauses);

  const hoisted: string[] = [];
  const healthyLines: string[] = [];
  const debuffedLines: string[] = [];
  collectInitialAttackLines(entry, hoisted, healthyLines, debuffedLines);

  const healthyReachable = !!entry.healthy;
  const debuffedReachable = !!entry.debuffed;
  const healthyBought = summarizePhase(entry.healthy, 'bought');
  const debuffedBought = summarizePhase(entry.debuffed, 'bought');
  let hoistedBought = '';
  if (!(healthyReachable && debuffedReachable)) {
    hoistedBought = healthyBought || debuffedBought;
  } else if (healthyBought === debuffedBought) {
    hoistedBought = healthyBought;
  } else {
    if (healthyBought) healthyLines.push(healthyBought);
    if (debuffedBought) debuffedLines.push(debuffedBought);
  }

  const items: FocusStrategyItem[] = hoisted.map((phrase) => ({ kind: 'line', text: `${prefix}${capitalize(`${phrase}.`)}` }));
  if (debuffedLines.length > 0) {
    items.push({ kind: 'branch', condition: `${prefix}If ${debuffLabel}`, lines: debuffedLines.map((l) => capitalize(`${l}.`)) });
  }
  if (healthyLines.length > 0) {
    items.push({ kind: 'branch', condition: `${prefix}If not ${debuffLabel}`, lines: healthyLines.map((l) => capitalize(`${l}.`)) });
  }
  // Skip a hoisted buying line that reads IDENTICALLY to an already-hoisted initial-attack line
  // (only possible in a single-weapon sequence where boosting is worthwhile but buying never adds
  // anything beyond it) - repeating the exact same sentence twice would look like a copy/paste bug.
  if (hoistedBought && !hoisted.includes(hoistedBought)) {
    items.push({ kind: 'line', text: `${prefix}${capitalize(`${hoistedBought}.`)}` });
  }

  if (items.length === 0) {
    items.push({ kind: 'line', text: `${prefix}${capitalize('rarely worth spending Focus here.')}` });
  }
  return items;
}
