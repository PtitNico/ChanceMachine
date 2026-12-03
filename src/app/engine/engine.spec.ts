import { describe, expect, it } from 'vitest';
import { probabilityAtLeast, probabilityOfDouble, rerollPoolOnceIfBelow, rollDicePool } from './dice-pool';
import { computeAttackOdds } from './attack-model';
import {
  chanceToDestroyAllTargets,
  computeMultiTargetSequenceOdds,
  computeSequenceOdds,
  estimateSequenceComplexity,
  RowQueryState,
  SequencedAttack,
  SequenceStepResult,
  SequenceTarget,
  buildSequenceEngine,
  queryFocusTree,
  queryFocusTreeNode,
  summarizeFocusStrategy,
} from './sequence';

/** Reconstructs the old row-level UNCONDITIONAL total average damage (summed across every shot in
 *  a weapon's own volley) from the new per-shot `shots[]` breakdown - each shot's own
 *  `averageDamage` is conditional on that shot actually firing (see `SequenceShotResult`'s doc
 *  comment), so weight by `occursChance` to get back an unconditional per-shot expectation before
 *  summing. Used by tests that assert the row-wide total (e.g. "ROF d3 multiplies average damage
 *  by..."), as opposed to tests using a single-shot row where `shots[0]` alone already IS the total. */
function totalAverageDamage(step: SequenceStepResult): number {
  return step.shots.reduce((sum, s) => sum + s.occursChance * s.averageDamage, 0);
}

describe('dice-pool', () => {
  it('2d6 distribution sums to 1 and matches the classic triangle', () => {
    const twoD6 = rollDicePool({ diceCount: 2 });
    const total = twoD6.reduce((a, o) => a + o.probability, 0);
    expect(total).toBeCloseTo(1, 9);

    const p = (sum: number) =>
      twoD6.filter((o) => o.sum === sum).reduce((a, o) => a + o.probability, 0);
    expect(p(7)).toBeCloseTo(6 / 36, 9);
    expect(p(2)).toBeCloseTo(1 / 36, 9);
    expect(p(12)).toBeCloseTo(1 / 36, 9);
  });

  it('P(2d6 >= 7) matches the standard 21/36 "need 7+" case', () => {
    const twoD6 = rollDicePool({ diceCount: 2 });
    expect(probabilityAtLeast(twoD6, 7)).toBeCloseTo(21 / 36, 9);
  });

  it('P(double on 2d6) = 1/6', () => {
    const twoD6 = rollDicePool({ diceCount: 2 });
    expect(probabilityOfDouble(twoD6)).toBeCloseTo(1 / 6, 9);
  });

  it('boosting (3d6 vs 2d6) strictly improves the chance to clear a threshold', () => {
    const twoD6 = rollDicePool({ diceCount: 2 });
    const threeD6 = rollDicePool({ diceCount: 3 });
    expect(probabilityAtLeast(threeD6, 7)).toBeGreaterThan(probabilityAtLeast(twoD6, 7));
  });

  it('discarding the highest of 3 dice lowers the expected value vs a plain 2d6 roll', () => {
    const twoD6 = rollDicePool({ diceCount: 2 });
    const discardHighest = rollDicePool({ diceCount: 3, discard: { highest: 1 } });
    const total = discardHighest.reduce((a, o) => a + o.probability, 0);
    expect(total).toBeCloseTo(1, 9);

    const ev = (dist: typeof twoD6) => dist.reduce((a, o) => a + o.sum * o.probability, 0);
    expect(ev(discardHighest)).toBeLessThan(ev(twoD6));
  });

  it('discarding both the highest and lowest of 4 dice narrows the sum distribution', () => {
    const fourD6 = rollDicePool({ diceCount: 4, discard: { highest: 1, lowest: 1 } });
    const total = fourD6.reduce((a, o) => a + o.probability, 0);
    expect(total).toBeCloseTo(1, 9);

    const twoD6 = rollDicePool({ diceCount: 2 });
    const p = (dist: typeof twoD6, sum: number) =>
      dist.filter((o) => o.sum === sum).reduce((a, o) => a + o.probability, 0);

    // Keeping the two middle-ranked dice out of four can still reach the extremes 2 and 12
    // (e.g. three dice showing 1), but far less often than a plain 2d6 roll - it now takes 3
    // matching extreme dice instead of just 2 to produce an extreme sum.
    expect(p(fourD6, 2)).toBeGreaterThan(0);
    expect(p(fourD6, 2)).toBeLessThan(p(twoD6, 2));
    expect(p(fourD6, 12)).toBeLessThan(p(twoD6, 12));

    const ev = (dist: typeof twoD6) => dist.reduce((a, o) => a + o.sum * o.probability, 0);
    expect(ev(fourD6)).toBeCloseTo(ev(twoD6), 6); // discarding symmetric extremes doesn't shift the mean (still 7)
  });

  it('reroll-if-below-threshold preserves probability mass and hasDouble correlation', () => {
    const twoD6 = rollDicePool({ diceCount: 2 });
    const rerolled = rerollPoolOnceIfBelow(twoD6, 7);

    const total = rerolled.reduce((a, o) => a + o.probability, 0);
    expect(total).toBeCloseTo(1, 9);

    // P(crit) after "reroll if sum < 7" = P(sum>=7 and double) + P(sum<7) * P(double)
    // (a kept roll keeps its own double status; a rerolled roll follows the full original distribution).
    const pDoubleAndAtLeast7 = twoD6
      .filter((o) => o.sum >= 7 && o.hasDouble)
      .reduce((a, o) => a + o.probability, 0);
    const pBelow7 = twoD6.filter((o) => o.sum < 7).reduce((a, o) => a + o.probability, 0);
    const pDouble = probabilityOfDouble(twoD6);
    const expectedCrit = pDoubleAndAtLeast7 + pBelow7 * pDouble;

    expect(probabilityOfDouble(rerolled)).toBeCloseTo(expectedCrit, 9);
    // A reroll can only ever help (or match) the chance of clearing the threshold it was for.
    expect(probabilityAtLeast(rerolled, 7)).toBeGreaterThanOrEqual(probabilityAtLeast(twoD6, 7));
  });

  it('"treat 1s as 6s" (Jump the Shark) removes the minimum roll and inflates the maximum', () => {
    const jts = rollDicePool({ diceCount: 2, treatOnesAsSixes: true });

    const total = jts.reduce((a, o) => a + o.probability, 0);
    expect(total).toBeCloseTo(1, 9);

    // Snake eyes (1,1) is impossible once every 1 becomes a 6.
    expect(jts.find((o) => o.sum === 2)).toBeUndefined();
    // Sum=12 is now reached by any combination of {1,6} on both dice (4 of the 36 tuples),
    // not just (6,6) - and it's still necessarily a double, since both transformed faces are 6.
    const twelve = jts.find((o) => o.sum === 12);
    expect(twelve?.probability).toBeCloseTo(4 / 36, 9);
    expect(twelve?.hasDouble).toBe(true);
  });

  it('extra crit-only dice (Sanguine Fate) raise crit chance without changing the sum distribution', () => {
    const plain = rollDicePool({ diceCount: 2 });
    const withExtra = rollDicePool({ diceCount: 2, extraCritDice: 1 });

    const total = withExtra.reduce((a, o) => a + o.probability, 0);
    expect(total).toBeCloseTo(1, 9);

    // The extra die never contributes to the sum, so the sum-only distribution is unaffected.
    expect(probabilityAtLeast(withExtra, 7)).toBeCloseTo(probabilityAtLeast(plain, 7), 9);
    // But it can still create a "double" with either of the two real dice, so crit chance goes up.
    expect(probabilityOfDouble(withExtra)).toBeGreaterThan(probabilityOfDouble(plain));
  });
});

describe('attack-model', () => {
  it('matches a hand-computed case: MAT 6 vs DEF 13, POW 12 vs ARM 15', () => {
    // Hit needs dice sum >= def - stat = 7  =>  21/36
    // Damage dealt = max(0, 2d6 + 12 - 15) = max(0, 2d6 - 3); this is 0 when 2d6 <= 3 (sums 2,3) => 3/36
    const odds = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1 },
    });

    expect(odds.hitChance).toBeCloseTo(21 / 36, 9);

    const zeroDamageGivenHit = 3 / 36;
    const expectedDamageZero = (1 - 21 / 36) + (21 / 36) * zeroDamageGivenHit;
    const dmgZero = odds.damageDistribution.find((d) => d.damage === 0)!.probability;
    expect(dmgZero).toBeCloseTo(expectedDamageZero, 9);

    const expectedDestroy = 21 / 36 - (21 / 36) * zeroDamageGivenHit;
    expect(odds.destroyChance).toBeCloseTo(expectedDestroy, 9);
  });

  it('Tough scales the destroy chance by the fail-roll probability', () => {
    const base = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1 },
    });
    const tough = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1, tough: true, toughOn: 5 },
    });
    // Tough on 5+ survives 2/6 of the time => fails (and is destroyed) 4/6 of the time.
    expect(tough.destroyChance).toBeCloseTo(base.destroyChance * (4 / 6), 9);
  });

  it('an auto-hit target (Stationary) always hits and cannot crit', () => {
    const odds = computeAttackOdds({
      attack: { type: 'melee', stat: 6, autoHit: true },
      damage: { pow: 10 },
      target: { def: 20, arm: 10, boxesRemaining: 1 },
    });
    expect(odds.hitChance).toBe(1);
    expect(odds.critOnHitChance).toBe(0);
  });

  it('a Knocked Down target auto-hits a melee attack but not a ranged one', () => {
    const melee = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 10 },
      target: { def: 20, arm: 10, boxesRemaining: 1, knockedDown: true },
    });
    expect(melee.hitChance).toBe(1);

    const ranged = computeAttackOdds({
      attack: { type: 'ranged', stat: 6 },
      damage: { pow: 10 },
      target: { def: 20, arm: 10, boxesRemaining: 1, knockedDown: true },
    });
    expect(ranged.hitChance).toBeLessThan(1);
  });

  it('Brutal Damage adds extra dice only on the crit branch, raising expected damage over a plain crit', () => {
    const withoutBrutal = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 7, arm: 0, boxesRemaining: 1000 }, // low DEF/ARM: hits and crits are common, nothing gets destroyed mid-check
    });
    const withBrutal = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      effects: { brutalDamageDice: 2 },
      target: { def: 7, arm: 0, boxesRemaining: 1000 },
    });

    expect(withBrutal.hitChance).toBeCloseTo(withoutBrutal.hitChance, 9); // to-hit is unaffected
    expect(withBrutal.expectedDamage).toBeGreaterThan(withoutBrutal.expectedDamage);
  });

  it('reroll on the attack roll matches the hand-computed "reroll on a miss" formula', () => {
    // MAT 6 vs DEF 13: needed sum = 7, hitChance = 21/36 (the same case used elsewhere).
    const plain = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });
    const withReroll = computeAttackOdds({
      attack: { type: 'melee', stat: 6, modifiers: { reroll: true } },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });

    // Reroll-on-miss: P(hit) = P(hit) + P(miss) * P(hit) = hitChance * (2 - hitChance).
    const expected = plain.hitChance * (2 - plain.hitChance);
    expect(withReroll.hitChance).toBeCloseTo(expected, 9);
    expect(withReroll.hitChance).toBeGreaterThan(plain.hitChance);
  });

  it('reroll on the attack roll still lets a rerolled natural-6s auto-hit crit (does not wipe out hasDouble)', () => {
    // MAT 1 vs DEF 30: needed sum = 29, unreachable normally, but a natural (6,6) auto-hits and crits (1/36).
    // A reroll can only ever add MORE ways to reach that same auto-hit-and-crit outcome, never remove it.
    const plain = computeAttackOdds({
      attack: { type: 'melee', stat: 1 },
      damage: { pow: 10 },
      target: { def: 30, arm: 0, boxesRemaining: 1000 },
    });
    const withReroll = computeAttackOdds({
      attack: { type: 'melee', stat: 1, modifiers: { reroll: true } },
      damage: { pow: 10 },
      target: { def: 30, arm: 0, boxesRemaining: 1000 },
    });
    expect(withReroll.critOnHitChance).toBeGreaterThanOrEqual(plain.critOnHitChance);
    expect(withReroll.hitChance).toBeGreaterThanOrEqual(plain.hitChance);
  });

  it('reroll on the damage roll raises expected damage (rerolls anything below average)', () => {
    const plain = computeAttackOdds({
      attack: { type: 'melee', stat: 6, autoHit: true },
      damage: { pow: 12 },
      target: { def: 13, arm: 0, boxesRemaining: 1000 },
    });
    const withReroll = computeAttackOdds({
      attack: { type: 'melee', stat: 6, autoHit: true },
      damage: { pow: 12, modifiers: { reroll: true } },
      target: { def: 13, arm: 0, boxesRemaining: 1000 },
    });
    expect(withReroll.expectedDamage).toBeGreaterThan(plain.expectedDamage);
  });

  it('"treat 1s as 6s" (Jump the Shark) on the attack roll can only ever help the hit chance', () => {
    const plain = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });
    const withJts = computeAttackOdds({
      attack: { type: 'melee', stat: 6, modifiers: { treatOnesAsSixes: true } },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });
    expect(withJts.hitChance).toBeGreaterThan(plain.hitChance);
  });

  it('Sanguine Fate (extra crit-only die) raises crit chance without changing hit chance', () => {
    const plain = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });
    const withSanguineFate = computeAttackOdds({
      attack: { type: 'melee', stat: 6, modifiers: { extraCritDice: 1 } },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });
    expect(withSanguineFate.hitChance).toBeCloseTo(plain.hitChance, 9);
    expect(withSanguineFate.critOnHitChance).toBeGreaterThan(plain.critOnHitChance);
  });

  it('an attack roll of all 1s is always a miss, even when MAT/DEF would otherwise guarantee a hit', () => {
    // MAT 20 vs DEF 1: needed dice sum = 1 - 20 = -19, so normally every possible roll hits.
    const odds = computeAttackOdds({
      attack: { type: 'melee', stat: 20 },
      damage: { pow: 10 },
      target: { def: 1, arm: 0, boxesRemaining: 1000 },
    });
    // Only (1,1) - 1/36 - is forced to miss.
    expect(odds.hitChance).toBeCloseTo(35 / 36, 9);
    expect(odds.missChance).toBeCloseTo(1 / 36, 9);
  });

  it('an attack roll of all 6s is always a hit, even when MAT/DEF would otherwise guarantee a miss', () => {
    // MAT 1 vs DEF 30: needed dice sum = 29, unreachable by 2d6 (max 12), so normally every roll misses.
    const odds = computeAttackOdds({
      attack: { type: 'melee', stat: 1 },
      damage: { pow: 10 },
      target: { def: 30, arm: 0, boxesRemaining: 1000 },
    });
    // Only (6,6) - 1/36 - is forced to hit, and it's necessarily also a double (a crit).
    expect(odds.hitChance).toBeCloseTo(1 / 36, 9);
    expect(odds.critOnHitChance).toBeCloseTo(1 / 36, 9);
  });

  it('the all-6s auto-hit exception does not apply when only one die is kept', () => {
    // Discarding the lowest of 2 dice keeps a single die (1-6) - MAT 1 vs DEF 30 still needs
    // a dice sum of 29, unreachable by a single die, so a lone 6 must NOT auto-hit here.
    const odds = computeAttackOdds({
      attack: { type: 'melee', stat: 1, modifiers: { discard: { lowest: 1 } } },
      damage: { pow: 10 },
      target: { def: 30, arm: 0, boxesRemaining: 1000 },
    });
    expect(odds.hitChance).toBe(0);
  });

  it('all 1s still misses even with only one die kept (no exception on the miss side)', () => {
    // Discarding the highest of 2 dice keeps the lower die - MAT 20 vs DEF 1 would otherwise
    // guarantee a hit (needed sum = -19), but a kept die of 1 must still force a miss.
    const odds = computeAttackOdds({
      attack: { type: 'melee', stat: 20, modifiers: { discard: { highest: 1 } } },
      damage: { pow: 10 },
      target: { def: 1, arm: 0, boxesRemaining: 1000 },
    });
    // Kept die = min(d1, d2) = 1 whenever at least one die shows 1: 1 - (5/6)^2 = 11/36 of rolls.
    expect(odds.missChance).toBeCloseTo(11 / 36, 9);
    expect(odds.hitChance).toBeCloseTo(25 / 36, 9);
  });
});

describe('sequence engine', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('a single-step sequence matches computeAttackOdds for the same inputs', () => {
    const single = computeAttackOdds({
      attack: { type: 'melee', stat: 7 },
      damage: { pow: 14 },
      target: { def: 13, arm: 15, boxesRemaining: 5 },
    });
    const seq = computeSequenceOdds([attack()], target);

    expect(seq.finalDestroyChance).toBeCloseTo(single.destroyChance, 9);
    expect(seq.steps[0].shots[0].hitChance).toBeCloseTo(single.hitChance, 9);
    expect(seq.steps[0].shots[0].critChance).toBeCloseTo(single.critOnHitChance, 9);
    expect(seq.steps[0].shots[0].averageDamage).toBeCloseTo(single.expectedDamage, 9);
  });

  it('critChance and averageDamage match a hand-computed case (MAT 6 vs DEF 13, POW 12 vs ARM 15)', () => {
    // Same numbers as the hand-computed attack-model test: hit needs 2d6 >= 7 (21/36),
    // and among those, a double (crit) is 6/36 of all rolls, all of which are >= 7 anyway
    // since a double >= 7 requires face >= 4 (4,4/5,5/6,6) -> 3/36 of all rolls are hits AND doubles.
    const result = computeSequenceOdds(
      [attack({ id: 'a', stat: 6, pow: 12 })],
      { def: 13, arm: 15, boxes: 1000 }
    );
    expect(result.steps[0].shots[0].hitChance).toBeCloseTo(21 / 36, 9);
    expect(result.steps[0].shots[0].critChance).toBeCloseTo(3 / 36, 9);

    // Expected raw damage = P(hit) * E[max(0, 2d6 + 12 - 15) | hit] - matches computeAttackOdds's expectedDamage.
    const viaSingleAttack = computeAttackOdds({
      attack: { type: 'melee', stat: 6 },
      damage: { pow: 12 },
      target: { def: 13, arm: 15, boxesRemaining: 1000 },
    });
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(viaSingleAttack.expectedDamage, 9);
  });

  it('cumulative destroy chance never decreases and is monotonic across steps', () => {
    const attacks = [attack({ id: '1' }), attack({ id: '2' }), attack({ id: '3' })];
    const result = computeSequenceOdds(attacks, target);

    let prev = 0;
    for (const step of result.steps) {
      expect(step.cumulativeDestroyChance).toBeGreaterThanOrEqual(prev);
      prev = step.cumulativeDestroyChance;
    }
    expect(result.finalDestroyChance).toBeCloseTo(prev, 9);
  });

  it('more attacks in the sequence strictly increase (or maintain) the final destroy chance', () => {
    const oneAttack = computeSequenceOdds([attack({ id: '1' })], target);
    const threeAttacks = computeSequenceOdds(
      [attack({ id: '1' }), attack({ id: '2' }), attack({ id: '3' })],
      target
    );
    expect(threeAttacks.finalDestroyChance).toBeGreaterThan(oneAttack.finalDestroyChance);
  });

  it('probability mass is conserved: final destroy chance + survival distribution sums to 1', () => {
    const attacks = [attack({ id: '1' }), attack({ id: '2' })];
    const result = computeSequenceOdds(attacks, target);
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('Knockdown on a crit makes a later melee attack in the sequence auto-hit', () => {
    // Attack 1 keeps a normal, realistic chance to hit/crit (DEF 13). Attack 2 has an
    // absurdly low stat AND keeps only 1 die (discarding the other) so it could basically
    // never hit on its own - a single die is also exempt from the "natural 6s always hit"
    // rule (see attack-model.ts), so its baseline hit chance is genuinely ~0, not just low.
    // The only way it can hit here is if Knockdown from attack 1's crit carries over.
    const singleDieMods = { discard: { lowest: 1 } };
    const attacks: SequencedAttack[] = [
      attack({ id: '1', statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '2', type: 'melee', stat: -50, modifiers: singleDieMods }),
    ];
    const result = computeSequenceOdds(attacks, target);
    expect(result.steps[1].shots[0].hitChance).toBeGreaterThan(0);
  });

  it('Knockdown does not grant a ranged attack an auto-hit against the same target', () => {
    const singleDieMods = { discard: { lowest: 1 } };
    const attacks: SequencedAttack[] = [
      attack({ id: '1', statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '2', type: 'ranged', stat: -50, modifiers: singleDieMods }),
    ];
    const result = computeSequenceOdds(attacks, target);
    expect(result.steps[1].shots[0].hitChance).toBeCloseTo(0, 6);
  });

  it('a MISSED on-hit statEffect does not carry over (regression: applyStatEffectsForOutcome used to check only isCrit - a miss ALSO has isCrit=false, so a \'hit\'-triggered effect like Knockdown was wrongly applied on a genuine miss too, in both the backward and forward pass)', () => {
    // Attack 1 keeps a normal, realistic chance to MISS (DEF 13) with Knockdown on 'hit' (fires
    // on a plain hit too, not just a crit - unlike the 'crit'-triggered tests above, this is the
    // exact trigger value the bug affected) - `pow: -9999` (matching how the UI encodes a '-'
    // POW) means it can NEVER deal damage, so every branch (hit or miss) survives to reach attack
    // 2, keeping this test's own arithmetic clean. Attack 2 has an absurdly low stat AND a single
    // die (exempt from the "natural 6s always hit" rule - see attack-model.ts), so its OWN
    // baseline hit chance is genuinely 0 - the ONLY way it can ever hit is a real Knockdown
    // carrying over from attack 1 actually landing, never from attack 1 merely NOT critting
    // (which is what a miss and a plain hit both look like to a check that only inspects isCrit).
    const singleDieMods = { discard: { lowest: 1 } };
    const attacks: SequencedAttack[] = [
      attack({ id: '1', pow: -9999, statEffects: [{ type: 'knockdown', trigger: 'hit' }] }),
      attack({ id: '2', type: 'melee', stat: -50, modifiers: singleDieMods }),
    ];
    const result = computeSequenceOdds(attacks, target);
    // Attack 2 auto-hits (100%) whenever - and only whenever - Knockdown actually applied, i.e.
    // exactly when attack 1 itself hit (crit or not, since 'hit' fires on either) - so attack 2's
    // own overall hit chance must equal attack 1's own hit chance exactly, not attack 1's crit
    // chance and not 100%.
    expect(result.steps[1].shots[0].hitChance).toBeCloseTo(result.steps[0].shots[0].hitChance, 9);
    expect(result.steps[1].shots[0].hitChance).toBeLessThan(1);
    expect(result.steps[1].shots[0].hitChance).toBeGreaterThan(0);
  });

  it('attack order matters: a high-crit-chance Knockdown attack helps more when it goes first', () => {
    const knockdownFirst: SequencedAttack[] = [
      attack({ id: '1', statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '2', stat: 1 }), // weak attack that badly needs the auto-hit assist
    ];
    const knockdownSecond: SequencedAttack[] = [
      attack({ id: '1', stat: 1 }),
      attack({ id: '2', statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
    ];

    const firstResult = computeSequenceOdds(knockdownFirst, target);
    const secondResult = computeSequenceOdds(knockdownSecond, target);

    expect(firstResult.finalDestroyChance).toBeGreaterThan(secondResult.finalDestroyChance);
  });

  it('runs 10 chained attacks quickly (exact enumeration, no combinatorial blowup)', () => {
    const attacks = Array.from({ length: 10 }, (_, i) =>
      attack({ id: `${i}`, stat: 6 + (i % 3), pow: 12 + (i % 2) })
    );
    const bigTarget = { def: 14, arm: 16, boxes: 20 };

    const start = performance.now();
    const result = computeSequenceOdds(attacks, bigTarget);
    const elapsedMs = performance.now() - start;

    expect(result.steps).toHaveLength(10);
    expect(result.finalDestroyChance).toBeGreaterThan(0);
    expect(result.finalDestroyChance).toBeLessThanOrEqual(1);
    expect(elapsedMs).toBeLessThan(2000);
  });

  it('still runs 10 chained attacks quickly when the target has focus and fury points to spend', () => {
    const attacks = Array.from({ length: 10 }, (_, i) =>
      attack({ id: `${i}`, stat: 6 + (i % 3), pow: 12 + (i % 2) })
    );
    const bigTarget = { def: 14, arm: 16, boxes: 20, focusPoints: 3, furyPoints: 2 };

    const start = performance.now();
    const result = computeSequenceOdds(attacks, bigTarget);
    const elapsedMs = performance.now() - start;

    expect(result.steps).toHaveLength(10);
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe('sequence engine - target focus/fury resource points', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('a fury point can fully negate an otherwise-guaranteed-lethal hit', () => {
    // autoHit + POW 1 vs ARM 0 vs 1 box: damage is 2d6+1 (min 3), always lethal on its own.
    const lethalAttack = attack({ type: 'melee', stat: 6, pow: 1, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 1 };

    const withoutFury = computeSequenceOdds([lethalAttack], target);
    expect(withoutFury.finalDestroyChance).toBeCloseTo(1, 9);

    const withFury = computeSequenceOdds([lethalAttack], { ...target, furyPoints: 1 });
    expect(withFury.finalDestroyChance).toBeCloseTo(0, 9);
  });

  it('a focus point reduces damage by exactly 5, matching a hand-computed fraction', () => {
    // autoHit, POW 5 vs ARM 0 vs 7 boxes: damage = 2d6+5, range 7..17 -> always >= 7 -> always lethal unmitigated.
    // With one focus point: mitigated damage = 2d6 (5-5 cancels out), range 2..12 -> lethal only when 2d6 >= 7 (21/36).
    const attackDef = attack({ type: 'melee', stat: 6, pow: 5, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 7 };

    const withoutFocus = computeSequenceOdds([attackDef], target);
    expect(withoutFocus.finalDestroyChance).toBeCloseTo(1, 9);

    const withFocus = computeSequenceOdds([attackDef], { ...target, focusPoints: 1 });
    expect(withFocus.finalDestroyChance).toBeCloseTo(21 / 36, 9);
  });

  it('spends at most one point per attack: a single fury point cannot save the target twice', () => {
    // Two sequential guaranteed-lethal-alone hits (see fury test above) on a 1-box target, but only 1 fury point.
    const makeLethalAttack = (id: string) => attack({ id, type: 'melee', stat: 6, pow: 1, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 1, furyPoints: 1 };

    const result = computeSequenceOdds([makeLethalAttack('1'), makeLethalAttack('2')], target);

    expect(result.steps[0].destroyChanceAtThisStep).toBeCloseTo(0, 9); // saved by the fury point
    expect(result.steps[1].destroyChanceAtThisStep).toBeCloseTo(1, 9); // no fury left, guaranteed lethal
    expect(result.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it('more focus or fury points never make the target worse off (weakly monotonic survival)', () => {
    const attacks = [
      attack({ id: '1', pow: 14 }),
      attack({ id: '2', type: 'ranged', pow: 10, statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '3', pow: 16 }),
    ];
    const baseTarget = { def: 13, arm: 14, boxes: 10 };

    const noResources = computeSequenceOdds(attacks, baseTarget);
    const withFocus = computeSequenceOdds(attacks, { ...baseTarget, focusPoints: 2 });
    const withFury = computeSequenceOdds(attacks, { ...baseTarget, furyPoints: 1 });
    const withBoth = computeSequenceOdds(attacks, { ...baseTarget, focusPoints: 2, furyPoints: 1 });

    expect(withFocus.finalDestroyChance).toBeLessThanOrEqual(noResources.finalDestroyChance);
    expect(withFury.finalDestroyChance).toBeLessThanOrEqual(noResources.finalDestroyChance);
    expect(withBoth.finalDestroyChance).toBeLessThanOrEqual(withFocus.finalDestroyChance);
    expect(withBoth.finalDestroyChance).toBeLessThanOrEqual(withFury.finalDestroyChance);
  });

  it('rejects an unrealistically large focus/fury pool', () => {
    const target = { def: 13, arm: 14, boxes: 10, focusPoints: 999 };
    expect(() => computeSequenceOdds([attack()], target)).toThrow();
  });
});

describe("sequence engine - target DEF: 'KD' (starts Knocked Down)", () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it("DEF: 'KD' makes a melee attack auto-hit regardless of its stat", () => {
    const result = computeSequenceOdds([attack({ stat: -50 })], { def: 'KD', arm: 15, boxes: 5 });
    expect(result.steps[0].shots[0].hitChance).toBeCloseTo(1, 9);
  });

  it("DEF: 'KD' does NOT auto-hit ranged/arcane attacks - they still roll normally against DEF 5", () => {
    const ranged = computeSequenceOdds([attack({ type: 'ranged', stat: -50 })], { def: 'KD', arm: 15, boxes: 5 });
    const arcane = computeSequenceOdds([attack({ type: 'arcane', stat: -50 })], { def: 'KD', arm: 15, boxes: 5 });

    const viaExplicitDef5 = computeAttackOdds({
      attack: { type: 'ranged', stat: -50 },
      damage: { pow: 14 },
      target: { def: 5, arm: 15, boxesRemaining: 5 },
    });

    expect(ranged.steps[0].shots[0].hitChance).toBeCloseTo(viaExplicitDef5.hitChance, 9);
    expect(arcane.steps[0].shots[0].hitChance).toBeCloseTo(viaExplicitDef5.hitChance, 9);
    expect(ranged.steps[0].shots[0].hitChance).toBeLessThan(1); // not an auto-hit
  });

  it("a melee attack still auto-hits from DEF: 'KD' even after an earlier ranged attack in the same sequence", () => {
    // Knocked Down is a property of the target from the very start of the sequence, not
    // something that has to be "re-triggered" - it shouldn't matter what came before it.
    const result = computeSequenceOdds(
      [attack({ id: '1', type: 'ranged', stat: -50 }), attack({ id: '2', type: 'melee', stat: -50 })],
      { def: 'KD', arm: 15, boxes: 1000 }
    );
    expect(result.steps[1].shots[0].hitChance).toBeCloseTo(1, 9);
  });

  it("an auto-hit from DEF: 'KD' cannot crit (no attack roll is made)", () => {
    const result = computeSequenceOdds(
      [attack({ stat: -50, effects: { brutalDamageDice: 2 } })],
      { def: 'KD', arm: 0, boxes: 1000 }
    );
    // If it could crit, Brutal Damage would push expected damage up; confirm it behaves
    // identically to the same attack without Brutal Damage (i.e. the crit branch is unreachable).
    const withoutBrutal = computeSequenceOdds([attack({ stat: -50 })], { def: 'KD', arm: 0, boxes: 1000 });
    expect(result.steps[0].expectedBoxesRemaining).toBeCloseTo(withoutBrutal.steps[0].expectedBoxesRemaining, 9);
  });
});

describe('sequence engine - persistent target debuffs', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('Stationary auto-hits melee and floors ranged/arcane DEF to 5, exactly like Knockdown', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };

    const melee = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'stationary', trigger: 'hit' }] }),
        attack({ id: '2', type: 'melee', stat: -50 }),
      ],
      target
    );
    expect(melee.steps[1].shots[0].hitChance).toBeCloseTo(1, 9);

    const ranged = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'stationary', trigger: 'hit' }] }),
        attack({ id: '2', type: 'ranged', stat: 0 }),
      ],
      target
    );
    // DEF floored to 5, RAT 0 -> needed sum 5 -> P(2d6 >= 5) = 30/36.
    expect(ranged.steps[1].shots[0].hitChance).toBeCloseTo(30 / 36, 9);
  });

  it('Ice Cage stacks -2 DEF per application and makes the target Stationary at 2+ stacks', () => {
    const target = { def: 13, arm: 0, boxes: 1000 };

    const oneStack = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'iceCage', trigger: 'hit' }] }),
        attack({ id: '2', type: 'ranged', stat: 6 }),
      ],
      target
    );
    // DEF 13-2=11, RAT 6, needed=5 -> 30/36.
    expect(oneStack.steps[1].shots[0].hitChance).toBeCloseTo(30 / 36, 9);

    const twoStacks = computeSequenceOdds(
      [
        attack({
          id: '1',
          forceAutoHit: true,
          statEffects: [
            { type: 'iceCage', trigger: 'hit' },
            { type: 'iceCage', trigger: 'hit' },
          ],
        }),
        attack({ id: '2', type: 'melee', stat: -50 }),
      ],
      target
    );
    // 2 stacks -> Stationary -> melee auto-hits regardless of stat.
    expect(twoStacks.steps[1].shots[0].hitChance).toBeCloseTo(1, 9);
  });

  it('Blind applies its fixed -4 DEF exactly once, even if triggered twice (non-stacking)', () => {
    const target = { def: 13, arm: 0, boxes: 1000 };
    const result = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'blind', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, statEffects: [{ type: 'blind', trigger: 'hit' }] }),
        attack({ id: '3', type: 'ranged', stat: 0 }),
      ],
      target
    );
    // DEF 13-4=9 (Blind counted once), RAT 0, needed=9 -> P(2d6>=9) = 10/36.
    expect(result.steps[2].shots[0].hitChance).toBeCloseTo(10 / 36, 9);
  });

  it('Paralysis sets a base DEF of 5, and other flat DEF debuffs still subtract further on top', () => {
    const target = { def: 30, arm: 0, boxes: 1000 }; // high base DEF, irrelevant once Paralysis triggers
    const result = computeSequenceOdds(
      [
        attack({
          id: '1',
          forceAutoHit: true,
          statEffects: [
            { type: 'paralysis', trigger: 'hit' },
            { type: 'blind', trigger: 'hit' },
          ],
        }),
        attack({ id: '2', type: 'ranged', stat: 0 }),
      ],
      target
    );
    // DEF = 5 (Paralysis base) - 4 (Blind) = 1, RAT 0, needed = 1 -> hits on any roll except all-1s (1/36).
    expect(result.steps[1].shots[0].hitChance).toBeCloseTo(35 / 36, 9);
  });

  it('generic ARM penalty ("-X ARM") persists and stacks across triggers', () => {
    const target = { def: 13, arm: 20, boxes: 1000 };
    const result = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, pow: 0, statEffects: [{ type: 'armPenalty', trigger: 'hit', amount: 5 }] }),
        attack({ id: '2', forceAutoHit: true, pow: 0, statEffects: [{ type: 'armPenalty', trigger: 'hit', amount: 3 }] }),
        attack({ id: '3', forceAutoHit: true, pow: 12 }),
      ],
      target
    );
    // Effective ARM for attack 3 = 20 - 5 - 3 = 12 = POW, so damage dealt = raw 2d6 sum every time.
    expect(result.steps[2].shots[0].averageDamage).toBeCloseTo(7, 9);
  });

  it('Armor Piercing halves only the printed BASE ARM; an existing ARM debuff still applies on top', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const result = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, pow: 0, statEffects: [{ type: 'armPenalty', trigger: 'hit', amount: 5 }] }), // effective ARM now 10
        attack({ id: '2', forceAutoHit: true, pow: 12, effects: { armorPiercing: 'hit' } }),
      ],
      target
    );
    // ceil(15/2)=8 (BASE ARM 15, halved) + (10-15)=-5 (the existing debuff, still applied) = 3.
    // averageDamage = E[2d6] + 12 - 3 = 7 + 9 = 16.
    expect(result.steps[1].shots[0].averageDamage).toBeCloseTo(16, 9);
  });

  it("Decapitation doubles this attack's damage", () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const plain = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const withDecap = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, effects: { decapitation: 'hit' } })],
      target
    );
    expect(withDecap.steps[0].shots[0].averageDamage).toBeCloseTo(plain.steps[0].shots[0].averageDamage * 2, 9);
  });

  it('Trash adds an extra damage die only once the target is actually Knocked Down', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const plain = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const trashNotYetKD = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, effects: { trash: true } })],
      target
    );
    expect(trashNotYetKD.steps[0].shots[0].averageDamage).toBeCloseTo(plain.steps[0].shots[0].averageDamage, 9);

    const withoutTrash = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'knockdown', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, pow: 12 }),
      ],
      target
    );
    const withTrash = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'knockdown', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, pow: 12, effects: { trash: true } }),
      ],
      target
    );
    expect(withTrash.steps[1].shots[0].averageDamage).toBeGreaterThan(withoutTrash.steps[1].shots[0].averageDamage);
  });

  it('Shatter adds an extra damage die only once the target is actually Stationary', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const withoutShatter = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'stationary', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, pow: 12 }),
      ],
      target
    );
    const withShatter = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, statEffects: [{ type: 'stationary', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, pow: 12, effects: { shatter: true } }),
      ],
      target
    );
    expect(withShatter.steps[1].shots[0].averageDamage).toBeGreaterThan(withoutShatter.steps[1].shots[0].averageDamage);
  });

  it('Auto 1 damage adds exactly 1 automatic point of damage on top of the normal damage roll', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const plain = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const withAutoOne = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12, effects: { autoOneDamage: true } })], target);
    expect(withAutoOne.steps[0].shots[0].averageDamage).toBeCloseTo(plain.steps[0].shots[0].averageDamage + 1, 9);
  });

  it('Auto 1 damage and Auto d3 damage stack (a flat +1 AND an independent d3) when both are active', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const plain = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const withBoth = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, effects: { autoOneDamage: true, autoD3Damage: true } })],
      target
    );
    expect(withBoth.steps[0].shots[0].averageDamage).toBeCloseTo(plain.steps[0].shots[0].averageDamage + 3, 9);
  });

  it('Auto d3 damage adds an automatic d3 (average +2) of damage on top of the normal damage roll', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const plain = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const withAutoD3 = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12, effects: { autoD3Damage: true } })], target);
    expect(withAutoD3.steps[0].shots[0].averageDamage).toBeCloseTo(plain.steps[0].shots[0].averageDamage + 2, 9);
  });

  it("Anatomical Precision deals 1 damage instead of 0 whenever the roll fails to exceed ARM, doesn't touch a roll that already exceeds it", () => {
    // POW so low even a maximum 2d6=12 roll can't exceed ARM - every hit would deal 0 without the effect.
    const target = { def: 13, arm: 30, boxes: 1000 };
    const withoutAP = computeSequenceOdds([attack({ forceAutoHit: true, pow: 1, effects: {} })], target);
    const withAP = computeSequenceOdds([attack({ forceAutoHit: true, pow: 1, effects: { anatomicalPrecision: true } })], target);
    expect(withoutAP.steps[0].shots[0].averageDamage).toBeCloseTo(0, 9);
    expect(withAP.steps[0].shots[0].averageDamage).toBeCloseTo(1, 9);

    // Once POW is high enough to already clear ARM on every roll, Anatomical Precision changes nothing.
    const alreadyClearing = computeSequenceOdds([attack({ forceAutoHit: true, pow: 30, effects: {} })], target);
    const alreadyClearingWithAP = computeSequenceOdds([attack({ forceAutoHit: true, pow: 30, effects: { anatomicalPrecision: true } })], target);
    expect(alreadyClearingWithAP.steps[0].shots[0].averageDamage).toBeCloseTo(alreadyClearing.steps[0].shots[0].averageDamage, 9);
  });

  it('Anatomical Precision makes this specific attack ignore Tough entirely', () => {
    const target = { def: 13, arm: 30, boxes: 1, tough: true, toughOn: 5 };
    const withoutAP = computeSequenceOdds([attack({ forceAutoHit: true, pow: 1, effects: {} })], target);
    const withAP = computeSequenceOdds([attack({ forceAutoHit: true, pow: 1, effects: { anatomicalPrecision: true } })], target);
    // Without AP: damage always floors to 0, so the target is never even lethally hit at all.
    expect(withoutAP.finalDestroyChance).toBeCloseTo(0, 9);
    // With AP: every hit deals the guaranteed 1 damage, which is lethal (1 box) - and Tough never
    // gets a chance to save the target, so destroy chance is the full (auto-)hit chance, unreduced.
    expect(withAP.finalDestroyChance).toBeCloseTo(1, 9);

    // The override is scoped to THIS attack alone - a later, non-AP attack against the same target
    // still respects Tough normally.
    const twoAttacks = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, pow: 1, effects: { anatomicalPrecision: true } }),
        attack({ id: '2', forceAutoHit: true, pow: 1, effects: {} }),
      ],
      { def: 13, arm: 30, boxes: 2, tough: true, toughOn: 5 }
    );
    // Row 1 (AP) always deals exactly 1 (never lethal at 2 boxes, Tough irrelevant here either way).
    // Row 2 (no AP) always deals 0 - the target can never actually be destroyed by this pair.
    expect(twoAttacks.finalDestroyChance).toBeCloseTo(0, 9);
  });

  it('a "hit" trigger fires on any hit including non-crit, a "crit" trigger only fires on a crit', () => {
    const target = { def: 13, arm: 20, boxes: 1000 };
    const hitTrigger = computeSequenceOdds(
      [
        attack({ id: '1', pow: 0, statEffects: [{ type: 'armPenalty', trigger: 'hit', amount: 10 }] }),
        attack({ id: '2', forceAutoHit: true, pow: 12 }),
      ],
      target
    );
    const critTrigger = computeSequenceOdds(
      [
        attack({ id: '1', pow: 0, statEffects: [{ type: 'armPenalty', trigger: 'crit', amount: 10 }] }),
        attack({ id: '2', forceAutoHit: true, pow: 12 }),
      ],
      target
    );
    // 'hit' fires on strictly more outcomes (any hit) than 'crit' (crit only), so more expected ARM
    // reduction reaches attack 2 -> strictly higher average damage for the 'hit' variant.
    expect(hitTrigger.steps[1].shots[0].averageDamage).toBeGreaterThan(critTrigger.steps[1].shots[0].averageDamage);
  });
});

describe('sequence engine - target capabilities (Tough Steady, Unyielding, Carapace, spell/Shield bonuses)', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('plain Tough is negated once the target is Knocked Down (the tabletop rule the engine did not model before)', () => {
    const target = { def: 13, arm: 0, boxes: 1, tough: true, toughOn: 5 };

    const withoutKnockdownFirst = computeSequenceOdds([attack({ forceAutoHit: true, pow: 100 })], target);
    // Tough on 5+ survives 2/6 of the time while NOT Knocked Down -> fails (destroyed) 4/6 of the time.
    expect(withoutKnockdownFirst.finalDestroyChance).toBeCloseTo(4 / 6, 9);

    // boxes=50 here (not 1): attack 1's own damage (pow 0, arm 0, 2d6 -> 2..12) must stay strictly
    // non-lethal on its own, or its Tough roll would also be exercised and muddy the result - only
    // attack 2's massive pow:100 hit (always >= 102) should ever be lethal in this scenario.
    const withKnockdownFirst = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, pow: 0, statEffects: [{ type: 'knockdown', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, pow: 100 }),
      ],
      { ...target, boxes: 50 }
    );
    // The target is already Knocked Down when attack 2's lethal damage lands, so plain Tough
    // can't be attempted at all -> guaranteed destruction, not the usual 4/6.
    expect(withKnockdownFirst.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it('Tough Steady still applies even while Knocked Down, unlike plain Tough', () => {
    const target = { def: 13, arm: 0, boxes: 50, toughSteady: true, toughOn: 5 }; // boxes=50: see comment above
    const result = computeSequenceOdds(
      [
        attack({ id: '1', forceAutoHit: true, pow: 0, statEffects: [{ type: 'knockdown', trigger: 'hit' }] }),
        attack({ id: '2', forceAutoHit: true, pow: 100 }),
      ],
      target
    );
    // Same 4/6 fail chance as plain Tough gets when NOT Knocked Down - Tough Steady is immune
    // to the negation plain Tough just suffered in the previous test.
    expect(result.finalDestroyChance).toBeCloseTo(4 / 6, 9);
  });

  it('Unyielding adds +2 ARM against melee attacks only', () => {
    const withUnyielding = { def: 13, arm: 10, boxes: 1000, unyielding: true };
    const plain = { def: 13, arm: 10, boxes: 1000 };

    const meleeWith = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], withUnyielding);
    const meleeWithout = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], plain);
    expect(meleeWith.steps[0].shots[0].averageDamage).toBeCloseTo(meleeWithout.steps[0].shots[0].averageDamage - 2, 9);

    const rangedWith = computeSequenceOdds([attack({ type: 'ranged', forceAutoHit: true, pow: 12 })], withUnyielding);
    const rangedWithout = computeSequenceOdds([attack({ type: 'ranged', forceAutoHit: true, pow: 12 })], plain);
    expect(rangedWith.steps[0].shots[0].averageDamage).toBeCloseTo(rangedWithout.steps[0].shots[0].averageDamage, 9); // no bonus vs ranged
  });

  it('Carapace adds +4 ARM against ranged attacks only', () => {
    const withCarapace = { def: 13, arm: 10, boxes: 1000, carapace: true };
    const plain = { def: 13, arm: 10, boxes: 1000 };

    const rangedWith = computeSequenceOdds([attack({ type: 'ranged', forceAutoHit: true, pow: 12 })], withCarapace);
    const rangedWithout = computeSequenceOdds([attack({ type: 'ranged', forceAutoHit: true, pow: 12 })], plain);
    expect(rangedWith.steps[0].shots[0].averageDamage).toBeCloseTo(rangedWithout.steps[0].shots[0].averageDamage - 4, 9);

    const meleeWith = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], withCarapace);
    const meleeWithout = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], plain);
    expect(meleeWith.steps[0].shots[0].averageDamage).toBeCloseTo(meleeWithout.steps[0].shots[0].averageDamage, 9); // no bonus vs melee
  });

  it('shieldArmBonus (Shield) is a flat, unconditional ARM bonus', () => {
    const target = { def: 13, arm: 10, boxes: 1000, shieldArmBonus: 3 };
    const base = { def: 13, arm: 10, boxes: 1000 };
    const withBonus = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const without = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], base);
    expect(withBonus.steps[0].shots[0].averageDamage).toBeCloseTo(without.steps[0].shots[0].averageDamage - 3, 9);
  });

  it('spellArmBonus (generic spell ARM bonus) is a flat, unconditional ARM bonus', () => {
    const target = { def: 13, arm: 10, boxes: 1000, spellArmBonus: 3 };
    const base = { def: 13, arm: 10, boxes: 1000 };
    const withBonus = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const without = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], base);
    expect(withBonus.steps[0].shots[0].averageDamage).toBeCloseTo(without.steps[0].shots[0].averageDamage - 3, 9);
  });

  it('defBonus (generic spell DEF bonus) is a flat, unconditional DEF bonus', () => {
    const target = { def: 10, arm: 0, boxes: 1000, defBonus: 2 };
    const result = computeSequenceOdds([attack({ type: 'ranged', stat: 0 })], target);
    // Effective DEF = 10+2 = 12, RAT 0, needed sum = 12 -> P(2d6 = 12) = 1/36.
    expect(result.steps[0].shots[0].hitChance).toBeCloseTo(1 / 36, 9);
  });

  it('Armor Piercing still applies ARM buffs too (Shield/spell/Unyielding/Carapace) on top of the halved base', () => {
    const target = { def: 13, arm: 16, boxes: 1000, shieldArmBonus: 4, unyielding: true };
    const result = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, effects: { armorPiercing: 'hit' } })],
      target
    );
    // Effective ARM (no Armor Piercing) would be 16 + 4 (Shield) + 2 (Unyielding, melee) = 22.
    // Armor Piercing halves only the printed base: ceil(16/2)=8, then adds back the +6 of
    // buffs still in play (22-16) = 14. averageDamage = E[2d6] + 12 - 14 = 7 - 2 = 5.
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(5, 9);
  });

  it('Blessed ignores every Stat-type spell bonus (DEF and ARM), but not Shield', () => {
    const target = { def: 10, arm: 10, boxes: 1000, spellArmBonus: 3, defBonus: 2, shieldArmBonus: 5 };
    const blessed = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12, blessed: true })], target);
    const notBlessed = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const shieldOnly = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, blessed: true })],
      { def: 10, arm: 10, boxes: 1000, shieldArmBonus: 5 }
    );
    // Blessed drops the +3 spellArmBonus (only Shield's +5 ARM remains), and DEF has no effect on
    // averageDamage with forceAutoHit - so a Blessed attack should match an attack against a target
    // with Shield alone.
    expect(blessed.steps[0].shots[0].averageDamage).toBeCloseTo(shieldOnly.steps[0].shots[0].averageDamage, 9);
    expect(blessed.steps[0].shots[0].averageDamage).not.toBeCloseTo(notBlessed.steps[0].shots[0].averageDamage, 9);
  });

  it('Chain Weapon ignores Shield ARM bonus specifically, but not spell stat bonuses', () => {
    const target = { def: 10, arm: 10, boxes: 1000, spellArmBonus: 3, shieldArmBonus: 5 };
    const chainWeapon = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12, chainWeapon: true })], target);
    const spellOnly = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12 })],
      { def: 10, arm: 10, boxes: 1000, spellArmBonus: 3 }
    );
    expect(chainWeapon.steps[0].shots[0].averageDamage).toBeCloseTo(spellOnly.steps[0].shots[0].averageDamage, 9);
  });

  it('Dispel removes every currently-Dispellable spell bonus/rule for the rest of the sequence, but not innate ones', () => {
    // Attack 1 knocks nothing down and never lethal (boxes far above its max damage); its own
    // Dispel effect fires on hit and should only affect attack 2's resolution, not attack 1's own.
    const attack1 = attack({ forceAutoHit: true, pow: 0, statEffects: [{ type: 'dispel', trigger: 'hit' }] });
    const attack2 = attack({ forceAutoHit: true, pow: 12 });
    const target = {
      def: 10,
      arm: 10,
      boxes: 1000,
      spellArmBonus: 3,
      spellArmBonusPostDispel: 0,
      defBonus: 2,
      defBonusPostDispel: 0,
      unyielding: true,
      unyieldingPostDispel: false,
      shieldArmBonus: 5, // innate - Dispel never touches shieldArmBonus (see SequenceTarget doc)
    };
    const result = computeSequenceOdds([attack1, attack2], target);
    const withoutDispellables = computeSequenceOdds(
      [attack1, attack({ forceAutoHit: true, pow: 12 })],
      { def: 10, arm: 10, boxes: 1000, shieldArmBonus: 5 }
    );
    // Attack 2 sees only Shield's ARM bonus once Dispel has fired before it - matches a target that
    // never had the dispellable spell ARM bonus or Unyielding in the first place.
    expect(result.steps[1].shots[0].averageDamage).toBeCloseTo(withoutDispellables.steps[1].shots[0].averageDamage, 9);
  });

  it('nonSpellArmBonus/nonSpellDefBonus are flat, unconditional bonuses, like their spell counterparts', () => {
    const armTarget = { def: 13, arm: 10, boxes: 1000, nonSpellArmBonus: 3 };
    const armBase = { def: 13, arm: 10, boxes: 1000 };
    const withArmBonus = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], armTarget);
    const withoutArmBonus = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], armBase);
    expect(withArmBonus.steps[0].shots[0].averageDamage).toBeCloseTo(withoutArmBonus.steps[0].shots[0].averageDamage - 3, 9);

    const defTarget = { def: 10, arm: 0, boxes: 1000, nonSpellDefBonus: 2 };
    const result = computeSequenceOdds([attack({ type: 'ranged', stat: 0 })], defTarget);
    // Effective DEF = 10+2 = 12, RAT 0, needed sum = 12 -> P(2d6 = 12) = 1/36.
    expect(result.steps[0].shots[0].hitChance).toBeCloseTo(1 / 36, 9);
  });

  it('Blessed does NOT ignore nonSpellArmBonus/nonSpellDefBonus, unlike spellArmBonus/defBonus', () => {
    const armTarget = { def: 10, arm: 10, boxes: 1000, spellArmBonus: 3, nonSpellArmBonus: 4, shieldArmBonus: 5 };
    const blessedArm = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12, blessed: true })], armTarget);
    const nonSpellAndShieldOnly = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, blessed: true })],
      { def: 10, arm: 10, boxes: 1000, nonSpellArmBonus: 4, shieldArmBonus: 5 }
    );
    // Blessed drops the +3 spellArmBonus but keeps the +4 nonSpellArmBonus and Shield's +5 - matches
    // a target that never had the spell ARM bonus at all.
    expect(blessedArm.steps[0].shots[0].averageDamage).toBeCloseTo(nonSpellAndShieldOnly.steps[0].shots[0].averageDamage, 9);

    const defTarget = { def: 10, arm: 0, boxes: 1000, defBonus: 2, nonSpellDefBonus: 2 };
    const blessedDef = computeSequenceOdds([attack({ type: 'ranged', stat: 0, blessed: true })], defTarget);
    // Blessed drops the +2 defBonus, leaving only nonSpellDefBonus's +2: effective DEF = 10+2 = 12,
    // needed sum = 12 -> 1/36 (same fraction as the plain defBonus test above).
    expect(blessedDef.steps[0].shots[0].hitChance).toBeCloseTo(1 / 36, 9);
  });

  it('Armor Piercing applies nonSpellArmBonus too, on top of the halved base', () => {
    const target = { def: 13, arm: 16, boxes: 1000, nonSpellArmBonus: 4, unyielding: true };
    const result = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 12, effects: { armorPiercing: 'hit' } })],
      target
    );
    // Effective ARM (no Armor Piercing) would be 16 + 4 (nonSpellArmBonus) + 2 (Unyielding, melee) = 22.
    // Armor Piercing halves only the printed base: ceil(16/2)=8, then adds back the +6 of
    // buffs still in play (22-16) = 14. averageDamage = E[2d6] + 12 - 14 = 7 - 2 = 5.
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(5, 9);
  });

  it('Dispel removes nonSpellArmBonus/nonSpellDefBonus via their own *PostDispel pair, exactly like spellArmBonus/defBonus', () => {
    const attack1 = attack({ forceAutoHit: true, pow: 0, statEffects: [{ type: 'dispel', trigger: 'hit' }] });
    const attack2 = attack({ forceAutoHit: true, pow: 12 });
    const target = {
      def: 10,
      arm: 10,
      boxes: 1000,
      nonSpellArmBonus: 3,
      nonSpellArmBonusPostDispel: 0,
      nonSpellDefBonus: 2,
      nonSpellDefBonusPostDispel: 0,
      shieldArmBonus: 5, // innate - Dispel never touches shieldArmBonus (see SequenceTarget doc)
    };
    const result = computeSequenceOdds([attack1, attack2], target);
    const withoutDispellables = computeSequenceOdds(
      [attack1, attack({ forceAutoHit: true, pow: 12 })],
      { def: 10, arm: 10, boxes: 1000, shieldArmBonus: 5 }
    );
    // Attack 2 sees only Shield's ARM bonus once Dispel has fired before it - matches a target that
    // never had the dispellable non-spell ARM/DEF bonuses in the first place.
    expect(result.steps[1].shots[0].averageDamage).toBeCloseTo(withoutDispellables.steps[1].shots[0].averageDamage, 9);
  });
});

describe('sequence engine - Rapid Healing and Grievous Wounds', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('Rapid Healing adds E[d3]=2 expected boxes back after a non-lethal hit', () => {
    const target = { def: 10, arm: 0, boxes: 1000, rapidHealing: true };
    const withHealing = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], target);
    const without = computeSequenceOdds([attack({ forceAutoHit: true, pow: 12 })], { def: 10, arm: 0, boxes: 1000 });
    // Damage = 2d6+12, always far below 1000 boxes and always far below the 1000 cap even after
    // a max +3 heal, so the cap never kicks in here - the only difference is the heal itself.
    expect(withHealing.steps[0].expectedBoxesRemaining).toBeCloseTo(without.steps[0].expectedBoxesRemaining + 2, 9);
  });

  it("Rapid Healing's heal never brings the target above its starting box count", () => {
    const target = { def: 10, arm: 11, boxes: 2, rapidHealing: true };
    const withHealing = computeSequenceOdds([attack({ forceAutoHit: true, pow: 0 })], target);
    const without = computeSequenceOdds([attack({ forceAutoHit: true, pow: 0 })], { def: 10, arm: 11, boxes: 2 });
    // Damage = max(0, 2d6-11): 0 except on a natural 12 (1/36), which deals exactly 1 (non-lethal,
    // boxes=2). Without healing that 1/36 chance leaves the target at 1 box: expected = 2 - 1/36.
    // With healing, every one of the 3 possible heal rolls (1, 2, or 3) taken from 1 box gets
    // capped right back at the starting 2 - so the target is deterministically at full boxes.
    expect(without.steps[0].expectedBoxesRemaining).toBeCloseTo(2 - 1 / 36, 9);
    expect(withHealing.steps[0].expectedBoxesRemaining).toBeCloseTo(2, 9);
  });

  it('Rapid Healing does not trigger when no damage gets through at all', () => {
    const target = { def: 13, arm: 20, boxes: 1000, rapidHealing: true };
    // ARM 20 exceeds even the maximum possible 2d6+0 damage roll (12), so damageDealt is always 0
    // whether this attack hits or misses (a natural double-6 always hits, regardless of DEF - so
    // "always misses" isn't achievable here, but "always deals 0 damage" is, and that's what
    // actually gates the heal): expectedBoxesRemaining stays exactly at the start.
    const result = computeSequenceOdds([attack({ pow: 0 })], target);
    expect(result.steps[0].expectedBoxesRemaining).toBeCloseTo(1000, 9);
  });

  it('Rapid Healing still triggers on a Fury-negated hit, since the RAW damage (before mitigation) was nonzero', () => {
    // boxes=30 is sized so neither heal (max +3 each, twice) ever gets near the 30 cap: attack1's
    // damage (2d6+10, 12-22) always leaves at least 8 boxes of headroom before any healing, and
    // attack2's own heal on top of that still tops out at 27 - so the +4 expected below is exact,
    // not just approximate (no capping edge case muddies it, unlike a naive boxes=20 attempt).
    const target = { def: 13, arm: 0, boxes: 30, furyPoints: 1, rapidHealing: true };
    const attack1 = attack({ id: '1', forceAutoHit: true, pow: 10 }); // damage = 2d6+10 (12-22), never lethal (< 30)
    const attack2 = attack({ id: '2', forceAutoHit: true, pow: 30 }); // damage = 2d6+30 (32-42), always lethal without the one Fury point
    const withHealing = computeSequenceOdds([attack1, attack2], target);
    const withoutHealing = computeSequenceOdds([attack1, attack2], { def: 13, arm: 0, boxes: 30, furyPoints: 1 });
    // The target is forced to spend its one Fury point on attack2 regardless of Rapid Healing (not
    // spending it means certain destruction, which always dominates any box-count tiebreak) - so
    // both runs make the exact same Focus/Fury choice, and Fury negates attack2's damage to 0 in
    // both. The only difference is Rapid Healing itself: it adds E[d3]=2 boxes after attack1
    // (whose raw damage is always > 0) and another 2 after attack2 - triggered by attack2's raw
    // damage (2d6+30), even though the mitigated damage that actually reached boxes was 0.
    expect(withHealing.steps[1].expectedBoxesRemaining).toBeCloseTo(withoutHealing.steps[1].expectedBoxesRemaining + 4, 9);
  });

  it('Grievous Wounds removes Tough (and Tough Steady) for the rest of the sequence', () => {
    const target = { def: 13, arm: 0, boxes: 50, tough: true, toughOn: 5 };
    const attack1 = attack({
      id: '1',
      forceAutoHit: true,
      pow: 0,
      statEffects: [{ type: 'grievousWounds', trigger: 'hit' }],
    });
    const attack2 = attack({ id: '2', forceAutoHit: true, pow: 100 });
    const withGrievousWounds = computeSequenceOdds([attack1, attack2], target);
    const withoutGrievousWounds = computeSequenceOdds([attack({ id: '1', forceAutoHit: true, pow: 0 }), attack2], target);
    // Without Grievous Wounds, Tough still gives attack2 a 4/6 chance to survive (toughOn 5+).
    // With it, Tough no longer applies at all - attack2 is always lethal.
    expect(withoutGrievousWounds.steps[1].destroyChanceAtThisStep).toBeCloseTo(4 / 6, 9);
    expect(withGrievousWounds.steps[1].destroyChanceAtThisStep).toBeCloseTo(1, 9);
  });

  it('Grievous Wounds removes Tough Steady too, unlike the Knocked Down negation it is otherwise immune to', () => {
    const target = { def: 13, arm: 0, boxes: 50, toughSteady: true, toughOn: 5 };
    const attack1 = attack({
      id: '1',
      forceAutoHit: true,
      pow: 0,
      statEffects: [{ type: 'grievousWounds', trigger: 'hit' }],
    });
    const attack2 = attack({ id: '2', forceAutoHit: true, pow: 100 });
    const result = computeSequenceOdds([attack1, attack2], target);
    expect(result.steps[1].destroyChanceAtThisStep).toBeCloseTo(1, 9);
  });

  it('Grievous Wounds also disables Rapid Healing, including on the very hit that inflicts it', () => {
    const target = { def: 10, arm: 0, boxes: 1000, rapidHealing: true };
    const withoutWound = computeSequenceOdds([attack({ forceAutoHit: true, pow: 5 })], target);
    const withWound = computeSequenceOdds(
      [attack({ forceAutoHit: true, pow: 5, statEffects: [{ type: 'grievousWounds', trigger: 'hit' }] })],
      target
    );
    // Same damage roll (2d6+5) either way; only the heal differs. Without the wound, healing adds
    // E[d3]=2 on top; the wound (inflicted by this same hit) suppresses it entirely.
    expect(withoutWound.steps[0].expectedBoxesRemaining).toBeCloseTo(withWound.steps[0].expectedBoxesRemaining + 2, 9);
  });
});

describe('sequence engine - Critical Shred', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('baseline without Critical Shred: average damage is just this one roll (sanity check for the next test)', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    // Needed sum = 2-20 = -18: every roll except the forced-miss double-1s (see attack-model.ts's
    // "a roll of all 1s is always a miss" rule) is a hit, so hitChance = 35/36. The damage roll is
    // a SEPARATE, independent 2d6 roll from the to-hit roll (see attack-model.ts), so it isn't
    // affected by which specific to-hit combo landed the hit - averageDamage is simply
    // hitChance * E[2d6] = (35/36) * 7 = 245/36.
    const result = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target);
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(245 / 36, 9);
  });

  it('extends average damage into a geometric series over the crit chance', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    // Same target/attack as the baseline above, plus Critical Shred. Crit chance here is 5/36
    // (every double except the forced-miss 1-1: 2-2, 3-3, 4-4, 5-5, 6-6). ARM/DEF never change
    // across the chain (no statEffects configured), so every instance has the same expected
    // damage (245/36, from the baseline) and the same crit chance - the chain's expected TOTAL
    // damage is therefore an exact geometric series: (245/36) * sum_i (5/36)^i = (245/36) / (1 - 5/36) = 245/31.
    // Precision 8 (not 9, like every other test here) because this specific value is the one place
    // MAX_SHRED_DEPTH's truncation actually shows up: the untruncated series is infinite, but the
    // engine sums only 11 terms - the gap is (5/36)^11 worth of the tail, ~3e-9, well under
    // anything the UI could ever display, but just above a 9-decimal-place tolerance.
    const result = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true })], target);
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(245 / 31, 8);
  });

  it('Hit/Crit chance stay the ORIGINAL roll\'s own probability, not inflated by the chain', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const result = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true })], target);
    expect(result.steps[0].shots[0].hitChance).toBeCloseTo(35 / 36, 9);
    expect(result.steps[0].shots[0].critChance).toBeCloseTo(5 / 36, 9);
  });

  it('resolves each chain instance against the UPDATED debuff state (a crit-triggered Knockdown auto-hits the next instance)', () => {
    const target = { def: 13, arm: 0, boxes: 1000 };
    const shredKnockdown = attack({
      type: 'melee',
      stat: 0,
      pow: 0,
      criticalShred: true,
      statEffects: [{ type: 'knockdown', trigger: 'crit' }],
    });
    const result = computeSequenceOdds([shredKnockdown], target);
    // Needed sum = 13, impossible except via the "a natural 12 always hits" rule - so the only
    // way to hit is a 6-6 (probability 1/36), which is necessarily also a crit, and inflicts
    // Knockdown. The damage roll is a SEPARATE, independent 2d6 roll from the to-hit roll (see
    // attack-model.ts), so this hit's own damage is E[2d6]=7, not the to-hit roll's own sum of 12.
    // Since this attack has Critical Shred, a second instance immediately resolves against the
    // now-Knocked-Down target: a melee attack against a Knocked Down target auto-hits (no roll at
    // all, and per the auto-hit rule can never itself crit, so the chain stops there), dealing its
    // own fresh, independent 2d6 damage roll (E[2d6]=7 again). If the recursion incorrectly reused
    // the STALE (not-yet-knocked-down) debuff state instead, the second instance would need
    // another 1/36 natural-12 roll instead of auto-hitting - a very different (much smaller)
    // number, so this genuinely distinguishes the two.
    // Total: P(6-6) * (E[2d6] + E[2d6]) = (1/36) * 14 = 14/36 = 7/18.
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(7 / 18, 9);
  });

  it('a lethal hit within the chain can still destroy the target, ending the chain early', () => {
    const target = { def: 2, arm: 0, boxes: 1, furyPoints: 0 };
    // Needed sum = -18 as in the tests above: every roll but the forced-miss 1-1 is a hit, and
    // any hit deals at least 1 damage (min roll 2, pow -1... use pow 0, min hit sum among the
    // remaining 35 rolls is 3) against 1 box, so every hit is lethal and destroys the target
    // immediately - Critical Shred never gets a chance to add a second instance, since a
    // destroyed target has nothing left to shred. destroyChance should equal the plain hit chance.
    const result = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true })], target);
    expect(result.steps[0].destroyChanceAtThisStep).toBeCloseTo(35 / 36, 9);
  });
});

describe('sequence engine - Rate of Fire', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'ranged',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('rof "-" (or unset) behaves exactly like a single shot', () => {
    const target = { def: 13, arm: 15, boxes: 1000 };
    const withRofDash = computeSequenceOdds([attack({ stat: 6, pow: 12, rof: '-' })], target);
    const withoutRof = computeSequenceOdds([attack({ stat: 6, pow: 12 })], target);
    expect(withRofDash.steps[0].shots[0].averageDamage).toBeCloseTo(withoutRof.steps[0].shots[0].averageDamage, 9);
    expect(withRofDash.steps[0].shots[0].hitChance).toBeCloseTo(withoutRof.steps[0].shots[0].hitChance, 9);
  });

  it('attackCount multiplies average damage by exactly N, for any attack type, with no rof', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target);
    const withCount = computeSequenceOdds([attack({ stat: 20, pow: 0, attackCount: 3 })], target);
    expect(totalAverageDamage(withCount.steps[0])).toBeCloseTo(3 * baseline.steps[0].shots[0].averageDamage, 9);

    const meleeBaseline = computeSequenceOdds([attack({ type: 'melee', stat: 20, pow: 0 })], target);
    const meleeWithCount = computeSequenceOdds([attack({ type: 'melee', stat: 20, pow: 0, attackCount: 3 })], target);
    expect(totalAverageDamage(meleeWithCount.steps[0])).toBeCloseTo(3 * meleeBaseline.steps[0].shots[0].averageDamage, 9);
  });

  it('attackCount and rof are additive, not multiplicative: attackCount=2 + rof d3 fires (2 + E[d3]=2) = 4 shots on average', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target);
    const combined = computeSequenceOdds([attack({ stat: 20, pow: 0, attackCount: 2, rof: 'd3' })], target);
    expect(totalAverageDamage(combined.steps[0])).toBeCloseTo(4 * baseline.steps[0].shots[0].averageDamage, 9);
  });

  it('ROF d3 multiplies average damage by E[shots]=1+2=3 (default attackCount=1 base, E[d3]=2 extra) when nothing else changes between shots', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target);
    const withRof = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: 'd3' })], target);
    expect(totalAverageDamage(withRof.steps[0])).toBeCloseTo(3 * baseline.steps[0].shots[0].averageDamage, 9);
  });

  it('ROF 2d3 multiplies average damage by E[shots]=1+4=5 (default attackCount=1 base, E[2d3]=4 extra) when nothing else changes between shots', () => {
    // Sum of two independent d3 rolls: E[2d3] = 2 * E[d3] = 2 * 2 = 4.
    const target = { def: 2, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target);
    const withRof = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: '2d3' })], target);
    expect(totalAverageDamage(withRof.steps[0])).toBeCloseTo(5 * baseline.steps[0].shots[0].averageDamage, 9);
  });

  it("hit/crit chance stay the FIRST shot's own probability, unaffected by ROF", () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target);
    const withRof = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: '2d3' })], target);
    expect(withRof.steps[0].shots[0].hitChance).toBeCloseTo(baseline.steps[0].shots[0].hitChance, 9);
    expect(withRof.steps[0].shots[0].critChance).toBeCloseTo(baseline.steps[0].shots[0].critChance, 9);
  });

  it('ROF is ignored for non-ranged attacks', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const melee = computeSequenceOdds([attack({ type: 'melee', stat: 20, pow: 0, rof: '2d3' })], target);
    const meleeNoRof = computeSequenceOdds([attack({ type: 'melee', stat: 20, pow: 0 })], target);
    expect(melee.steps[0].shots[0].averageDamage).toBeCloseTo(meleeNoRof.steps[0].shots[0].averageDamage, 9);
  });

  it('a lethal hit ends the volley early - destroy chance matches "at least one hit among up to K shots"', () => {
    // Every roll but the forced-miss 1-1 hits, and any hit is lethal against 1 box. Unlike
    // Critical Shred (only continues on a CRIT, a much rarer event), a ROF volley fires every one
    // of its K shots regardless of hit/miss UNLESS the target is already destroyed - so the volley
    // only stops early once a hit actually lands, not merely because one WOULD be lethal. Destroy
    // chance is therefore "at least one hit among up to `count` shots", 1 - missChance^count,
    // averaged over rofOutcomes('2d3') (default attackCount=1 base + sum of two d3, so K ranges 3-7)
    // - not simply the single-shot hit chance.
    const target = { def: 2, arm: 0, boxes: 1, furyPoints: 0 };
    const result = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: '2d3' })], target);
    const missChance = 1 / 36;
    const rofDist = [
      { count: 3, probability: 1 / 9 },
      { count: 4, probability: 2 / 9 },
      { count: 5, probability: 3 / 9 },
      { count: 6, probability: 2 / 9 },
      { count: 7, probability: 1 / 9 },
    ];
    const expectedDestroyChance = 1 - rofDist.reduce((sum, { count, probability }) => sum + probability * missChance ** count, 0);
    expect(result.steps[0].destroyChanceAtThisStep).toBeCloseTo(expectedDestroyChance, 9);
  });

  it('probability mass is conserved for a ROF attack: destroy chance + survival distribution sums to 1', () => {
    const target = { def: 13, arm: 15, boxes: 5 };
    const result = computeSequenceOdds([attack({ stat: 8, pow: 14, rof: '2d3' })], target);
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('2d3 (more expected shots) destroys the target at least as often as d3', () => {
    const target = { def: 13, arm: 15, boxes: 5 };
    const d3Result = computeSequenceOdds([attack({ stat: 8, pow: 14, rof: 'd3' })], target);
    const twoD3Result = computeSequenceOdds([attack({ stat: 8, pow: 14, rof: '2d3' })], target);
    expect(twoD3Result.finalDestroyChance).toBeGreaterThanOrEqual(d3Result.finalDestroyChance);
  });

  it('a focus point still helps the target survive a ROF volley', () => {
    const withFocus = computeSequenceOdds([attack({ stat: 8, pow: 14, rof: '2d3' })], { def: 13, arm: 15, boxes: 8, focusPoints: 1 });
    const withoutFocus = computeSequenceOdds([attack({ stat: 8, pow: 14, rof: '2d3' })], { def: 13, arm: 15, boxes: 8, focusPoints: 0 });
    expect(withFocus.finalDestroyChance).toBeLessThan(withoutFocus.finalDestroyChance);
  });

  it('a hit-triggered stacking ARM debuff from an earlier shot affects later shots in the SAME volley', () => {
    // Each hit inflicts -5 ARM (cumulative), so a shot later in the volley faces a lower effective
    // ARM than the first - average damage per shot therefore grows across a longer volley, so the
    // whole volley's total should exceed just E[shots] times a single UNPENALIZED shot's damage.
    const target = { def: 2, arm: 10, boxes: 1000 };
    const singleShotBaseline = computeSequenceOdds([attack({ stat: 20, pow: 0 })], target).steps[0].shots[0].averageDamage;
    const withStack = computeSequenceOdds(
      [attack({ stat: 20, pow: 0, rof: '2d3', statEffects: [{ type: 'armPenalty', trigger: 'hit', amount: 5 }] })],
      target
    );
    expect(totalAverageDamage(withStack.steps[0])).toBeGreaterThan(4 * singleShotBaseline);
  });

  it('shots[].occursChance matches the ROF distribution directly: with attackCount=1 (default) + rof d3, shots 1-2 always occur (base >= 2 always), shot 3 occurs 2/3 of the time, shot 4 occurs 1/3', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const result = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: 'd3' })], target);
    const shots = result.steps[0].shots;
    expect(shots).toHaveLength(4);
    expect(shots[0].occursChance).toBeCloseTo(1, 9);
    expect(shots[1].occursChance).toBeCloseTo(1, 9);
    expect(shots[2].occursChance).toBeCloseTo(2 / 3, 9);
    expect(shots[3].occursChance).toBeCloseTo(1 / 3, 9);
  });

  it('shots[].occursChance also drops to 0 once an earlier shot in the SAME volley destroys the target', () => {
    const target = { def: 2, arm: 0, boxes: 1 };
    const result = computeSequenceOdds([attack({ stat: 20, pow: 20, attackCount: 3, forceAutoHit: true })], target);
    const shots = result.steps[0].shots;
    expect(shots).toHaveLength(3);
    expect(shots[0].occursChance).toBeCloseTo(1, 9);
    expect(shots[1].occursChance).toBeCloseTo(0, 9);
    expect(shots[2].occursChance).toBeCloseTo(0, 9);
  });

  it("composes with Critical Shred: each ROF shot can independently trigger its own Shred chain", () => {
    // boxes: 50 (not 1000 like the pure-math ROF/Shred tests above) - realistic upper end of the
    // UI's own 1-99 range (see target-panel.ts's boxesOptions): a full (boxes+1)-wide value-table
    // grid is rebuilt once per ROF shot level AND once per Shred depth within each level, so an
    // unrealistically large box count here multiplies out to several seconds for no benefit this
    // test needs - the assertions below only care about the RELATIVE ordering/equality of the two
    // results, which holds just as well at a realistic box count.
    const target = { def: 2, arm: 0, boxes: 50 };
    const rofOnly = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: 'd3' })], target);
    const rofAndShred = computeSequenceOdds([attack({ stat: 20, pow: 0, rof: 'd3', criticalShred: true })], target);
    expect(rofAndShred.steps[0].shots[0].averageDamage).toBeGreaterThan(rofOnly.steps[0].shots[0].averageDamage);
    expect(rofAndShred.steps[0].shots[0].hitChance).toBeCloseTo(rofOnly.steps[0].shots[0].hitChance, 9);
  });

  it('runs multiple chained ROF attacks quickly (bounded shot-count branching, no combinatorial blowup)', () => {
    const attacks = Array.from({ length: 5 }, (_, i) => attack({ id: `${i}`, stat: 6 + (i % 3), pow: 12 + (i % 2), rof: '2d3' }));
    const bigTarget = { def: 14, arm: 16, boxes: 20 };

    const start = performance.now();
    const result = computeSequenceOdds(attacks, bigTarget);
    const elapsedMs = performance.now() - start;

    expect(result.steps).toHaveLength(5);
    expect(elapsedMs).toBeLessThan(2000);
  });
});

describe('sequence engine - Sustained Attack', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 6,
      pow: 14,
      ...overrides,
    };
  }

  it('raises average damage above the independent-shots baseline once shot 1 has hit', () => {
    // Without Sustained Attack, expected hits over 2 independent shots = 2p. With it, shot 2's own
    // hit chance becomes p + (1-p)*p (auto-hit if shot 1 already hit), so total expected hits =
    // p + [p + (1-p)*p] = 3p - p^2 - both derived from a plain single-shot baseline, not hardcoded.
    const target = { def: 13, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack()], target);
    const p = baseline.steps[0].shots[0].hitChance;
    const avgDamagePerHit = baseline.steps[0].shots[0].averageDamage / p;
    const withSustained = computeSequenceOdds([attack({ attackCount: 2, sustainedAttack: 'hit' })], target);
    expect(totalAverageDamage(withSustained.steps[0])).toBeCloseTo((3 * p - p * p) * avgDamagePerHit, 9);
  });

  it('Critical Sustained Attack only unlocks shot 2 on a CRIT, not just a hit', () => {
    // Shot 2's own hit chance becomes pCrit*1 + (1-pCrit)*pHit (auto-hit only if shot 1 crit), so
    // total expected hits = pHit + [pCrit + (1-pCrit)*pHit] = pHit*(2 - pCrit) + pCrit.
    const target = { def: 13, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack()], target);
    const pHit = baseline.steps[0].shots[0].hitChance;
    const pCrit = baseline.steps[0].shots[0].critChance;
    const avgDamagePerHit = baseline.steps[0].shots[0].averageDamage / pHit;
    const withCriticalSustained = computeSequenceOdds([attack({ attackCount: 2, sustainedAttack: 'crit' })], target);
    expect(totalAverageDamage(withCriticalSustained.steps[0])).toBeCloseTo((pHit * (2 - pCrit) + pCrit) * avgDamagePerHit, 9);
  });

  it("has no effect on the first shot's own Hit/Crit chance", () => {
    const target = { def: 13, arm: 0, boxes: 1000 };
    const baseline = computeSequenceOdds([attack()], target);
    const withSustained = computeSequenceOdds([attack({ attackCount: 2, sustainedAttack: 'hit' })], target);
    expect(withSustained.steps[0].shots[0].hitChance).toBeCloseTo(baseline.steps[0].shots[0].hitChance, 9);
    expect(withSustained.steps[0].shots[0].critChance).toBeCloseTo(baseline.steps[0].shots[0].critChance, 9);
  });

  it('composes with ROF: still raises damage when the extra shot comes from rof, not # Atks', () => {
    const target = { def: 13, arm: 0, boxes: 1000 };
    const rofOnly = computeSequenceOdds([attack({ type: 'ranged', rof: 'd3' })], target);
    const rofWithSustained = computeSequenceOdds([attack({ type: 'ranged', rof: 'd3', sustainedAttack: 'hit' })], target);
    expect(totalAverageDamage(rofWithSustained.steps[0])).toBeGreaterThan(totalAverageDamage(rofOnly.steps[0]));
  });

  it("resets between rows - a later row's own hit chance is unaffected by an earlier row triggering sustained", () => {
    const target = { def: 13, arm: 0, boxes: 1000 };
    const row1 = attack({ id: '1', attackCount: 2, sustainedAttack: 'hit', forceAutoHit: true });
    const row2 = attack({ id: '2' });
    const combined = computeSequenceOdds([row1, row2], target);
    const row2Baseline = computeSequenceOdds([attack()], target);
    expect(combined.steps[1].shots[0].hitChance).toBeCloseTo(row2Baseline.steps[0].shots[0].hitChance, 9);
    expect(combined.steps[1].shots[0].averageDamage).toBeCloseTo(row2Baseline.steps[0].shots[0].averageDamage, 9);
  });
});

describe('sequence engine - Puppet Master', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is a no-op when hasPuppetMaster/attackerIndex are entirely absent (regression safety)', () => {
    const attacks = [attack({ id: '1' }), attack({ id: '2' })];
    const explicitlyOff = attacks.map((a) => ({ ...a, hasPuppetMaster: false, attackerIndex: 0 }));
    const withoutFields = computeSequenceOdds(attacks, target);
    const withExplicitFalse = computeSequenceOdds(explicitlyOff, target);
    expect(withExplicitFalse.finalDestroyChance).toBeCloseTo(withoutFields.finalDestroyChance, 9);
  });

  it('strictly improves the destroy chance for a single marginal attack', () => {
    const withoutPM = computeSequenceOdds([attack({ stat: 6, pow: 12 })], target);
    const withPM = computeSequenceOdds([attack({ stat: 6, pow: 12, hasPuppetMaster: true, attackerIndex: 0 })], target);
    expect(withPM.finalDestroyChance).toBeGreaterThan(withoutPM.finalDestroyChance);
  });

  it('spends the token on the FIRST missed attack roll - a fixed positional rule, not "whichever roll is best"', () => {
    // Attack 1 can NEVER hit - a single die (discarding the other) against a needed sum no roll
    // can reach, which also exempts it from the "natural 6 always hits" rule (see attack-model.ts)
    // - so the token is GUARANTEED to be spent there, never left to possibly carry over to attack
    // 2 (which, being any real roll, always has SOME nonzero hit chance - see below). An
    // omniscient-optimal spender might prefer saving the token for attack 2 instead (a "better"
    // roll to fix), but Puppet Master isn't optimal - it's exactly "the first missed attack roll".
    const neverHits = attack({ id: '1', stat: -500, modifiers: { discard: { lowest: 1 } } });
    const normalAttack = attack({ id: '2', stat: 6, pow: 12 });

    const withPM = computeSequenceOdds(
      [
        { ...neverHits, hasPuppetMaster: true, attackerIndex: 0 },
        { ...normalAttack, hasPuppetMaster: true, attackerIndex: 0 },
      ],
      target
    );
    // If the rule is genuinely positional, this should match manually rerolling ONLY attack 1's
    // own to-hit roll (the row's own Reroll toggle, applied to the exact roll Puppet Master
    // should be targeting) - not some smarter alternative that instead targeted attack 2. Exact
    // match (not just an improvement) is possible here specifically because attack 1 can never
    // hit even after a reroll, so the token is deterministically consumed there every time.
    const manualRerollFirstAttackOnly = computeSequenceOdds([{ ...neverHits, modifiers: { ...neverHits.modifiers, reroll: true } }, normalAttack], target);

    expect(withPM.finalDestroyChance).toBeCloseTo(manualRerollFirstAttackOnly.finalDestroyChance, 9);
  });

  it("still applies on top of the row's own already-configured reroll, if that roll still misses (stacks, doesn't skip it)", () => {
    // Already has its own Reroll toggled - still misses often even after that (stat -50) - Puppet
    // Master's rule is purely "did THIS roll (as actually configured) miss", so it applies its own
    // reroll again on top, rather than treating an already-rerolled roll as ineligible.
    const alreadyRerolling = attack({ stat: -50, modifiers: { reroll: true } });
    const withoutPM = computeSequenceOdds([alreadyRerolling], target);
    const withPM = computeSequenceOdds([{ ...alreadyRerolling, hasPuppetMaster: true, attackerIndex: 0 }], target);
    expect(withPM.finalDestroyChance).toBeGreaterThan(withoutPM.finalDestroyChance);
  });

  it('an auto-hit attack does NOT get a damage-roll check while a later real (missable) roll still exists', () => {
    // Attack 1 auto-hits with a deliberately weak (but not literally unimprovable) damage roll.
    // Attack 2 is any real roll, existing purely so attack 1 is NOT "guaranteed auto-hit for the
    // rest" (attack 2 could still miss) and isn't the last attack either - so attack 1 must NOT
    // get a damage check at all.
    const autoHitWeakDamage = attack({ id: '1', forceAutoHit: true, stat: 0, pow: 15 });
    const laterRealRoll = attack({ id: '2', stat: 6, pow: 12 });

    const withoutPM = computeSequenceOdds([autoHitWeakDamage, laterRealRoll], target);
    const withPM = computeSequenceOdds(
      [
        { ...autoHitWeakDamage, hasPuppetMaster: true, attackerIndex: 0 },
        { ...laterRealRoll, hasPuppetMaster: true, attackerIndex: 0 },
      ],
      target
    );
    // Attack 1's OWN step statistics are entirely determined by whether IT is eligible for the
    // damage check - a fact known before any dice are rolled (see the module doc comment), so this
    // is unaffected by anything attack 2 does and should be an EXACT match, not just "close":
    // if attack 1 were (wrongly) treated as eligible, its own average damage would rise.
    expect(withPM.steps[0].shots[0].averageDamage).toBeCloseTo(withoutPM.steps[0].shots[0].averageDamage, 9);
  });

  it("an auto-hit attack DOES get a damage-roll check once it's the attacker's last attack", () => {
    const realRollFirst = attack({ id: '1', stat: 50, pow: 12 }); // near-guaranteed hit (35/36) - rarely uses the token itself
    const autoHitLastWeakDamage = attack({ id: '2', forceAutoHit: true, stat: 0, pow: 15 }); // pow=arm: raw 2d6 damage, clearly improvable by rerolling a below-average roll

    const withoutPM = computeSequenceOdds([realRollFirst, autoHitLastWeakDamage], target);
    const withPM = computeSequenceOdds(
      [
        { ...realRollFirst, hasPuppetMaster: true, attackerIndex: 0 },
        { ...autoHitLastWeakDamage, hasPuppetMaster: true, attackerIndex: 0 },
      ],
      target
    );
    // The improvement shows up specifically on attack 2's OWN average damage - proof the check
    // reached the last (auto-hit) attack, not just a non-auto-hit roll somewhere in the sequence.
    expect(withPM.steps[1].shots[0].averageDamage).toBeGreaterThan(withoutPM.steps[1].shots[0].averageDamage);
  });

  it('degenerates to a no-op on an auto-hit attack whose damage roll can never matter either', () => {
    // forceAutoHit means there's no to-hit roll to reroll at all; pow=100 against boxes=1 means
    // even the WORST possible damage roll still destroys the target, so the damage reroll can't
    // matter either - both Puppet Master variants tie with "don't spend" here.
    const lethalTarget = { def: 13, arm: 15, boxes: 1 };
    const withoutPM = computeSequenceOdds([attack({ forceAutoHit: true, pow: 100 })], lethalTarget);
    const withPM = computeSequenceOdds([attack({ forceAutoHit: true, pow: 100, hasPuppetMaster: true, attackerIndex: 0 })], lethalTarget);
    expect(withPM.finalDestroyChance).toBeCloseTo(withoutPM.finalDestroyChance, 9);
    expect(withPM.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it('two different attackers each get their own independent token', () => {
    const attackerA = attack({ id: 'a', stat: 6, pow: 12, hasPuppetMaster: true, attackerIndex: 0 });
    const attackerB = attack({ id: 'b', stat: 6, pow: 12, hasPuppetMaster: true, attackerIndex: 1 });
    const attackerBNoPM = attack({ id: 'b', stat: 6, pow: 12 });

    const bothPM = computeSequenceOdds([attackerA, attackerB], target);
    const onlyAPM = computeSequenceOdds([attackerA, attackerBNoPM], target);

    expect(bothPM.finalDestroyChance).toBeGreaterThan(onlyAPM.finalDestroyChance);
  });

  it('Rate of Fire: still improves the result when a persistent effect makes shots within the volley asymmetric', () => {
    // Weaken (-2 DEF) triggers on a hit, so if an early shot in the volley hits, every LATER shot
    // faces an easier target than the first did - shots are no longer interchangeable, so this
    // exercises the token genuinely being re-evaluated shot by shot, not fixed once up front.
    const marginalRanged: Partial<SequencedAttack> = {
      type: 'ranged',
      stat: 5,
      pow: 10,
      rof: 'd3',
      statEffects: [{ type: 'weaken', trigger: 'hit' }],
    };
    const rofTarget = { def: 15, arm: 10, boxes: 5 };
    const withoutPM = computeSequenceOdds([attack(marginalRanged)], rofTarget);
    const withPM = computeSequenceOdds([attack({ ...marginalRanged, hasPuppetMaster: true, attackerIndex: 0 })], rofTarget);
    expect(withoutPM.finalDestroyChance).toBeGreaterThan(0);
    expect(withPM.finalDestroyChance).toBeGreaterThan(withoutPM.finalDestroyChance);
  });

  it('Critical Shred: still improves the chain-wide expected damage with the token active', () => {
    const target = { def: 2, arm: 0, boxes: 1000 };
    const withoutPM = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true })], target);
    const withPM = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true, hasPuppetMaster: true, attackerIndex: 0 })], target);
    expect(withPM.steps[0].shots[0].averageDamage).toBeGreaterThan(withoutPM.steps[0].shots[0].averageDamage);
  });

  it('composes correctly with the target\'s own Focus spending (nested two-sided optimization)', () => {
    const attacks = [attack({ id: '1', stat: 6, pow: 12 }), attack({ id: '2', stat: 6, pow: 12 })];
    const withPmFlags = (list: SequencedAttack[]) => list.map((a) => ({ ...a, hasPuppetMaster: true, attackerIndex: 0 }));

    const neither = computeSequenceOdds(attacks, { def: 13, arm: 15, boxes: 5 });
    const focusOnly = computeSequenceOdds(attacks, { def: 13, arm: 15, boxes: 5, focusPoints: 1 });
    const pmOnly = computeSequenceOdds(withPmFlags(attacks), { def: 13, arm: 15, boxes: 5 });
    const both = computeSequenceOdds(withPmFlags(attacks), { def: 13, arm: 15, boxes: 5, focusPoints: 1 });

    // Adding the attacker's token can only ever help the attacker (raise or hold destroy chance);
    // adding the target's Focus can only ever help the target (lower or hold it) - both should
    // compose monotonically, with "both" sandwiched between the two single-side results.
    expect(pmOnly.finalDestroyChance).toBeGreaterThanOrEqual(neither.finalDestroyChance);
    expect(focusOnly.finalDestroyChance).toBeLessThanOrEqual(neither.finalDestroyChance);
    expect(both.finalDestroyChance).toBeLessThanOrEqual(pmOnly.finalDestroyChance);
    expect(both.finalDestroyChance).toBeGreaterThanOrEqual(focusOnly.finalDestroyChance);
  });

  it('probability mass is conserved with the token active', () => {
    const attacks = [
      attack({ id: '1', hasPuppetMaster: true, attackerIndex: 0 }),
      attack({ id: '2', hasPuppetMaster: true, attackerIndex: 0 }),
    ];
    const result = computeSequenceOdds(attacks, target);
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });
});

describe('sequence engine - Knowledge of the Damned', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is a no-op when both counters are 0/absent, even with Puppet Master + Focus + Fury active (regression safety)', () => {
    const attacks = [attack({ id: '1', hasPuppetMaster: true, attackerIndex: 0 }), attack({ id: '2', stat: 6, pow: 12 })];
    const targetWithResources = { ...target, focusPoints: 1, furyPoints: 1 };
    const withoutFields = computeSequenceOdds(attacks, targetWithResources);
    const withZeroKotd = computeSequenceOdds(attacks, {
      ...targetWithResources,
      offensiveKnowledgeOfTheDamned: 0,
      defensiveKnowledgeOfTheDamned: 0,
    });
    expect(withZeroKotd.finalDestroyChance).toBeCloseTo(withoutFields.finalDestroyChance, 9);
  });

  it('Offensive Knowledge of the Damned with exactly 1 charge collapses onto Puppet Master\'s own rule', () => {
    const neverHits = attack({ id: '1', stat: -500, modifiers: { discard: { lowest: 1 } } });
    const normalAttack = attack({ id: '2', stat: 6, pow: 12 });

    const withPM = computeSequenceOdds(
      [
        { ...neverHits, hasPuppetMaster: true, attackerIndex: 0 },
        { ...normalAttack, hasPuppetMaster: true, attackerIndex: 0 },
      ],
      target
    );
    const withOffKotd = computeSequenceOdds([neverHits, normalAttack], { ...target, offensiveKnowledgeOfTheDamned: 1 });

    expect(withOffKotd.finalDestroyChance).toBeCloseTo(withPM.finalDestroyChance, 9);
  });

  it("the reserve rule: 2 charges are enough to also check position 1's damage roll, but 1 charge is not", () => {
    // Position 1 auto-hits with a deliberately weak (but improvable - pow=arm, raw damage is plain
    // 2d6) damage roll. Position 2 is a real (missable) roll, so position 1 is NOT "guaranteed
    // auto-hit for the rest" and isn't the last attack - the reserve rule needs charges-after-here
    // >= 1 (the one remaining missable roll at position 2) for position 1 to be checked at all.
    const autoHitWeakDamage = attack({ id: '1', forceAutoHit: true, stat: 0, pow: 15 });
    const laterRealRoll = attack({ id: '2', stat: 6, pow: 12 });

    const without = computeSequenceOdds([autoHitWeakDamage, laterRealRoll], target);
    const with1Charge = computeSequenceOdds([autoHitWeakDamage, laterRealRoll], { ...target, offensiveKnowledgeOfTheDamned: 1 });
    const with2Charges = computeSequenceOdds([autoHitWeakDamage, laterRealRoll], { ...target, offensiveKnowledgeOfTheDamned: 2 });

    // 1 charge - 1 spent here = 0 remaining, less than the 1 remaining missable roll at position 2:
    // NOT eligible, position 1 stays exactly as bad as the no-KotD baseline.
    expect(with1Charge.steps[0].shots[0].averageDamage).toBeCloseTo(without.steps[0].shots[0].averageDamage, 9);
    // 2 charges - 1 spent here = 1 remaining, exactly covers position 2: a safe surplus, so
    // position 1's damage roll DOES get checked.
    expect(with2Charges.steps[0].shots[0].averageDamage).toBeGreaterThan(without.steps[0].shots[0].averageDamage);
  });

  it('is a GLOBAL pool shared across every attacker, unlike Puppet Master\'s per-attacker token', () => {
    const attackerA = attack({ id: 'a', stat: 6, pow: 12 });
    const attackerB = attack({ id: 'b', stat: 6, pow: 12 });

    const neither = computeSequenceOdds([attackerA, attackerB], target);
    const with1Charge = computeSequenceOdds([attackerA, attackerB], { ...target, offensiveKnowledgeOfTheDamned: 1 });
    const with2Charges = computeSequenceOdds([attackerA, attackerB], { ...target, offensiveKnowledgeOfTheDamned: 2 });
    const bothWithOwnPmToken = computeSequenceOdds(
      [
        { ...attackerA, hasPuppetMaster: true, attackerIndex: 0 },
        { ...attackerB, hasPuppetMaster: true, attackerIndex: 1 },
      ],
      target
    );

    // A single SHARED charge can only ever fix one of the two attacks' misses - strictly weaker
    // than giving each attacker their own independent Puppet Master token.
    expect(with1Charge.finalDestroyChance).toBeGreaterThan(neither.finalDestroyChance);
    expect(with1Charge.finalDestroyChance).toBeLessThan(bothWithOwnPmToken.finalDestroyChance);
    expect(with2Charges.finalDestroyChance).toBeGreaterThan(with1Charge.finalDestroyChance);
  });

  it("the reserve rule counts a Rate of Fire attack's ACTUAL remaining shots, not just 1 per row", () => {
    const rofAttack: Partial<SequencedAttack> = { type: 'ranged', stat: 6, pow: 15, rof: 'd3' };
    const rofTarget = { def: 13, arm: 15, boxes: 100 };

    const without = computeSequenceOdds([attack(rofAttack)], rofTarget);
    const with1Charge = computeSequenceOdds([attack(rofAttack)], { ...rofTarget, offensiveKnowledgeOfTheDamned: 1 });
    const with3Charges = computeSequenceOdds([attack(rofAttack)], { ...rofTarget, offensiveKnowledgeOfTheDamned: 3 });

    // With 1 charge, only the LAST shot of whichever K a branch drew is ever eligible (0 remaining
    // shots after it) - some improvement, but strictly less than with 3 charges (enough to cover
    // even the FIRST shot of a full 3-shot volley), which lets every shot in every branch qualify.
    expect(with1Charge.steps[0].shots[0].averageDamage).toBeGreaterThan(without.steps[0].shots[0].averageDamage);
    expect(with3Charges.steps[0].shots[0].averageDamage).toBeGreaterThan(with1Charge.steps[0].shots[0].averageDamage);
  });

  it('the reserve rule counts a Critical-Shred-active row as ONE roll opportunity, not expanded by chain depth', () => {
    const autoHitWeakDamage = attack({ id: '1', forceAutoHit: true, stat: 0, pow: 15 });
    const laterShredRoll = attack({ id: '2', stat: 6, pow: 12, criticalShred: true });

    const without = computeSequenceOdds([autoHitWeakDamage, laterShredRoll], target);
    const with2Charges = computeSequenceOdds([autoHitWeakDamage, laterShredRoll], { ...target, offensiveKnowledgeOfTheDamned: 2 });

    // If Critical Shred's chain depth were (wrongly) counted as multiple roll opportunities at
    // position 2, 2 charges wouldn't be nearly enough of a surplus to check position 1's damage
    // roll - the reserve rule would keep both charges in reserve instead. Treated correctly (one
    // opportunity per ROW, regardless of Shred), 2 charges IS enough.
    expect(with2Charges.steps[0].shots[0].averageDamage).toBeGreaterThan(without.steps[0].shots[0].averageDamage);
  });

  it("still spends its own charge on a roll Puppet Master already rerolled (stacks, doesn't skip it, matching the cumulative spec)", () => {
    const neverHitsWithPM = attack({ id: '1', stat: -500, modifiers: { discard: { lowest: 1 } }, hasPuppetMaster: true, attackerIndex: 0 });
    const marginalRow2 = attack({ id: '2', stat: 6, pow: 12 });

    const pmOnly = computeSequenceOdds([neverHitsWithPM, marginalRow2], target);
    const pmPlusOffKotd = computeSequenceOdds([neverHitsWithPM, marginalRow2], { ...target, offensiveKnowledgeOfTheDamned: 1 });

    // Row 1 can NEVER hit (0% even after any number of rerolls), so the offensive charge achieves
    // nothing extra there - but it IS still consumed there (stacking with Puppet Master's own token
    // on the exact same roll, per the "cumulative with other rerolls" spec), not held back for row
    // 2's genuinely useful miss chance. If it were (wrongly) preserved instead, row 2 would show a
    // measurable improvement here that this exact-match assertion would catch.
    expect(pmPlusOffKotd.finalDestroyChance).toBeCloseTo(pmOnly.finalDestroyChance, 9);
  });

  it('Defensive Knowledge of the Damned picks the ATTACK roll when rerolling it helps more than rerolling damage ever could', () => {
    // Any hit is guaranteed lethal (pow=100 against boxes=5) - a damage-roll reroll can NEVER
    // change the outcome, so any improvement here must come from the attack-roll candidate.
    const overkillAttack = attack({ stat: 8, pow: 100 });
    const without = computeSequenceOdds([overkillAttack], target);
    const with1Charge = computeSequenceOdds([overkillAttack], { ...target, defensiveKnowledgeOfTheDamned: 1 });
    expect(with1Charge.finalDestroyChance).toBeLessThan(without.finalDestroyChance);
  });

  it('Defensive Knowledge of the Damned picks the DAMAGE roll when the attack auto-hits (no attack roll exists to reroll)', () => {
    // forceAutoHit means there's no attack roll at all; pow=arm means raw damage is plain 2d6
    // (2-12), and boxes=8 sits inside that range so some outcomes are lethal and some aren't -
    // any improvement here must come from the damage-roll candidate.
    const autoHitVariableDamage = attack({ forceAutoHit: true, stat: 0, pow: 15 });
    const variableTarget = { def: 13, arm: 15, boxes: 8 };
    const without = computeSequenceOdds([autoHitVariableDamage], variableTarget);
    const with1Charge = computeSequenceOdds([autoHitVariableDamage], { ...variableTarget, defensiveKnowledgeOfTheDamned: 1 });
    expect(with1Charge.finalDestroyChance).toBeLessThan(without.finalDestroyChance);
  });

  it('more Defensive Knowledge of the Damned charges never makes destroy chance worse (monotonic)', () => {
    const attacks = [attack({ id: '1', stat: 8, pow: 14 }), attack({ id: '2', stat: 8, pow: 14 })];
    const c0 = computeSequenceOdds(attacks, { ...target, defensiveKnowledgeOfTheDamned: 0 });
    const c1 = computeSequenceOdds(attacks, { ...target, defensiveKnowledgeOfTheDamned: 1 });
    const c2 = computeSequenceOdds(attacks, { ...target, defensiveKnowledgeOfTheDamned: 2 });
    expect(c1.finalDestroyChance).toBeLessThanOrEqual(c0.finalDestroyChance + 1e-9);
    expect(c2.finalDestroyChance).toBeLessThanOrEqual(c1.finalDestroyChance + 1e-9);
  });

  it("composes independently with the target's own Focus spending on the same roll", () => {
    const attacks = [attack({ id: '1', stat: 8, pow: 14 }), attack({ id: '2', stat: 8, pow: 14 })];
    const neither = computeSequenceOdds(attacks, target);
    const focusOnly = computeSequenceOdds(attacks, { ...target, focusPoints: 1 });
    const kotdDefOnly = computeSequenceOdds(attacks, { ...target, defensiveKnowledgeOfTheDamned: 1 });
    const both = computeSequenceOdds(attacks, { ...target, focusPoints: 1, defensiveKnowledgeOfTheDamned: 1 });

    expect(focusOnly.finalDestroyChance).toBeLessThanOrEqual(neither.finalDestroyChance);
    expect(kotdDefOnly.finalDestroyChance).toBeLessThanOrEqual(neither.finalDestroyChance);
    expect(both.finalDestroyChance).toBeLessThanOrEqual(focusOnly.finalDestroyChance + 1e-9);
    expect(both.finalDestroyChance).toBeLessThanOrEqual(kotdDefOnly.finalDestroyChance + 1e-9);
  });

  it(
    'probability mass is conserved with every mechanic simultaneously active',
    () => {
      // Deliberately modest charge/point counts (1 each, not the full 0-10 range) - combining
      // Focus/Fury/Puppet Master/both Knowledge of the Damned pools/ROF/Critical Shred all at
      // once is a genuine multiplicative state-space cost (see the module doc comment's
      // performance note), so this integration check favors BREADTH of active mechanics over
      // maximum point totals, which the per-mechanic tests above already cover individually.
      const attacks: SequencedAttack[] = [
        attack({ id: '1', hasPuppetMaster: true, attackerIndex: 0, criticalShred: true, stat: 9, pow: 8 }),
        attack({ id: '2', type: 'ranged', rof: 'd3', stat: 5, pow: 10 }),
      ];
      const result = computeSequenceOdds(attacks, {
        ...target,
        focusPoints: 1,
        furyPoints: 1,
        offensiveKnowledgeOfTheDamned: 1,
        defensiveKnowledgeOfTheDamned: 1,
      });
      const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
      expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
    },
    20000
  );
});

describe('sequence engine - Attacker Focus (boost attack/damage rolls)', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is a no-op when attackerFocus is absent or 0 (regression safety)', () => {
    const attacks = [attack({ id: '1' }), attack({ id: '2' })];
    const explicitlyZero = attacks.map((a) => ({ ...a, attackerIndex: 0, attackerFocus: 0 }));
    const withoutField = computeSequenceOdds(attacks, target);
    const withZero = computeSequenceOdds(explicitlyZero, target);
    expect(withZero.finalDestroyChance).toBeCloseTo(withoutField.finalDestroyChance, 9);
  });

  it('strictly improves the destroy chance for a single marginal attack by boosting the attack roll', () => {
    const withoutFocus = computeSequenceOdds([attack({ stat: 6, pow: 12 })], target);
    const withFocus = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1 })], target);
    expect(withFocus.finalDestroyChance).toBeGreaterThan(withoutFocus.finalDestroyChance);
  });

  it('boosts the damage roll instead when the attack roll is already guaranteed to hit (auto-hit)', () => {
    // An auto-hit attack rolls no to-hit dice at all (see attack-model.ts), so boosting the attack
    // roll is worthless here - the true-optimal policy should spend the point on the damage roll
    // instead, strictly increasing average damage without changing hit/crit chance at all (an
    // auto-hit attack can never crit). Ranged, so buying an extra melee attack (Phase 3) isn't a
    // competing use of the point - isolates the damage-roll-boost decision on its own.
    const guaranteedHit = attack({ stat: 6, pow: 12, type: 'ranged', forceAutoHit: true });
    const without = computeSequenceOdds([guaranteedHit], target);
    const withFocus = computeSequenceOdds([{ ...guaranteedHit, attackerIndex: 0, attackerFocus: 1 }], target);
    expect(withFocus.steps[0].shots[0].averageDamage).toBeGreaterThan(without.steps[0].shots[0].averageDamage);
    expect(withFocus.steps[0].shots[0].hitChance).toBeCloseTo(without.steps[0].shots[0].hitChance, 9);
    expect(withFocus.steps[0].shots[0].critChance).toBeCloseTo(0, 9);
  });

  it('composes correctly with Puppet Master (a boosted attack roll is what Puppet Master\'s own reroll redraws from)', () => {
    const both = computeSequenceOdds(
      [attack({ stat: 6, pow: 12, hasPuppetMaster: true, attackerIndex: 0, attackerFocus: 1 })],
      target
    );
    const pmOnly = computeSequenceOdds([attack({ stat: 6, pow: 12, hasPuppetMaster: true, attackerIndex: 0 })], target);
    const focusOnly = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1 })], target);
    expect(both.finalDestroyChance).toBeGreaterThanOrEqual(pmOnly.finalDestroyChance - 1e-9);
    expect(both.finalDestroyChance).toBeGreaterThanOrEqual(focusOnly.finalDestroyChance - 1e-9);
    const survivalMass = both.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(both.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('more Focus never hurts and probability mass stays conserved once it runs out mid-sequence', () => {
    const attacksWith = (focus: number) => [
      attack({ id: '1', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: focus }),
      attack({ id: '2', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: focus }),
    ];
    const with1 = computeSequenceOdds(attacksWith(1), target);
    const with2 = computeSequenceOdds(attacksWith(2), target);
    expect(with2.finalDestroyChance).toBeGreaterThanOrEqual(with1.finalDestroyChance - 1e-9);
    const survivalMass = with1.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(with1.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('two different attackers each get their own independent Focus pool', () => {
    const attackerA = attack({ id: 'a', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1 });
    const attackerB = attack({ id: 'b', stat: 6, pow: 12, attackerIndex: 1, attackerFocus: 1 });
    const attackerBNoFocus = attack({ id: 'b', stat: 6, pow: 12 });

    const bothFocus = computeSequenceOdds([attackerA, attackerB], target);
    const onlyAFocus = computeSequenceOdds([attackerA, attackerBNoFocus], target);
    expect(bothFocus.finalDestroyChance).toBeGreaterThanOrEqual(onlyAFocus.finalDestroyChance - 1e-9);
  });

  it('throws when attackerFocus exceeds the realistic point cap', () => {
    expect(() => computeSequenceOdds([attack({ attackerIndex: 0, attackerFocus: 11 })], target)).toThrow();
  });
});

describe('sequence engine - Boosted (free, unstackable +1 die on the attack or damage roll)', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  // The engine builds SequencedAttack objects directly here, bypassing toSequencedAttack - so every
  // test below sets BOTH the baked-in `modifiers`/`damageModifiers.boostDice: 1` AND the
  // `boostedAttack`/`boostedDamage` flag together, mirroring exactly what toSequencedAttack would
  // produce for a "Boosted" toggle switched on.

  it('is a no-op when neither flag is set (regression safety)', () => {
    const withoutFields = computeSequenceOdds([attack({ stat: 6, pow: 12 })], target);
    const explicitlyOff = computeSequenceOdds([attack({ stat: 6, pow: 12, boostedAttack: false, boostedDamage: false })], target);
    expect(explicitlyOff.finalDestroyChance).toBeCloseTo(withoutFields.finalDestroyChance, 9);
  });

  it('a Boosted attack roll improves the to-hit chance over an otherwise-identical unboosted roll', () => {
    const unboosted = computeSequenceOdds([attack({ stat: 6, pow: 12 })], target);
    const boosted = computeSequenceOdds([attack({ stat: 6, pow: 12, modifiers: { boostDice: 1 }, boostedAttack: true })], target);
    expect(boosted.steps[0].shots[0].hitChance).toBeGreaterThan(unboosted.steps[0].shots[0].hitChance);
  });

  it('a Boosted damage roll improves average damage over an otherwise-identical unboosted roll', () => {
    // forceAutoHit isolates the damage-roll effect from to-hit variance, same technique as the
    // "boosts the damage roll instead when auto-hit" Attacker Focus test above.
    const unboosted = computeSequenceOdds([attack({ stat: 6, pow: 12, type: 'ranged', forceAutoHit: true })], target);
    const boosted = computeSequenceOdds(
      [attack({ stat: 6, pow: 12, type: 'ranged', forceAutoHit: true, damageModifiers: { boostDice: 1 }, boostedDamage: true })],
      target
    );
    expect(boosted.steps[0].shots[0].averageDamage).toBeGreaterThan(unboosted.steps[0].shots[0].averageDamage);
  });

  it('Focus never spends on an already-Boosted attack roll (a roll can only be boosted once)', () => {
    const result = computeSequenceOdds(
      [attack({ stat: 6, pow: 12, modifiers: { boostDice: 1 }, boostedAttack: true, attackerIndex: 0, attackerFocus: 3 })],
      target
    );
    const tally = result.focusStrategy[0];
    const boostAttackMass = (tally.healthy ?? []).reduce((s, t) => s + t.boostAttackMass, 0) + (tally.debuffed ?? []).reduce((s, t) => s + t.boostAttackMass, 0);
    expect(boostAttackMass).toBe(0);
  });

  it('Focus never spends on an already-Boosted damage roll (a roll can only be boosted once)', () => {
    const result = computeSequenceOdds(
      [attack({ stat: 6, pow: 12, damageModifiers: { boostDice: 1 }, boostedDamage: true, attackerIndex: 0, attackerFocus: 3 })],
      target
    );
    const tally = result.focusStrategy[0];
    const boostDamageMass = (tally.healthy ?? []).reduce((s, t) => s + t.boostDamageMass, 0) + (tally.debuffed ?? []).reduce((s, t) => s + t.boostDamageMass, 0);
    expect(boostDamageMass).toBe(0);
  });

  it('Boosted on one roll only gates THAT roll - Focus can still boost the other', () => {
    const result = computeSequenceOdds(
      [attack({ stat: 6, pow: 12, modifiers: { boostDice: 1 }, boostedAttack: true, attackerIndex: 0, attackerFocus: 3 })],
      target
    );
    const tally = result.focusStrategy[0];
    const boostDamageMass = (tally.healthy ?? []).reduce((s, t) => s + t.boostDamageMass, 0) + (tally.debuffed ?? []).reduce((s, t) => s + t.boostDamageMass, 0);
    expect(boostDamageMass).toBeGreaterThan(0);
  });

  it('probability mass is conserved with both flags active alongside Focus buying', () => {
    const result = computeSequenceOdds(
      [
        attack({
          stat: 6, pow: 12, modifiers: { boostDice: 1 }, damageModifiers: { boostDice: 1 },
          boostedAttack: true, boostedDamage: true, attackerIndex: 0, attackerFocus: 3,
        }),
      ],
      target
    );
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });
});

describe('sequence engine - Attacker Focus (buy an extra attack)', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('finalDestroyChance is strictly monotonic across a wide sweep of Focus values (regression: a stale "keep considering buying" value was once compared against itself as the "stop" baseline, causing occasional REGRESSIONS at higher Focus counts, not just missed improvements)', () => {
    const values = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(
      (f) => computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: f })], target).finalDestroyChance
    );
    for (let i = 1; i < values.length; i++) {
      expect(values[i]).toBeGreaterThanOrEqual(values[i - 1] - 1e-9);
    }
  });

  it('buys an extra attack when that beats what boosting the same roll alone could achieve', () => {
    // Same stats/Focus on both - only the melee one can buy (buying is melee-only, see the module
    // doc comment). With 2 points, a whole extra independent attack (buying) should outperform
    // whatever boosting a single existing roll can achieve with the ranged one.
    const melee = computeSequenceOdds([attack({ stat: 6, pow: 12, type: 'melee', attackerIndex: 0, attackerFocus: 2 })], target);
    const ranged = computeSequenceOdds([attack({ stat: 6, pow: 12, type: 'ranged', attackerIndex: 0, attackerFocus: 2 })], target);
    expect(melee.finalDestroyChance).toBeGreaterThan(ranged.finalDestroyChance);
  });

  it('probability mass is conserved when buying extra attacks', () => {
    const result = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3 })], target);
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('handles multiple candidate melee weapons when buying without crashing or leaking probability mass', () => {
    const attacks = [
      attack({ id: 'a', stat: 6, pow: 4, attackerIndex: 0, attackerFocus: 2 }),
      attack({ id: 'b', stat: 5, pow: 8, attackerIndex: 0, attackerFocus: 2 }),
    ];
    const result = computeSequenceOdds(attacks, target);
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
    expect(result.finalDestroyChance).toBeGreaterThan(0);
  });

  it("composes correctly with the target's own Focus/Fury mitigation on a bought shot", () => {
    const richTarget = { ...target, focusPoints: 2, furyPoints: 1 };
    const without = computeSequenceOdds([attack({ stat: 6, pow: 12 })], richTarget);
    const withBuying = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 2 })], richTarget);
    expect(withBuying.finalDestroyChance).toBeGreaterThanOrEqual(without.finalDestroyChance - 1e-9);
    const survivalMass = withBuying.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(withBuying.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('a bought attack can still chain via Critical Shred if that weapon has it', () => {
    // 30 boxes (not the UI's own 99-box ceiling, let alone 1000) is already far more than a POW-0
    // weapon can plausibly reach even chaining Critical Shred to its own MAX_SHRED_DEPTH cap -
    // mass conservation is a math invariant that holds at ANY box count, so this stays a real test
    // of the shred+buy interaction while keeping the state space (and the Focus-preserved-for-
    // longer effect of the damage-aware buy-vs-boost fix - see `outcomeScore`'s own doc comment)
    // cheap enough for a unit test.
    const shredTarget = { def: 2, arm: 0, boxes: 30 };
    const without = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true })], shredTarget);
    const withBuying = computeSequenceOdds([attack({ stat: 20, pow: 0, criticalShred: true, attackerIndex: 0, attackerFocus: 1 })], shredTarget);
    expect(withBuying.finalDestroyChance).toBeGreaterThanOrEqual(without.finalDestroyChance - 1e-9);
    const survivalMass = withBuying.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(withBuying.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('is a no-op for a ranged-only attacker (buying is melee-only, boosting still applies)', () => {
    const withoutFocus = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12 })], target);
    const withFocus = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3 })], target);
    // Boosting still improves things (Phase 2), but never as much as the melee/ranged comparison
    // above shows buying can - just confirm no crash and mass conservation here.
    expect(withFocus.finalDestroyChance).toBeGreaterThanOrEqual(withoutFocus.finalDestroyChance - 1e-9);
    const survivalMass = withFocus.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(withFocus.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('runs a multi-attack sequence with buying active quickly (no combinatorial blowup)', () => {
    const attacks = Array.from({ length: 5 }, (_, i) => attack({ id: `${i}`, stat: 6 + (i % 3), pow: 10 + (i % 2), attackerIndex: 0, attackerFocus: 2 }));
    const bigTarget = { def: 14, arm: 16, boxes: 15 };

    const start = performance.now();
    const result = computeSequenceOdds(attacks, bigTarget);
    const elapsedMs = performance.now() - start;

    expect(result.finalDestroyChance).toBeGreaterThan(0);
    expect(elapsedMs).toBeLessThan(5000);
  });

  // Unconditional destroy/survival total, weighted average damage - see the identical helper in the
  // Attacker Charge describe block below for why this can't just be one shared module-level function.
  function avgDamage(result: ReturnType<typeof computeSequenceOdds>, boxesInitial: number): number {
    const survivalMass = result.survivalDistribution.reduce((sum, p) => sum + (boxesInitial - p.boxes) * p.probability, 0);
    return survivalMass + result.finalDestroyChance * boxesInitial;
  }

  it('keeps buying even once destroying the target is already impossible - it maximizes damage dealt, not just destroy chance (bug fix: a tie against "stop" used to leave both Focus AND the damage it could have dealt on the table - see buildBoughtAttacksValue\'s own doc comment)', () => {
    // 1000 boxes is far beyond anything a single POW-12-vs-ARM-15 weapon could ever reach even with
    // every one of 5 Focus points spent buying MORE attacks (each capped well under 20 damage) - so
    // finalDestroyChance is identically 0 whether Focus gets spent or not, isolating the fix's own
    // effect (more damage dealt) from any destroy-chance change (there isn't one).
    const unreachableTarget = { def: 13, arm: 15, boxes: 1000 };
    const withoutFocus = computeSequenceOdds([attack({ stat: 6, pow: 12 })], unreachableTarget);
    const withFocus = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 5 })], unreachableTarget);
    expect(withoutFocus.finalDestroyChance).toBeCloseTo(0, 9);
    expect(withFocus.finalDestroyChance).toBeCloseTo(0, 9);
    expect(avgDamage(withFocus, unreachableTarget.boxes)).toBeGreaterThan(avgDamage(withoutFocus, unreachableTarget.boxes));
  });

  it('the Focus strategy summary reports buying even when the target cannot possibly be destroyed', () => {
    const unreachableTarget = { def: 13, arm: 15, boxes: 1000 };
    const result = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3 })], unreachableTarget);
    const entry = result.focusStrategy.find((e) => e.attackerIndex === 0);
    const buyMass = entry?.healthy?.reduce((sum, w) => sum + w.buyMass, 0) ?? 0;
    expect(buyMass).toBeGreaterThan(0);
  });

  it('prefers buying a whole extra attack over boosting a single roll\'s damage, when destroying the target is impossible either way (bug fix: the boost-vs-buy tiebreak used to be "myopic" - only aware of boxes remaining right after ONE hit, with no visibility into what a saved Focus point could still buy later - see outcomeScore\'s own doc comment)', () => {
    // With exactly 1 Focus point, only 2 total swings are ever possible (the configured attack plus
    // at most one bought copy) - max damage per swing here is 2d6+3=15, so 2 swings can reach at
    // most 30, far short of 57 boxes: destroying the target is PROVABLY impossible regardless of
    // whether that one point boosts the configured attack's damage roll or buys a second swing, so
    // finalDestroyChance is identically 0 either way - isolating the decision purely to "which use
    // of the point deals more expected damage" (buying an entire extra 2d6+3 swing beats adding a
    // single die to one already-happening roll).
    const target = { def: 9, arm: 19, boxes: 57 };
    const withFocus = computeSequenceOdds([attack({ stat: 6, pow: 22, attackerIndex: 0, attackerFocus: 1 })], target);
    // Forces every roll (initial and any bought copy) to be ineligible for a further Focus-funded
    // boost, via the same `boostedAttack`/`boostedDamage` eligibility gates a real "Boosted" weapon
    // toggle uses - with no matching `modifiers.boostDice` bump, this adds no free dice, it just
    // makes buying the ONLY thing the one Focus point can be spent on.
    const buyOnly = computeSequenceOdds([attack({ stat: 6, pow: 22, attackerIndex: 0, attackerFocus: 1, boostedAttack: true, boostedDamage: true })], target);
    expect(withFocus.finalDestroyChance).toBeCloseTo(0, 9);
    expect(buyOnly.finalDestroyChance).toBeCloseTo(0, 9);
    expect(avgDamage(withFocus, target.boxes)).toBeCloseTo(avgDamage(buyOnly, target.boxes), 6);
  });

  it('still boosts the damage roll when buying could never deal damage on its own - the fix does not blindly prefer buying regardless of whether it helps', () => {
    // ARM (24) is high enough that an UNBOOSTED hit (2d6, max roll 12) can never punch through -
    // `max(0, 12 + 10 - 24)` is 0 even on the best possible roll - so buying more unboosted copies
    // of this weapon is worthless. A boosted damage roll (3d6, max 18) CAN exceed ARM on a high
    // enough roll, so a genuinely damage-aware policy should spend Focus boosting instead of buying.
    const target = { def: 4, arm: 24, boxes: 50 };
    const withFocus = computeSequenceOdds([attack({ stat: 10, pow: 10, attackerIndex: 0, attackerFocus: 2 })], target);
    expect(avgDamage(withFocus, target.boxes)).toBeGreaterThan(0);
    const entry = withFocus.focusStrategy.find((e) => e.attackerIndex === 0);
    const boostDamageMass = entry?.healthy?.reduce((sum, w) => sum + w.boostDamageMass + w.boostDamageMassBought, 0) ?? 0;
    expect(boostDamageMass).toBeGreaterThan(0);
  });
});

describe('sequence engine - Attacker Focus (Reload: per-weapon cap on buying a ranged weapon)', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is a no-op when reload is absent or 0 - a ranged weapon stays un-buyable (regression safety)', () => {
    const withoutField = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 2 })], target);
    const withZero = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 2, reload: 0 })], target);
    expect(withZero.finalDestroyChance).toBeCloseTo(withoutField.finalDestroyChance, 9);
  });

  it('lets a ranged weapon with a Reload value be bought, unlike one without', () => {
    const withoutReload = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 2 })], target);
    const withReload = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 2, reload: 2 })], target);
    expect(withReload.finalDestroyChance).toBeGreaterThan(withoutReload.finalDestroyChance);
  });

  it('caps buying at the Reload value even when more Focus remains, distinct from the Focus pool itself', () => {
    const bigTarget = { def: 13, arm: 15, boxes: 20 };
    const capped = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 5, reload: 1 })], bigTarget);
    const uncapped = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 5, reload: Infinity })], bigTarget);
    expect(uncapped.finalDestroyChance).toBeGreaterThan(capped.finalDestroyChance);
  });

  it('Reload: Infinity behaves exactly like an unrestricted melee weapon', () => {
    const melee = computeSequenceOdds([attack({ type: 'melee', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3 })], target);
    const rangedInfinite = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3, reload: Infinity })], target);
    expect(rangedInfinite.finalDestroyChance).toBeCloseTo(melee.finalDestroyChance, 9);
  });

  it('probability mass is conserved when buying a Reload-capped ranged weapon', () => {
    const result = computeSequenceOdds([attack({ type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3, reload: 2 })], target);
    const survivalMass = result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(result.finalDestroyChance + survivalMass).toBeCloseTo(1, 9);
  });

  it('never throws for being "too complex" regardless of how many Reload-capped weapons are active - there is no hard cap', () => {
    const bigTarget = { def: 13, arm: 15, boxes: 99 };
    const attacks = [0, 1, 2, 3, 4, 5].map((i) =>
      attack({ id: `${i}`, type: 'ranged', attackerIndex: 0, attackerFocus: 1, reload: 2 })
    );
    expect(() => computeSequenceOdds(attacks, bigTarget)).not.toThrow();
  });
});

describe('estimateSequenceComplexity', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is just (boxes+1) with no attacks and no target resources active', () => {
    expect(estimateSequenceComplexity([], { def: 13, arm: 15, boxes: 9 })).toBe(10);
  });

  it('multiplies in target Focus/Fury/Shield Guards/Scapegoats/Knowledge of the Damned, each as (value+1)', () => {
    const target: SequenceTarget = {
      def: 13,
      arm: 15,
      boxes: 9,
      focusPoints: 2,
      furyPoints: 1,
      shieldGuards: 3,
      scapegoats: 1,
      offensiveKnowledgeOfTheDamned: 2,
      defensiveKnowledgeOfTheDamned: 1,
    };
    expect(estimateSequenceComplexity([], target)).toBe(10 * 3 * 2 * 4 * 2 * 3 * 2);
  });

  it('multiplies in 2^N for N DISTINCT Puppet-Master-active attackers - repeat attacks from the same attacker do not double-count', () => {
    const attacks = [
      attack({ id: '1', attackerIndex: 0, hasPuppetMaster: true }),
      attack({ id: '2', attackerIndex: 0, hasPuppetMaster: true }),
      attack({ id: '3', attackerIndex: 1, hasPuppetMaster: true }),
    ];
    expect(estimateSequenceComplexity(attacks, { def: 13, arm: 15, boxes: 9 })).toBe(10 * 2 ** 2);
  });

  it('multiplies in (focus+1) per DISTINCT Focus-enabled attacker', () => {
    const attacks = [attack({ id: '1', attackerIndex: 0, attackerFocus: 3 }), attack({ id: '2', attackerIndex: 1, attackerFocus: 2 })];
    expect(estimateSequenceComplexity(attacks, { def: 13, arm: 15, boxes: 9 })).toBe(10 * 4 * 3);
  });

  it('multiplies in (reloadCap+1) per finite-Reload ranged weapon - Infinity reload (unlimited buying, like melee) contributes no factor at all', () => {
    const attacks = [
      attack({ id: '1', type: 'ranged', reload: 2 }),
      attack({ id: '2', type: 'ranged', reload: 1 }),
      attack({ id: '3', type: 'ranged', reload: Infinity }),
    ];
    expect(estimateSequenceComplexity(attacks, { def: 13, arm: 15, boxes: 9 })).toBe(10 * 3 * 2);
  });
});

describe('sequence engine - multiple targets - Reload persistence and downstream value awareness', () => {
  it('is cross-target value-aware for a Reload-capped weapon, not just locally optimal (mirrors the melee Attacker Focus case)', () => {
    // Same shape as "prefers buying an extra attack against a later target over a marginal boost
    // against this one" above, but with a Reload-capped RANGED weapon instead of an unrestricted
    // melee one - proves both that Reload state carries across targets (the SAME weapon row's one
    // charge is still available at target 2) and that the optimizer doesn't waste it boosting a
    // marginal roll against target 1 when preserving it for target 2 is worth far more.
    const weapon: SequencedAttack = {
      id: 'w', attackerName: 'A', label: 'Weapon', type: 'ranged', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1, reload: 1,
    };
    const target: SequenceTarget = { def: 'KD', arm: 14, boxes: 1 };

    const results = computeMultiTargetSequenceOdds([weapon], [target, target]);
    const chanceAll = chanceToDestroyAllTargets([weapon], results);

    // A slightly lower bar than the melee analog test (~0.945): a ranged weapon doesn't get
    // melee's own auto-hit-on-Knocked-Down bonus, so its odds are naturally a bit lower even with
    // Reload/Focus spent identically well - this is a real mechanical difference, not slack in the
    // Reload feature itself (the buyMass check right below is the real proof of value-awareness).
    expect(chanceAll).toBeGreaterThan(0.85);

    const target2Tally = results[1].result.focusStrategy[0];
    const buyMass = (target2Tally.healthy ?? []).reduce((sum, t) => sum + t.buyMass, 0) + (target2Tally.debuffed ?? []).reduce((sum, t) => sum + t.buyMass, 0);
    expect(buyMass).toBeGreaterThan(0.9);
  });
});

describe('sequence engine - Attacker Focus strategy summary', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  // `entry.healthy`/`entry.debuffed` are now arrays of per-weapon tallies (see FocusWeaponTally) -
  // these sum across every weapon, AND across the initial/bought phase split (`*MassBought`), so
  // tests below that only care "was this ever boosted at all" can still assert on a plain total.
  const sumBoostAttack = (tallies?: { boostAttackMass: number; boostAttackMassBought: number }[]) =>
    (tallies ?? []).reduce((s, t) => s + t.boostAttackMass + t.boostAttackMassBought, 0);
  const sumBoostDamage = (tallies?: { boostDamageMass: number; boostDamageMassBought: number }[]) =>
    (tallies ?? []).reduce((s, t) => s + t.boostDamageMass + t.boostDamageMassBought, 0);
  const sumBuy = (tallies?: { buyMass: number }[]) => (tallies ?? []).reduce((s, t) => s + t.buyMass, 0);

  // `summarizeFocusStrategy` now returns `FocusStrategyItem[]` (plain lines and/or branches with
  // their own nested lines) rather than flat strings - flattens everything into one string for
  // tests that only care whether some text appears somewhere, not the exact structure.
  const flatten = (items: readonly { kind: 'line' | 'branch'; text?: string; condition?: string; lines?: readonly string[] }[]) =>
    items.map((i) => (i.kind === 'line' ? i.text : `${i.condition}: ${(i.lines ?? []).join(' ')}`)).join(' ');

  it('is empty when no attacker has Focus active (regression safety)', () => {
    const result = computeSequenceOdds([attack({ stat: 6, pow: 12 })], target);
    expect(result.focusStrategy).toEqual([]);
  });

  it('records a healthy-situation entry for a Focus-enabled attacker and produces non-empty advice text', () => {
    const result = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 2 })], target);
    expect(result.focusStrategy).toHaveLength(1);
    const entry = result.focusStrategy[0];
    expect(entry.attackerIndex).toBe(0);
    expect(entry.debuffed).toBeUndefined();
    expect(entry.healthy).toBeDefined();
    const totalHealthyMass = sumBoostAttack(entry.healthy) + sumBoostDamage(entry.healthy) + sumBuy(entry.healthy);
    expect(totalHealthyMass).toBeGreaterThan(0);

    const text = summarizeFocusStrategy(entry);
    expect(text.length).toBeGreaterThan(0);
  });

  it('reports no spending when Focus never improves an already-certain outcome', () => {
    // forceAutoHit + massive POW vs 0 ARM/1 box: already-certain, maximal destruction regardless -
    // spending Focus here can never do better than doing nothing.
    const certainKill = attack({ forceAutoHit: true, pow: 100, attackerIndex: 0, attackerFocus: 3 });
    const result = computeSequenceOdds([certainKill], { def: 13, arm: 0, boxes: 1 });
    const entry = result.focusStrategy[0];
    const text = summarizeFocusStrategy(entry);
    expect(flatten(text)).toContain('Rarely worth spending Focus');
  });

  it('branches the summary by situation when the computed policy actually differs before/after Knocked Down', () => {
    // Two rows, same attacker: row 1 has a chance to knock the target down on a crit: whatever the
    // true-optimal policy actually decides for the healthy vs debuffed situation, both situations
    // should have SOME recorded data once Knocked Down becomes reachable.
    const attacks: SequencedAttack[] = [
      attack({ id: '1', stat: 9, pow: 8, attackerIndex: 0, attackerFocus: 4, statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '2', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 4 }),
    ];
    const result = computeSequenceOdds(attacks, target);
    const entry = result.focusStrategy[0];
    // At minimum, the healthy situation (row 1, before any knockdown could have happened yet) has
    // recorded data - the debuffed situation only appears in the branches where row 1 actually crit.
    expect(entry.healthy).toBeDefined();
    const text = summarizeFocusStrategy(entry);
    expect(text.length).toBeGreaterThan(0);
  });

  it('labels a branch with the SPECIFIC debuff that actually happened, not the generic "Knocked Down or Stationary" umbrella', () => {
    // Weapon 1 can only ever knock the target down (never Stationary), so the only real cause
    // reachable for this attacker's own "debuffed" bucket is Knocked Down - the branch condition
    // should say exactly that, not the coarse either-or phrasing.
    const attacks: SequencedAttack[] = [
      attack({ id: '1', label: 'Weapon 1', stat: 9, pow: 8, attackerIndex: 0, attackerFocus: 4, statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '2', label: 'Weapon 2', stat: 4, pow: 12, attackerIndex: 0, attackerFocus: 4 }),
    ];
    const result = computeSequenceOdds(attacks, target);
    const entry = result.focusStrategy[0];
    expect(entry.debuffed).toBeDefined();
    expect(entry.debuffCauses).toEqual(['knockedDown']);
    const conditions = summarizeFocusStrategy(entry)
      .filter((i): i is Extract<typeof i, { kind: 'branch' }> => i.kind === 'branch')
      .map((b) => b.condition);
    expect(conditions).toContain('If Knocked Down');
    expect(conditions.some((c) => c.includes('Stationary'))).toBe(false);

    // A Stationary-only trigger produces the mirror-image label.
    const stationaryAttacks: SequencedAttack[] = [
      attack({ id: '1', label: 'Weapon 1', stat: 9, pow: 8, attackerIndex: 0, attackerFocus: 4, statEffects: [{ type: 'stationary', trigger: 'crit' }] }),
      attack({ id: '2', label: 'Weapon 2', stat: 4, pow: 12, attackerIndex: 0, attackerFocus: 4 }),
    ];
    const stationaryResult = computeSequenceOdds(stationaryAttacks, target);
    const stationaryEntry = stationaryResult.focusStrategy[0];
    expect(stationaryEntry.debuffCauses).toEqual(['stationary']);
    const stationaryConditions = summarizeFocusStrategy(stationaryEntry)
      .filter((i): i is Extract<typeof i, { kind: 'branch' }> => i.kind === 'branch')
      .map((b) => b.condition);
    expect(stationaryConditions).toContain('If Stationary');
    expect(stationaryConditions.some((c) => c.includes('Knocked Down'))).toBe(false);
  });

  it('never wastes Focus boosting an attack roll that is already guaranteed to auto-hit (regression sweep, DEF: KD)', () => {
    // A DEF: KD target auto-hits every melee attack from the very first roll - boosting the attack
    // roll can therefore never do anything (see attack-model.ts: an auto-hit rolls no dice at all),
    // so a true-optimal policy should NEVER record any boostAttackMass here, regardless of POW/ARM/
    // boxes/Focus/MAT. Swept rather than a single case, since this is exactly the kind of decision a
    // narrow regression could silently reintroduce for only some combinations.
    for (const pow of [0, 4, 8, 12, 16]) {
      for (const arm of [0, 8, 15, 20, 25]) {
        for (const boxes of [1, 3, 6]) {
          for (const focus of [1, 4, 10]) {
            const atk: SequencedAttack = {
              id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'melee', stat: 6, pow,
              attackerIndex: 0, attackerFocus: focus,
            };
            const result = computeSequenceOdds([atk], { def: 'KD', arm, boxes });
            const entry = result.focusStrategy[0];
            const boostAttack = sumBoostAttack(entry?.debuffed) + sumBoostAttack(entry?.healthy);
            expect(boostAttack, `pow=${pow} arm=${arm} boxes=${boxes} focus=${focus}`).toBeLessThanOrEqual(1e-9);
          }
        }
      }
    }
  });

  it('a target that can only be hurt by boosting damage never mentions "boost attack rolls" in its summary', () => {
    // ARM 20 vs POW 8/2 damage dice: max unboosted non-crit damage is 12+8-20=0, so the true-optimal
    // policy MUST boost damage to ever destroy this DEF: KD (auto-hit, never-crits) target at all -
    // and, with 10 Focus and only a 1-box target, it's also worth BUYING further attacks to keep
    // trying once an earlier one fails, so the summary legitimately mentions both.
    const atk: SequencedAttack = {
      id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'melee', stat: 6, pow: 8,
      attackerIndex: 0, attackerFocus: 10,
    };
    const result = computeSequenceOdds([atk], { def: 'KD', arm: 20, boxes: 1 });
    expect(result.finalDestroyChance).toBeGreaterThan(0);
    const entry = result.focusStrategy[0];
    expect(entry.healthy).toBeUndefined();
    expect(sumBoostAttack(entry.debuffed)).toBeCloseTo(0, 9);
    expect(sumBoostDamage(entry.debuffed)).toBeGreaterThan(0);
    const text = flatten(summarizeFocusStrategy(entry));
    expect(text).toContain("🗡️ Attack's damage rolls");
    expect(text).not.toContain('attack rolls');
  });

  it('mentions BOTH boosted rolls when the true-optimal policy spends on both for the same roll, not just the larger one', () => {
    // RAT 6 vs DEF 15 is a hard roll to land at all, so with 2 Focus and a single ranged attack, the
    // true-optimal policy boosts the attack roll on essentially every branch (making the target
    // easier to hit in the first place) AND, on most of the resulting hits, ALSO boosts the damage
    // roll with the second point - two genuinely different decisions on the SAME roll, not
    // alternatives competing for the same probability mass. An earlier version of this summarizer
    // picked only the single larger tally and silently dropped the other action from the sentence.
    const atk: SequencedAttack = {
      id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'ranged', stat: 6, pow: 12,
      attackerIndex: 0, attackerFocus: 2,
    };
    const result = computeSequenceOdds([atk], { def: 15, arm: 15, boxes: 5 });
    const entry = result.focusStrategy[0];
    expect(sumBoostAttack(entry.healthy)).toBeGreaterThan(0);
    expect(sumBoostDamage(entry.healthy)).toBeGreaterThan(0);
    expect(summarizeFocusStrategy(entry)).toEqual([{ kind: 'line', text: "Boost 🏹 Attack's initial attack and damage rolls." }]);
  });

  it('reports initial-attack and buying advice as two separate unconditioned lines when they genuinely differ (no situation branching needed)', () => {
    // A single melee weapon with enough Focus to both boost the one configured swing AND, once
    // that's resolved, keep spending on bought attacks with the same weapon: the true-optimal
    // policy boosts the initial swing's attack AND damage rolls, but once buying, ALSO buys further
    // attacks with this weapon on top of boosting - a genuinely different action set per phase, not
    // just a difference in how strongly it's recommended. Since the target never gets debuffed here,
    // neither line needs an "if Knocked Down" branch - both are hoisted, unconditioned lines.
    const atk: SequencedAttack = {
      id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'melee', stat: 6, pow: 10,
      attackerIndex: 0, attackerFocus: 6,
    };
    const result = computeSequenceOdds([atk], { def: 15, arm: 10, boxes: 3 });
    const entry = result.focusStrategy[0];
    expect(entry.debuffed).toBeUndefined();
    const [tally] = entry.healthy!;
    expect(tally.boostAttackMassBought).toBeGreaterThan(0);
    expect(tally.boostDamageMassBought).toBeGreaterThan(0);
    expect(tally.buyMass).toBeGreaterThan(0);
    expect(summarizeFocusStrategy(entry)).toEqual([
      { kind: 'line', text: "Boost 🗡️ Attack's initial attack and damage rolls." },
      { kind: 'line', text: "Buy attacks with 🗡️ Attack and boost 🗡️ Attack's attack and damage rolls." },
    ]);
  });

  it('does not promote a near-noise boost action from a near-empty phase over a dominant buying action from the other phase (regression)', () => {
    // Reported scenario: MAT 8 vs DEF 7 already guarantees a hit on every melee swing, and Weapon
    // 1's damage roll is already boosted for free by Charge (`boostedDamage: true`, so Focus can
    // never usefully boost it either) - so the "initial attacks" phase has essentially nothing
    // worth boosting on either melee weapon. Only the far weaker ranged weapon (RAT 5, well below
    // ARM) ever has the true-optimal policy spend a sliver of Focus boosting it, in a handful of
    // rare branches. Comparing PURELY within that near-empty phase (the bug) let that sliver "win"
    // its own phase by default and get phrased as confidently as the genuinely dominant action:
    // buying more attacks with the strongest melee weapon, whose own mass (spent from the SAME
    // Focus pool) dwarfs it by 1-2 orders of magnitude.
    const attacks: SequencedAttack[] = [
      {
        id: 'w1', attackerName: 'Attacker', label: 'Weapon 1', type: 'melee', stat: 8, pow: 21, attackerIndex: 0,
        attackerFocus: 3, boostedDamage: true, damageModifiers: { boostDice: 1 },
      },
      { id: 'w2', attackerName: 'Attacker', label: 'Weapon 2', type: 'melee', stat: 8, pow: 16, attackerIndex: 0, attackerFocus: 3 },
      { id: 'w3', attackerName: 'Attacker', label: 'Weapon 3', type: 'ranged', stat: 5, pow: 14, attackerIndex: 0, attackerFocus: 3 },
    ];
    const result = computeSequenceOdds(attacks, { def: 7, arm: 22, boxes: 58 });
    const entry = result.focusStrategy[0];
    const text = flatten(summarizeFocusStrategy(entry));
    expect(text).toContain('Buy attacks with 🗡️ Weapon 1');
    expect(text).not.toContain('Weapon 3');
  });

  it('buying prefers the higher-POW candidate weapon even when the destroy-probability delta between them is too small for floating-point to represent (regression)', () => {
    // A target with far more boxes (100) than 5 Focus points' worth of buying could ever
    // realistically threaten: the TRUE destroy-probability difference between buying with a POW 12
    // vs a POW 16 weapon is so tiny it used to underflow to bit-identical doubles for both
    // candidates, and the naive `<` comparison (ties always keep whichever weapon was checked
    // first) silently bought with whichever weapon happened to be configured FIRST, regardless of
    // its actual POW - confirmed by swapping which weapon has the higher POW below and seeing the
    // "preferred" weapon follow the POW, not the array position.
    const higherPowFirst: SequencedAttack[] = [
      { id: '1', attackerName: 'Attacker', label: 'Weapon 1', type: 'melee', stat: 6, pow: 16, attackerIndex: 0, attackerFocus: 5 },
      { id: '2', attackerName: 'Attacker', label: 'Weapon 2', type: 'melee', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 5 },
    ];
    const higherPowSecond: SequencedAttack[] = [
      { id: '1', attackerName: 'Attacker', label: 'Weapon 1', type: 'melee', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 5 },
      { id: '2', attackerName: 'Attacker', label: 'Weapon 2', type: 'melee', stat: 6, pow: 16, attackerIndex: 0, attackerFocus: 5 },
    ];
    const target: SequenceTarget = { def: 'KD', arm: 15, boxes: 100 };

    const entryA = computeSequenceOdds(higherPowFirst, target).focusStrategy[0];
    const entryB = computeSequenceOdds(higherPowSecond, target).focusStrategy[0];

    // Both scenarios should buy with whichever weapon has POW 16, never the POW 12 one.
    expect(sumBuy(entryA.debuffed?.filter((t) => t.weaponLabel === 'Weapon 1'))).toBeGreaterThan(0);
    expect(sumBuy(entryA.debuffed?.filter((t) => t.weaponLabel === 'Weapon 2'))).toBeCloseTo(0, 9);
    expect(sumBuy(entryB.debuffed?.filter((t) => t.weaponLabel === 'Weapon 1'))).toBeCloseTo(0, 9);
    expect(sumBuy(entryB.debuffed?.filter((t) => t.weaponLabel === 'Weapon 2'))).toBeGreaterThan(0);
  });

  it('an attacker with leftover Focus can keep buying attacks against a second target once the first dies', () => {
    // Regression: `RowInjection.row === attacks.length` (every configured row already spent against
    // an earlier target) used to be silently dropped by both computeSequenceOdds (never read past
    // the last configured row) and computeMultiTargetSequenceOdds (excluded from `ownInjection` via
    // `rowActive`, which has no entry past the last row) - an attacker who destroyed target 1 with
    // leftover Focus could never spend it against target 2 at all, even though buying is melee-only
    // and target 2 is well within reach.
    const atk: SequencedAttack = {
      id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'melee', stat: 6, pow: 12,
      attackerIndex: 0, attackerFocus: 10,
    };
    const targets: SequenceTarget[] = [
      { def: 12, arm: 12, boxes: 1 },
      { def: 12, arm: 12, boxes: 1 },
    ];
    const results = computeMultiTargetSequenceOdds([atk], targets);
    expect(results).toHaveLength(2);
    expect(results[0].result.finalDestroyChance).toBeGreaterThan(0.99);
    expect(results[1].engagementChance).toBeGreaterThan(0.99);
    expect(results[1].result.finalDestroyChance).toBeGreaterThan(0.99);
    const survivalMass = results[1].result.survivalDistribution.reduce((acc, p) => acc + p.probability, 0);
    expect(results[1].result.finalDestroyChance + survivalMass).toBeCloseTo(results[1].engagementChance, 6);
  });

  it('leftover Focus keeps propagating to a third target too', () => {
    const atk: SequencedAttack = {
      id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'melee', stat: 6, pow: 12,
      attackerIndex: 0, attackerFocus: 10,
    };
    const targets: SequenceTarget[] = [
      { def: 12, arm: 12, boxes: 1 },
      { def: 12, arm: 12, boxes: 1 },
      { def: 12, arm: 12, boxes: 1 },
    ];
    const results = computeMultiTargetSequenceOdds([atk], targets);
    expect(results).toHaveLength(3);
    expect(results[2].engagementChance).toBeGreaterThan(0);
    expect(results[2].result.finalDestroyChance).toBeGreaterThan(0);
  });

  it('is a no-op for a second target when the attacker has no Focus left to spend (regression safety)', () => {
    // Without Focus (or with an attacker who has none configured), an exhausted single-shot weapon
    // correctly contributes NOTHING further to a second target - there's genuinely nothing left to
    // fire. This must stay true after the row-n fix above (which only ever activates for entries
    // that actually carry spendable Focus).
    const atk: SequencedAttack = {
      id: 'a', attackerName: 'Attacker', label: 'Attack', type: 'melee', stat: 6, pow: 12,
    };
    const targets: SequenceTarget[] = [
      { def: 12, arm: 12, boxes: 1 },
      { def: 12, arm: 12, boxes: 1 },
    ];
    const results = computeMultiTargetSequenceOdds([atk], targets);
    expect(results[1].engagementChance).toBe(0);
    expect(results[1].result.finalDestroyChance).toBe(0);
  });

  // Exercises a genuinely more expensive path than most tests here: an 18-box second target with
  // 3 Focus-enabled weapon rows means the cross-target downstream-value probe (see the "cross-target
  // value-aware" describe block above) ends up rebuilding a full backward induction for Cyrenia
  // once per distinct (row, F) combination it's asked about - correct, but not yet optimized (that
  // induction doesn't actually depend on the starting Focus/row at all, so today's repeated full
  // rebuilds are pure waste a future pass could memoize away) - past the default test timeout on a
  // loaded machine, hence the explicit bump here rather than in the runner config.
  it('names the correct weapon per target when different weapons do different things against different targets', () => {
    // A user-reported real-game case: a ranged attack scoped to a fragile solo (Vassal, 1 box) and
    // two melee weapons free to hit either target - and the summary should describe each target's
    // own policy BY WEAPON, not blur everything from both targets into one generic "boost attack
    // rolls and buy extra attacks" sentence. Since Melee1/Melee2 are unrestricted (eligible for
    // either target) and each individually strong enough to drop a 1-box/ARM12 solo on their own,
    // ANY of the three weapons already destroys Vassal on essentially every branch with ZERO Focus
    // spent - true-optimal play recognizes this and saves the entire 4-point pool for Cyrenia's
    // much tankier 18-box pool instead (see the cross-target downstream-value fix: an earlier,
    // less accurate version of that mechanism underestimated this and wastefully spent a sliver of
    // Focus boosting Ranged's own roll against Vassal even though it was never actually needed).
    const vassal = { def: 10, arm: 12, boxes: 1 };
    const cyrenia = { def: 13, arm: 16, boxes: 18 };
    const atks: SequencedAttack[] = [
      { id: 'ranged', attackerName: 'A', label: 'Ranged', type: 'ranged', stat: 7, pow: 13, attackerIndex: 0, attackerFocus: 4, eligibleTargetIndices: [0] },
      { id: 'melee1', attackerName: 'A', label: 'Melee1', type: 'melee', stat: 7, pow: 13, damageModifiers: { boostDice: 1 }, attackerIndex: 0, attackerFocus: 4 },
      { id: 'melee2', attackerName: 'A', label: 'Melee2', type: 'melee', stat: 7, pow: 10, damageModifiers: { boostDice: 1 }, attackerIndex: 0, attackerFocus: 4 },
    ];
    const results = computeMultiTargetSequenceOdds(atks, [vassal, cyrenia]);

    // Vassal dies essentially for free - confirms Focus wasn't needlessly spent defending an
    // already-overwhelming matchup.
    expect(results[0].result.finalDestroyChance).toBeGreaterThan(0.999);
    // Ranged is never even mentioned in Cyrenia's own strategy (it's out of range there) - Melee1/
    // Melee2 (both in range of both targets) are the only weapons that can legitimately show up.
    const cyreniaEntry = results[1].result.focusStrategy[0];
    const cyreniaWeapons = new Set((cyreniaEntry.healthy ?? []).concat(cyreniaEntry.debuffed ?? []).map((t) => t.weaponLabel));
    expect(cyreniaWeapons.has('Ranged')).toBe(false);
    expect(cyreniaWeapons.size).toBeGreaterThan(0);
    for (const label of cyreniaWeapons) expect(['Melee1', 'Melee2']).toContain(label);
  }, 20000);

  it('still mentions boosting a bought attack\'s damage roll even when buying dominates its own phase (bug fix: buyMass used to share one "strongest" comparison with the boost masses, so a real but smaller boost-bought mass got dropped purely because buying itself was structurally larger)', () => {
    // A user-reported real scenario (DEF 13/ARM 15/15 boxes, MAT 6, 3 Focus, one POW 12 melee
    // weapon): buyMass ends up several times larger than boostDamageMassBought simply because
    // buying accumulates across multiple bought attacks while a single roll's own boost mass is
    // capped at 1 - comparing them head-to-head as "which is the phase's strongest action"
    // silently dropped a real, substantial ~38%-of-the-phase boost-damage recommendation.
    const result = computeSequenceOdds([attack({ stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3 })], { def: 13, arm: 15, boxes: 15 });
    const entry = result.focusStrategy[0];
    const text = flatten(summarizeFocusStrategy(entry));
    expect(text).toContain('Buy attacks with');
    expect(text).toMatch(/buy attacks with.*and boost.*damage rolls/i);
  });
});

describe('sequence engine - Shield Guards and Scapegoats', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is a no-op when both counters are 0/absent, even with Focus/Fury/a statEffect active (regression safety)', () => {
    const attacks = [
      attack({ id: '1', pow: 14 }),
      attack({ id: '2', type: 'ranged', pow: 10, statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
    ];
    const target = { def: 13, arm: 14, boxes: 10, focusPoints: 1, furyPoints: 1 };
    const withZero = computeSequenceOdds(attacks, { ...target, shieldGuards: 0, scapegoats: 0 });
    const withAbsent = computeSequenceOdds(attacks, target);
    expect(withZero.finalDestroyChance).toBeCloseTo(withAbsent.finalDestroyChance, 9);
  });

  it('a Shield Guard can fully negate an otherwise-guaranteed-lethal RANGED hit', () => {
    const lethalAttack = attack({ type: 'ranged', stat: 6, pow: 1, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 1 };

    const withoutBlock = computeSequenceOdds([lethalAttack], target);
    expect(withoutBlock.finalDestroyChance).toBeCloseTo(1, 9);

    const withBlock = computeSequenceOdds([lethalAttack], { ...target, shieldGuards: 1 });
    expect(withBlock.finalDestroyChance).toBeCloseTo(0, 9);
  });

  it('a Scapegoat can fully negate an otherwise-guaranteed-lethal MELEE hit', () => {
    const lethalAttack = attack({ type: 'melee', stat: 6, pow: 1, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 1 };

    const withoutBlock = computeSequenceOdds([lethalAttack], target);
    expect(withoutBlock.finalDestroyChance).toBeCloseTo(1, 9);

    const withBlock = computeSequenceOdds([lethalAttack], { ...target, scapegoats: 1 });
    expect(withBlock.finalDestroyChance).toBeCloseTo(0, 9);
  });

  it('a Scapegoat does not block a ranged attack, a Shield Guard does not block a melee attack, and neither blocks arcane', () => {
    const lethal = (type: 'melee' | 'ranged' | 'arcane') => attack({ type, stat: 6, pow: 1, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 1 };

    const rangedWithScapegoat = computeSequenceOdds([lethal('ranged')], { ...target, scapegoats: 1 });
    expect(rangedWithScapegoat.finalDestroyChance).toBeCloseTo(1, 9);

    const meleeWithShieldGuard = computeSequenceOdds([lethal('melee')], { ...target, shieldGuards: 1 });
    expect(meleeWithShieldGuard.finalDestroyChance).toBeCloseTo(1, 9);

    const arcaneWithBoth = computeSequenceOdds([lethal('arcane')], { ...target, shieldGuards: 1, scapegoats: 1 });
    expect(arcaneWithBoth.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it('a block reverts BOTH the damage and any statEffect the hit would have inflicted', () => {
    const singleDieMods = { discard: { lowest: 1 } };
    const attack1 = attack({ id: '1', type: 'melee', forceAutoHit: true, pow: 1, statEffects: [{ type: 'knockdown', trigger: 'hit' }] });
    const attack2 = attack({ id: '2', type: 'melee', stat: -50, modifiers: singleDieMods });

    const withoutBlock = computeSequenceOdds([attack1, attack2], { def: 13, arm: 0, boxes: 1000 });
    const withBlock = computeSequenceOdds([attack1, attack2], { def: 13, arm: 0, boxes: 1000, scapegoats: 1 });

    // Damage: attack1 (auto-hit, damage 2d6+1) is fully negated when the block fires.
    expect(withoutBlock.steps[0].expectedBoxesRemaining).toBeLessThan(1000);
    expect(withBlock.steps[0].expectedBoxesRemaining).toBeCloseTo(1000, 9);
    // Effect: without the block, Knockdown from attack1 carries over and auto-hits attack2 (an
    // otherwise near-0-hit-chance single-die roll, same setup as the plain Knockdown test earlier
    // in this file). With the block, the debuff never applied, so attack2's hit chance stays ~0.
    expect(withoutBlock.steps[1].shots[0].hitChance).toBeGreaterThan(0);
    expect(withBlock.steps[1].shots[0].hitChance).toBeCloseTo(0, 6);
  });

  it('a block never triggers Rapid Healing, unlike a Fury-negated hit (contrast with the Fury test above)', () => {
    // Same shape/numbers as the "Rapid Healing still triggers on a Fury-negated hit" test, with
    // Fury swapped for a Shield Guard (ranged, so the block is eligible) - boxes=30 sized so
    // neither heal ever gets near the cap.
    const target = { def: 13, arm: 0, boxes: 30, shieldGuards: 1, rapidHealing: true };
    const attack1 = attack({ id: '1', type: 'ranged', forceAutoHit: true, pow: 10 }); // damage = 2d6+10 (12-22), never lethal (< 30)
    const attack2 = attack({ id: '2', type: 'ranged', forceAutoHit: true, pow: 30 }); // damage = 2d6+30 (32-42), always lethal without the block
    const withHealing = computeSequenceOdds([attack1, attack2], target);
    const withoutHealing = computeSequenceOdds([attack1, attack2], { def: 13, arm: 0, boxes: 30, shieldGuards: 1 });
    // The target is forced to spend its one Shield Guard on attack2 regardless of Rapid Healing
    // (not blocking it means certain destruction) - so both runs make the same block choice.
    // Rapid Healing still fires once, from attack1's own raw damage (always > 0) - E[d3]=2 - but
    // NOT a second time from attack2, since a block is a TRUE miss for Rapid Healing purposes,
    // unlike Fury (which would add another +2 here - see the Fury test above).
    expect(withHealing.steps[1].expectedBoxesRemaining).toBeCloseTo(withoutHealing.steps[1].expectedBoxesRemaining + 2, 9);
  });

  it('spends at most one Shield Guard per attack: a single point cannot save the target twice', () => {
    const makeLethalAttack = (id: string) => attack({ id, type: 'ranged', stat: 6, pow: 1, forceAutoHit: true });
    const target = { def: 13, arm: 0, boxes: 1, shieldGuards: 1 };

    const result = computeSequenceOdds([makeLethalAttack('1'), makeLethalAttack('2')], target);

    expect(result.steps[0].destroyChanceAtThisStep).toBeCloseTo(0, 9); // saved by the block
    expect(result.steps[1].destroyChanceAtThisStep).toBeCloseTo(1, 9); // no block left, guaranteed lethal
    expect(result.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it('Rate of Fire: a Shield Guard blocks exactly one shot, not the whole volley', () => {
    // Every shot alone is lethal (1 box, forceAutoHit). With default attackCount=1 as the
    // guaranteed base, `rof: 'd3'` fires 1 + (1,2,3) = 2, 3, or 4 shots - always at least 2 - so
    // with only 1 Shield Guard blocking the FIRST shot, there's always a later, unblocked shot
    // that's still lethal: finalDestroyChance is 1, not merely "very likely".
    const rofAttack = attack({ id: '1', type: 'ranged', stat: 6, pow: 1, forceAutoHit: true, rof: 'd3' });
    const target = { def: 13, arm: 0, boxes: 1, shieldGuards: 1 };
    const result = computeSequenceOdds([rofAttack], target);
    expect(result.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it('more Shield Guards/Scapegoats never make the target worse off, and compose with Focus', () => {
    const attacks = [
      attack({ id: '1', type: 'ranged', pow: 14 }),
      attack({ id: '2', type: 'melee', pow: 10, statEffects: [{ type: 'knockdown', trigger: 'crit' }] }),
      attack({ id: '3', type: 'ranged', pow: 16 }),
    ];
    const baseTarget = { def: 13, arm: 14, boxes: 10 };

    const noResources = computeSequenceOdds(attacks, baseTarget);
    const withShieldGuards = computeSequenceOdds(attacks, { ...baseTarget, shieldGuards: 2 });
    const withScapegoats = computeSequenceOdds(attacks, { ...baseTarget, scapegoats: 1 });
    const withBoth = computeSequenceOdds(attacks, { ...baseTarget, shieldGuards: 2, scapegoats: 1 });
    const withFocusAndShieldGuards = computeSequenceOdds(attacks, { ...baseTarget, focusPoints: 2, shieldGuards: 2 });

    expect(withShieldGuards.finalDestroyChance).toBeLessThanOrEqual(noResources.finalDestroyChance);
    expect(withScapegoats.finalDestroyChance).toBeLessThanOrEqual(noResources.finalDestroyChance);
    expect(withBoth.finalDestroyChance).toBeLessThanOrEqual(withShieldGuards.finalDestroyChance);
    expect(withBoth.finalDestroyChance).toBeLessThanOrEqual(withScapegoats.finalDestroyChance);
    expect(withFocusAndShieldGuards.finalDestroyChance).toBeLessThanOrEqual(withShieldGuards.finalDestroyChance);
  });

  it('rejects an unrealistically large Shield Guards/Scapegoats pool', () => {
    const target = { def: 13, arm: 14, boxes: 10 };
    expect(() => computeSequenceOdds([attack()], { ...target, shieldGuards: 11 })).toThrow();
    expect(() => computeSequenceOdds([attack()], { ...target, scapegoats: 5 })).toThrow();
  });

  it('Critical Shred does not fire on a blocked crit, but the crit still counts toward Crit%', () => {
    const target = { def: 2, arm: 0, boxes: 1000, shieldGuards: 1 };
    const result = computeSequenceOdds([attack({ type: 'ranged', stat: 20, pow: 0, criticalShred: true })], target);
    // Same hit/crit chance as the sibling Critical Shred baseline test - unaffected by the block.
    expect(result.steps[0].shots[0].hitChance).toBeCloseTo(35 / 36, 9);
    expect(result.steps[0].shots[0].critChance).toBeCloseTo(5 / 36, 9);
    // With boxes=1000 (destruction never a factor), the target always spends its one Shield Guard
    // on the FIRST opportunity (box-preservation tie-break, see the "spends at most one" test
    // above), blocking this roll outright. A block never chains into Critical Shred, so average
    // damage is exactly this single roll's own raw expected damage - matching the sibling
    // "baseline without Critical Shred" test's 245/36 EXACTLY, not the geometric-series 245/31 a
    // non-blocked crit-shredding attack produces (see the Critical Shred describe block above).
    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(245 / 36, 9);
  });
});

describe('sequence engine - onProgress', () => {
  const target = { def: 13, arm: 15, boxes: 5 };

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  it('is called once per attack with monotonically increasing fractions ending at 1', () => {
    const attacks = [attack({ id: '1' }), attack({ id: '2' }), attack({ id: '3' })];
    const seen: number[] = [];
    computeSequenceOdds(attacks, target, (f) => seen.push(f));
    expect(seen).toHaveLength(3);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
    expect(seen.at(-1)).toBe(1);
  });

  it('is never called when omitted (regression safety)', () => {
    expect(() => computeSequenceOdds([attack()], target)).not.toThrow();
  });
});

describe('sequence engine - multiple targets', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  function survivalMass(result: { survivalDistribution: { probability: number }[] }): number {
    return result.survivalDistribution.reduce((sum, p) => sum + p.probability, 0);
  }

  it("redirects a weapon's remaining shots mid-volley once the current target dies", () => {
    // forceAutoHit + pow 20 vs arm 0: damage is always 2d6+20 (min 22), always lethal against a
    // 1-box target - shot 1 of this 3-shot volley deterministically destroys target 1, leaving
    // shots 2-3 to redirect to target 2 (also 1 box, also always destroyed by whichever shot it
    // first receives).
    const weapon = attack({ forceAutoHit: true, pow: 20, attackCount: 3 });
    const target1: SequenceTarget = { def: 13, arm: 0, boxes: 1 };
    const target2: SequenceTarget = { def: 13, arm: 0, boxes: 1 };

    const [t1, t2] = computeMultiTargetSequenceOdds([weapon], [target1, target2]);

    expect(t1.engagementChance).toBeCloseTo(1, 9);
    expect(t1.result.finalDestroyChance).toBeCloseTo(1, 9);
    // Target 1 dies deterministically on shot 1, leaving exactly 2 shots (of 3 max) owed.
    expect(t1.result.steps[0].destroyChanceByShotsRemaining[0]).toBeCloseTo(0, 9);
    expect(t1.result.steps[0].destroyChanceByShotsRemaining[1]).toBeCloseTo(0, 9);
    expect(t1.result.steps[0].destroyChanceByShotsRemaining[2]).toBeCloseTo(1, 9);

    expect(t2.engagementChance).toBeCloseTo(1, 9);
    expect(t2.result.finalDestroyChance).toBeCloseTo(1, 9);
    // Target 2 never sees absolute shot 1 (that mass was already spent destroying target 1) - it
    // enters fresh at absolute shot 2 with the full mass, and dies right there.
    expect(t2.result.steps[0].shots[0].occursChance).toBeCloseTo(0, 9);
    expect(t2.result.steps[0].shots[1].occursChance).toBeCloseTo(1, 9);
    expect(t2.result.steps[0].shots[1].hitChance).toBeCloseTo(1, 9);
    expect(t2.result.steps[0].destroyChanceAtThisStep).toBeCloseTo(1, 9);
  });

  it('a weapon scoped to only the first target never reaches a second target when there is no other weapon', () => {
    const scoped = attack({ id: 'scoped', forceAutoHit: true, pow: 20, attackCount: 3, eligibleTargetIndices: [0] });
    const target1: SequenceTarget = { def: 13, arm: 0, boxes: 1 };
    const target2: SequenceTarget = { def: 13, arm: 0, boxes: 1 };

    const [t1, t2] = computeMultiTargetSequenceOdds([scoped], [target1, target2]);

    expect(t1.result.finalDestroyChance).toBeCloseTo(1, 9);
    // Target 2 has zero eligible rows anywhere in this (single-row) sequence, so it's never even a
    // candidate for anything - unlike the mid-sequence case (see the "cascades past" test below),
    // there's no LATER row here for its leftover shots to reach, so engagementChance is genuinely 0,
    // not "reached but out of range".
    expect(t2.engagementChance).toBeCloseTo(0, 9);
    expect(t2.result.steps[0].shots).toEqual([]);
    expect(t2.result.finalDestroyChance).toBeCloseTo(0, 9);
  });

  it("two targets each guarded by their own dedicated weapon produce identical results (symmetry - regression for the 'weapon waits behind an unrelated target' bug)", () => {
    const attackA = attack({ id: 'a', forceAutoHit: true, stat: 7, pow: 12, eligibleTargetIndices: [0] });
    const attackB = attack({ id: 'b', forceAutoHit: true, stat: 7, pow: 12, eligibleTargetIndices: [1] });
    const target1: SequenceTarget = { def: 13, arm: 10, boxes: 8 };
    const target2: SequenceTarget = { def: 13, arm: 10, boxes: 8 };

    const [t1, t2] = computeMultiTargetSequenceOdds([attackA, attackB], [target1, target2]);

    // Neither weapon can touch the other's target, so each target's own fate must be completely
    // unaffected by the other - both should come out IDENTICAL, not just "both nonzero".
    expect(t2.result.finalDestroyChance).toBeCloseTo(t1.result.finalDestroyChance, 9);
    expect(t2.result.steps.at(-1)!.expectedBoxesRemaining).toBeCloseTo(t1.result.steps.at(-1)!.expectedBoxesRemaining, 9);
    expect(t2.engagementChance).toBeCloseTo(1, 9);
    // And each is fully engaged/resolved by its OWN dedicated weapon alone, unconditional on the
    // other target's fate (not merely "close to 1" because the other one usually dies too).
    expect(t1.engagementChance).toBeCloseTo(1, 9);
  });

  it("a weapon's leftover shots cascade past a target it can't reach to one further down the list", () => {
    // row0: eligible for target1 only. row1: eligible for target1 AND target2. row2: eligible for
    // target2 only. Every attack is a guaranteed, single, lethal shot (forceAutoHit, huge pow,
    // 1 box) so the whole thing is deterministic and hand-checkable.
    const rowA = attack({ id: 'a', forceAutoHit: true, pow: 20, eligibleTargetIndices: [0] });
    const rowShared = attack({ id: 'shared', forceAutoHit: true, pow: 20 }); // eligible for both (unset)
    const rowB = attack({ id: 'b', forceAutoHit: true, pow: 20, eligibleTargetIndices: [1] });
    const target1: SequenceTarget = { def: 13, arm: 0, boxes: 1 };
    const target2: SequenceTarget = { def: 13, arm: 0, boxes: 1 };

    const [t1, t2] = computeMultiTargetSequenceOdds([rowA, rowShared, rowB], [target1, target2]);

    // Target 1 is destroyed deterministically by row0 (its own dedicated weapon).
    expect(t1.result.finalDestroyChance).toBeCloseTo(1, 9);
    // Target 2 is engaged with certainty: row0 doesn't touch it, so it's never gated behind row0 at
    // all - rowShared (row1) is the first row target2 is even a candidate for, and since target1 is
    // ALWAYS already dead by then (guaranteed at row0), rowShared always resolves against target2,
    // which it also destroys deterministically. row2's own dedicated shot never even matters here
    // (target2 is already dead by the time it's reached).
    expect(t2.engagementChance).toBeCloseTo(1, 9);
    expect(t2.result.finalDestroyChance).toBeCloseTo(1, 9);
  });

  it("a debuff inflicted on the first target never carries over to the second target's DEF/ARM", () => {
    const knockdownAttack = attack({ id: 'kd', forceAutoHit: true, pow: -9999, statEffects: [{ type: 'knockdown', trigger: 'hit' }] });
    const lethalAttack = attack({ id: 'lethal', forceAutoHit: true, pow: 20 });
    const probeAttack = attack({ id: 'probe', stat: -3, pow: 12 });
    const target1: SequenceTarget = { def: 5, arm: 0, boxes: 1 };
    const target2: SequenceTarget = { def: 13, arm: 0, boxes: 1000 };

    const [, t2] = computeMultiTargetSequenceOdds([knockdownAttack, lethalAttack, probeAttack], [target1, target2]);
    const reference = computeSequenceOdds([probeAttack], target2);

    // Melee auto-hits a Knocked Down target - if target 1's Knockdown had leaked into target 2's
    // own state, probeAttack's hit chance here would jump to 1 instead of matching a plain
    // single-target computation of the exact same attack against a never-knocked-down target 2.
    expect(t2.result.steps[2].shots[0].hitChance).toBeCloseTo(reference.steps[0].shots[0].hitChance, 9);
    expect(t2.result.steps[2].shots[0].hitChance).toBeLessThan(1);
  });

  it('every target is destroyed with certainty when the volley always has enough shots for all of them', () => {
    const weapon = attack({ type: 'ranged', forceAutoHit: true, pow: 20, attackCount: 2, rof: 'd3' });
    const targets: SequenceTarget[] = [
      { def: 13, arm: 0, boxes: 1 },
      { def: 13, arm: 0, boxes: 1 },
      { def: 13, arm: 0, boxes: 1 },
    ];
    // Base 2 + at least 1 from 'd3' = at least 3 shots on every branch - always enough to fell
    // all 3 (guaranteed-lethal-on-any-hit) targets in the chain.
    const results = computeMultiTargetSequenceOdds([weapon], targets);
    for (const t of results) {
      expect(t.result.finalDestroyChance).toBeCloseTo(1, 9);
    }
  });

  it('never fabricates or double-counts probability mass across the chain', () => {
    const weapon1 = attack({ id: '1', type: 'ranged', stat: 8, pow: 14, attackCount: 3 });
    const weapon2 = attack({ id: '2', type: 'ranged', stat: 8, pow: 14, attackCount: 3 });
    const target1: SequenceTarget = { def: 13, arm: 10, boxes: 3 };
    const target2: SequenceTarget = { def: 13, arm: 10, boxes: 3 };

    const [t1, t2] = computeMultiTargetSequenceOdds([weapon1, weapon2], [target1, target2]);

    expect(t1.result.finalDestroyChance + survivalMass(t1.result)).toBeCloseTo(1, 9);
    // Target 2's own total accounted-for probability (destroyed + survived) can never exceed how
    // much mass target 1's own destruction handed it - it can fall only SLIGHTLY short of exact
    // equality, and only because dying on the very last shot of the very last row of the whole
    // sequence leaves nothing left to hand off (there's no "row after the last row"). A bug that
    // fabricates or double-counts mass (like the one this test caught during development) would
    // push the total well ABOVE target 1's own destroy chance, not just slightly below it.
    const target2Total = t2.result.finalDestroyChance + survivalMass(t2.result);
    expect(target2Total).toBeLessThanOrEqual(t1.result.finalDestroyChance + 1e-9);
    expect(target2Total).toBeGreaterThan(0);
  });

  it('with exactly one target, reproduces computeSequenceOdds exactly (regression safety)', () => {
    const attacks = [attack({ id: '1' }), attack({ id: '2', pow: 10, attackCount: 2 })];
    const target: SequenceTarget = { def: 13, arm: 10, boxes: 10, focusPoints: 2 };

    const direct = computeSequenceOdds(attacks, target);
    const [viaOrchestrator] = computeMultiTargetSequenceOdds(attacks, [target]);

    expect(viaOrchestrator.engagementChance).toBe(1);
    expect(viaOrchestrator.result.finalDestroyChance).toBeCloseTo(direct.finalDestroyChance, 9);
    expect(viaOrchestrator.result.steps[0].shots[0].hitChance).toBeCloseTo(direct.steps[0].shots[0].hitChance, 9);
    expect(viaOrchestrator.result.steps[1].shots[0].averageDamage).toBeCloseTo(direct.steps[1].shots[0].averageDamage, 9);
  });

  it("a redirected shot's own Chance reflects how rare the redirect actually is, not '100%, given we got this far' (regression: a later target's occursChance was shown inflated, ignoring how unlikely it was to ever be reached)", () => {
    const weapon = attack({ stat: 6, pow: 12, attackCount: 3 });
    const target1: SequenceTarget = { def: 15, arm: 15, boxes: 15 };
    const target2: SequenceTarget = { def: 15, arm: 15, boxes: 15 };

    const [t1, t2] = computeMultiTargetSequenceOdds([weapon], [target1, target2]);

    // Target 2 only ever comes under fire via a mid-volley redirect (target 1 dying before its own
    // 3-shot volley is spent) - genuinely rare here, not "guaranteed once we got this far".
    expect(t2.engagementChance).toBeGreaterThan(0);
    expect(t2.engagementChance).toBeLessThan(1);

    // Shot 1 can never redirect (target 1 always gets first crack at it).
    expect(t2.result.steps[0].shots[0].occursChance).toBeCloseTo(0, 9);

    // Shot 3 only ever reaches target 2 in the branch where target 1 died leaving EXACTLY 1 shot
    // owed - its Chance must equal that exact handoff probability (small), not 100%.
    const diedWithOneShotLeft = t1.result.steps[0].destroyChanceByShotsRemaining[1];
    expect(diedWithOneShotLeft).toBeGreaterThan(0);
    expect(t2.result.steps[0].shots[2].occursChance).toBeCloseTo(diedWithOneShotLeft, 9);

    // No shot can look MORE certain than target 2's own overall engagement chance.
    for (const shot of t2.result.steps[0].shots) {
      expect(shot.occursChance).toBeLessThanOrEqual(t2.engagementChance + 1e-9);
    }
  });

  describe('chanceToDestroyAllTargets', () => {
    it('is exactly the last target\'s own finalDestroyChance when every weapon is fully shared (one connected component, a clean chain)', () => {
      // Genuinely probabilistic (not forceAutoHit/guaranteed) and lethal enough that both targets'
      // own destroy chances are substantial, not vanishingly small - so target1/target2 dying being
      // NOT independent (target2 can only ever be reached at all once target1 has died) actually
      // shows up numerically, not just in principle.
      const weapon = attack({ stat: 6, pow: 14, attackCount: 3 });
      const target1: SequenceTarget = { def: 13, arm: 10, boxes: 8 };
      const target2: SequenceTarget = { def: 13, arm: 10, boxes: 8 };

      const [t1, t2] = computeMultiTargetSequenceOdds([weapon], [target1, target2]);
      const chanceAll = chanceToDestroyAllTargets([weapon], [t1, t2]);

      expect(t1.result.finalDestroyChance).toBeGreaterThan(0.05);
      expect(t2.result.finalDestroyChance).toBeGreaterThan(0.01);
      expect(chanceAll).toBeCloseTo(t2.result.finalDestroyChance, 9);
      // Confirms this genuinely differs from the naive independence-assuming product - the whole
      // point of this function existing instead of just multiplying marginals. Here the naive
      // product is actually an UNDERestimate: t2's own reported finalDestroyChance already IS the
      // joint "both destroyed" probability (target2 can only ever be reached once target1 died), so
      // multiplying it by t1 again double-counts that same requirement a second time.
      expect(chanceAll).toBeGreaterThan(t1.result.finalDestroyChance * t2.result.finalDestroyChance);
    });

    it('is the product of each target\'s own finalDestroyChance when no two targets share any weapon (provably independent)', () => {
      const attackA = attack({ id: 'a', stat: 6, pow: 12, eligibleTargetIndices: [0] });
      const attackB = attack({ id: 'b', stat: 6, pow: 12, eligibleTargetIndices: [1] });
      const target1: SequenceTarget = { def: 13, arm: 10, boxes: 8 };
      const target2: SequenceTarget = { def: 13, arm: 10, boxes: 8 };

      const [t1, t2] = computeMultiTargetSequenceOdds([attackA, attackB], [target1, target2]);
      const chanceAll = chanceToDestroyAllTargets([attackA, attackB], [t1, t2]);

      expect(t1.result.finalDestroyChance).toBeGreaterThan(0);
      expect(t1.result.finalDestroyChance).toBeLessThan(1);
      expect(chanceAll).toBeCloseTo(t1.result.finalDestroyChance * t2.result.finalDestroyChance, 9);
    });

    it('multiplies across more than two independent components (mixed: two solo targets plus one shared pair)', () => {
      const attackA = attack({ id: 'a', forceAutoHit: true, pow: 20, eligibleTargetIndices: [0] });
      const sharedBC = attack({ id: 'bc', stat: 6, pow: 12, attackCount: 3, eligibleTargetIndices: [1, 2] });
      const target1: SequenceTarget = { def: 13, arm: 0, boxes: 1 }; // always dies (forceAutoHit, huge pow)
      const target2: SequenceTarget = { def: 13, arm: 10, boxes: 8 };
      const target3: SequenceTarget = { def: 13, arm: 10, boxes: 8 };

      const [t1, t2, t3] = computeMultiTargetSequenceOdds([attackA, sharedBC], [target1, target2, target3]);
      const chanceAll = chanceToDestroyAllTargets([attackA, sharedBC], [t1, t2, t3]);

      // Component {0}: t1 alone, always destroyed. Component {1,2}: t3 (last-ranked) already
      // carries the joint "both 1 and 2 destroyed" probability - see the dedicated chain test above.
      expect(t1.result.finalDestroyChance).toBeCloseTo(1, 9);
      expect(chanceAll).toBeCloseTo(t3.result.finalDestroyChance, 9);
    });

    it('is exactly finalDestroyChance with a single target (regression safety)', () => {
      const weapon = attack({ stat: 6, pow: 12, attackCount: 2 });
      const target: SequenceTarget = { def: 13, arm: 10, boxes: 8 };

      const [t] = computeMultiTargetSequenceOdds([weapon], [target]);
      expect(chanceToDestroyAllTargets([weapon], [t])).toBeCloseTo(t.result.finalDestroyChance, 9);
    });
  });
});

describe('sequence engine - multiple targets - Attacker Focus persistence', () => {
  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return {
      id: overrides.id ?? 'a',
      attackerName: 'Attacker',
      label: 'Attack',
      type: 'melee',
      stat: 7,
      pow: 14,
      ...overrides,
    };
  }

  function survivalMass(result: { survivalDistribution: { probability: number }[] }): number {
    return result.survivalDistribution.reduce((sum, p) => sum + p.probability, 0);
  }

  it('is one shared pool for the whole sequence: spending it against target 1 leaves less for target 2', () => {
    const weapon1 = attack({ id: 'w1', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1, eligibleTargetIndices: [0] });
    const weapon2 = attack({ id: 'w2', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1, eligibleTargetIndices: [1] });
    const hardTarget: SequenceTarget = { def: 13, arm: 15, boxes: 5 };
    const easyTarget: SequenceTarget = { def: 5, arm: 0, boxes: 1 };

    // Target 2's own configuration (hardTarget) never changes - only target 1's does. If Focus
    // reset per target, target 2's own result would be identical either way; since it's one shared
    // pool, target 1 competing for the same point (hardTarget) leaves less available by the time
    // target 2 is reached than target 1 not needing it at all (easyTarget).
    const [, hardAfterHard] = computeMultiTargetSequenceOdds([weapon1, weapon2], [hardTarget, hardTarget]);
    const [, hardAfterEasy] = computeMultiTargetSequenceOdds([weapon1, weapon2], [easyTarget, hardTarget]);

    expect(hardAfterEasy.result.finalDestroyChance).toBeGreaterThan(hardAfterHard.result.finalDestroyChance);
  });

  it('probability mass is conserved per target, and chanceToDestroyAllTargets stays a valid probability, with Focus active', () => {
    const weapon1 = attack({ id: 'w1', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3, eligibleTargetIndices: [0] });
    const weapon2 = attack({ id: 'w2', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 3, eligibleTargetIndices: [1] });
    const target1: SequenceTarget = { def: 13, arm: 15, boxes: 5 };
    const target2: SequenceTarget = { def: 13, arm: 15, boxes: 5 };

    const results = computeMultiTargetSequenceOdds([weapon1, weapon2], [target1, target2]);
    for (const t of results) {
      expect(t.result.finalDestroyChance + survivalMass(t.result)).toBeCloseTo(1, 9);
    }
    const chanceAll = chanceToDestroyAllTargets([weapon1, weapon2], results);
    expect(chanceAll).toBeGreaterThanOrEqual(0);
    expect(chanceAll).toBeLessThanOrEqual(1);
  });

  it('is a no-op for a 0-Focus attacker across multiple targets (regression safety)', () => {
    const weapon1 = attack({ id: 'w1', stat: 6, pow: 12, eligibleTargetIndices: [0] });
    const weapon2 = attack({ id: 'w2', stat: 6, pow: 12, eligibleTargetIndices: [1] });
    const weapon1Explicit = { ...weapon1, attackerIndex: 0, attackerFocus: 0 };
    const weapon2Explicit = { ...weapon2, attackerIndex: 0, attackerFocus: 0 };
    const target1: SequenceTarget = { def: 13, arm: 15, boxes: 5 };
    const target2: SequenceTarget = { def: 13, arm: 15, boxes: 5 };

    const withoutFields = computeMultiTargetSequenceOdds([weapon1, weapon2], [target1, target2]);
    const withZeroFocus = computeMultiTargetSequenceOdds([weapon1Explicit, weapon2Explicit], [target1, target2]);

    withoutFields.forEach((t, i) => {
      expect(withZeroFocus[i].result.finalDestroyChance).toBeCloseTo(t.result.finalDestroyChance, 9);
    });
  });
});

describe('sequence engine - Attacker Focus is cross-target value-aware, not just locally optimal', () => {
  // User-reported bug: 2 KD targets, ARM 14, 1 box each, 1 attacker with 1 Focus and a single POW
  // 12 melee weapon in range of both. The engine used to spend the 1 Focus point boosting the
  // damage roll against target 1 (a marginal local improvement), leaving target 2 with nothing to
  // fire at it at all once target 1's single configured attack was spent - "Chance to destroy all
  // targets: 0%". Manually forcing "0 focus, 2 attacks with this weapon" (i.e. buying instead of
  // boosting) gives ~94.5%. The fix gives each target's own Attacker-Focus decision a downstream
  // value function so it can see that preserving the point to buy an attack against target 2 is
  // worth far more than the marginal boost against target 1.
  it('prefers buying an extra attack against a later target over a marginal boost against this one', () => {
    const weapon: SequencedAttack = {
      id: 'w', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1,
    };
    const target: SequenceTarget = { def: 'KD', arm: 14, boxes: 1 };

    const results = computeMultiTargetSequenceOdds([weapon], [target, target]);
    const chanceAll = chanceToDestroyAllTargets([weapon], results);

    expect(chanceAll).toBeGreaterThan(0.9);

    // Target 2 only ever gets a shot at all via a bought attack (its own configured row was
    // already spent against target 1) - so any mass reaching it at all confirms the point was
    // preserved rather than spent boosting target 1.
    const target2Tally = results[1].result.focusStrategy[0];
    const buyMass = (target2Tally.healthy ?? []).reduce((sum, t) => sum + t.buyMass, 0) + (target2Tally.debuffed ?? []).reduce((sum, t) => sum + t.buyMass, 0);
    expect(buyMass).toBeGreaterThan(0.9);
  });

  it('is a no-op for a single target (the last target in any sequence never gets a downstream value function)', () => {
    const weapon: SequencedAttack = {
      id: 'w', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 6, pow: 12, attackerIndex: 0, attackerFocus: 1,
    };
    const target: SequenceTarget = { def: 'KD', arm: 14, boxes: 1 };

    const direct = computeSequenceOdds([weapon], target);
    const [viaMultiTarget] = computeMultiTargetSequenceOdds([weapon], [target]);

    expect(viaMultiTarget.result.finalDestroyChance).toBeCloseTo(direct.finalDestroyChance, 9);
  });

  // User-reported follow-up bug: 4 KD/ARM14/1-box targets, 1 attacker with 1 Focus, MAT6/RAT6, a
  // ranged weapon (POW12, 2 configured attacks) and a melee weapon (POW12, 1 configured attack) -
  // only 3 total configured shots for 4 targets, so target 4 can ONLY ever be reached via a bought
  // attack. The engine used to compute 0% chance to destroy all targets (it kept boosting the
  // melee weapon's own damage roll against target 3 - a small local improvement - instead of
  // buying, so target 4 never got touched at all). Root cause: the reverse-pass "downstream value"
  // probe used to always hypothesize each later target entering completely FRESH at row 0 (i.e.
  // with EVERY weapon still unconsumed), which is only ever true for target 0 - for target 3+ it
  // wildly overestimated how much of this attacker's own arsenal would really still be available,
  // understating the true value of preserving Focus. The fix makes that probe `(row,
  // shotsRemaining)`-aware, matching exactly the row position a real cross-target handoff would
  // use (see `computeMultiTargetSequenceOdds`'s own reverse pass). Manually forcing "0 focus, an
  // extra melee attack instead" gives ~84.4%.
  it('stays value-aware across more than two targets and more than one weapon', () => {
    const target: SequenceTarget = { def: 'KD', arm: 14, boxes: 1 };
    const ranged: SequencedAttack = {
      id: 'r', attackerName: 'A', label: 'Weapon 1', type: 'ranged', stat: 6, pow: 12,
      attackCount: 2, attackerIndex: 0, attackerFocus: 1,
    };
    const melee: SequencedAttack = {
      id: 'm', attackerName: 'A', label: 'Weapon 2', type: 'melee', stat: 6, pow: 12,
      attackCount: 1, attackerIndex: 0, attackerFocus: 1,
    };

    const results = computeMultiTargetSequenceOdds([ranged, melee], [target, target, target, target]);
    const chanceAll = chanceToDestroyAllTargets([ranged, melee], results);

    expect(chanceAll).toBeGreaterThan(0.8);

    // Target 4 only ever gets a shot at all via a bought attack - any mass reaching it at all
    // confirms the point was preserved rather than spent boosting an earlier target.
    const target4Tally = results[3].result.focusStrategy[0];
    const buyMass = (target4Tally.healthy ?? []).reduce((sum, t) => sum + t.buyMass, 0) + (target4Tally.debuffed ?? []).reduce((sum, t) => sum + t.buyMass, 0);
    expect(buyMass).toBeGreaterThan(0.8);
  });
});

describe('sequence engine - Attacker Focus vs a fixed manual translation', () => {
  // Regression for a user-reported "why is the number different" question, not a bug: manually
  // translating "boost this roll" into +1 die and "buy N attacks" into N extra configured attacks
  // is NOT equivalent to the real Focus mechanic, because that translation is a single FIXED
  // allocation chosen in advance, while the true-optimal policy decides adaptively, per branch, how
  // to split each remaining point between boosting the attack roll, boosting the damage roll, and
  // buying - and can do so differently depending on what actually happened on earlier rolls. Since
  // the fixed allocation is just one candidate the optimizer could have picked (and isn't always the
  // best one), the real mechanic's own chance-to-destroy must always be >= the manual translation's.
  it('the real mechanic never scores worse than a fixed "always boost, buy N" manual translation of the same total Focus', () => {
    const target1 = { def: 10, arm: 12, boxes: 1 };
    const target2 = { def: 13, arm: 16, boxes: 18 };

    const withFocus: SequencedAttack[] = [
      { id: 'ranged', attackerName: 'A', label: 'Ranged', type: 'ranged', stat: 7, pow: 13, attackerIndex: 0, attackerFocus: 4, eligibleTargetIndices: [0] },
      { id: 'melee1', attackerName: 'A', label: 'Melee1', type: 'melee', stat: 7, pow: 13, damageModifiers: { boostDice: 1 }, attackerIndex: 0, attackerFocus: 4 },
      { id: 'melee2', attackerName: 'A', label: 'Melee2', type: 'melee', stat: 7, pow: 10, damageModifiers: { boostDice: 1 }, attackerIndex: 0, attackerFocus: 4 },
    ];
    const focusResults = computeMultiTargetSequenceOdds(withFocus, [target1, target2]);
    const focusChance = chanceToDestroyAllTargets(withFocus, focusResults);

    // Manual translation of the SAME 4 points: 1 always boosts the ranged attack roll (+1 die), the
    // other 3 always buy an extra melee attack (each with its own damage roll pre-boosted, +1 die) -
    // exactly the fixed policy a player might reach for by hand instead of trusting the optimizer.
    const manual: SequencedAttack[] = [
      { id: 'ranged', attackerName: 'A', label: 'Ranged', type: 'ranged', stat: 7, pow: 13, modifiers: { boostDice: 1 }, eligibleTargetIndices: [0] },
      { id: 'melee1', attackerName: 'A', label: 'Melee1', type: 'melee', stat: 7, pow: 13, damageModifiers: { boostDice: 1 } },
      { id: 'melee2', attackerName: 'A', label: 'Melee2', type: 'melee', stat: 7, pow: 10, damageModifiers: { boostDice: 1 } },
      { id: 'bought1', attackerName: 'A', label: 'Bought1', type: 'melee', stat: 7, pow: 13, damageModifiers: { boostDice: 1 } },
      { id: 'bought2', attackerName: 'A', label: 'Bought2', type: 'melee', stat: 7, pow: 13, damageModifiers: { boostDice: 1 } },
      { id: 'bought3', attackerName: 'A', label: 'Bought3', type: 'melee', stat: 7, pow: 13, damageModifiers: { boostDice: 1 } },
    ];
    const manualResults = computeMultiTargetSequenceOdds(manual, [target1, target2]);
    const manualChance = chanceToDestroyAllTargets(manual, manualResults);

    expect(focusChance).toBeGreaterThan(manualChance);
  }, 20000);
});

describe('sequence engine - Attacker Charge (first-shot-only boost)', () => {
  // Unconditional destroy/survival total, weighted average damage across the whole sequence - used
  // below where the fixture spans more than one row (`steps[0].shots[]` alone only covers the FIRST
  // row's own shots), unlike `totalAverageDamage` at the top of this file (one row's own total).
  function avgDamage(result: ReturnType<typeof computeSequenceOdds>, boxesInitial: number): number {
    const survivalMass = result.survivalDistribution.reduce(
      (sum, p) => sum + (boxesInitial - p.boxes) * p.probability,
      0
    );
    return survivalMass + result.finalDestroyChance * boxesInitial;
  }

  it("boosts only the row's own first shot, not later shots from attackCount > 1 (regression for the reported bug)", () => {
    // forceAutoHit removes attack-roll/crit randomness entirely (an auto-hit attack can never crit -
    // see attack-model.ts), isolating the damage-roll boost's own effect on each shot.
    const chargedRow: SequencedAttack = {
      id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 10, pow: 10,
      forceAutoHit: true, attackCount: 2, chargeDamageBoost: true,
    };
    const plainRow: SequencedAttack = { ...chargedRow, chargeDamageBoost: undefined };
    const target = { def: 7, arm: 5, boxes: 100 };

    const charged = computeSequenceOdds([chargedRow], target);
    const plain = computeSequenceOdds([plainRow], target);

    expect(charged.steps[0].shots[0].averageDamage).toBeGreaterThan(plain.steps[0].shots[0].averageDamage);
    expect(charged.steps[0].shots[1].averageDamage).toBeCloseTo(plain.steps[0].shots[1].averageDamage, 9);
  });

  it('a Focus-bought extra attack with the charge-boosted weapon does not inherit the free boost (regression)', () => {
    // 24 boxes is chosen so buying is deterministically the true-optimal choice across essentially
    // the WHOLE reachable state space (verified: buyMass ~= 1.0 here) - too few boxes and the first
    // (already charge-boosted) hit alone destroys the target often enough that the second point goes
    // unspent in some branches; too many and destroying it is so unlikely either way that spending
    // the point stops mattering to the optimizer at all. Either makes the two totals below diverge
    // for reasons that have nothing to do with the bug this test guards against.
    const target = { def: 7, arm: 5, boxes: 24 };
    // 1 Focus, forceAutoHit (no attack-roll boost possible), and the first shot already free-boosted
    // by charge (so Focus's own damage-boost choice is a no-op there too) - the true-optimal policy
    // has nothing left to do with that point but buy one extra (unboosted) attack with this weapon.
    const withFocus: SequencedAttack = {
      id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 10, pow: 10,
      forceAutoHit: true, attackerIndex: 0, attackerFocus: 1, chargeDamageBoost: true,
    };
    // The same thing spelled out by hand: one boosted configured attack, one plain unboosted one.
    const manualTranslation: SequencedAttack[] = [
      { id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 10, pow: 10, forceAutoHit: true, damageModifiers: { boostDice: 1 } },
      { id: 'bought', attackerName: 'A', label: 'Bought', type: 'melee', stat: 10, pow: 10, forceAutoHit: true },
    ];

    const focusResult = computeSequenceOdds([withFocus], target);
    const manualResult = computeSequenceOdds(manualTranslation, target);

    expect(avgDamage(focusResult, target.boxes)).toBeCloseTo(avgDamage(manualResult, target.boxes), 6);
  });

  it('does not stack with an already-Boosted weapon - still +1 die on the first shot, not +2 (regression)', () => {
    const target = { def: 7, arm: 5, boxes: 100 };
    const toggledAndCharged: SequencedAttack = {
      id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 10, pow: 10,
      forceAutoHit: true, boostedDamage: true, damageModifiers: { boostDice: 1 }, chargeDamageBoost: true,
    };
    const toggledOnly: SequencedAttack = { ...toggledAndCharged, chargeDamageBoost: undefined };

    const result = computeSequenceOdds([toggledAndCharged], target);
    const control = computeSequenceOdds([toggledOnly], target);

    expect(result.steps[0].shots[0].averageDamage).toBeCloseTo(control.steps[0].shots[0].averageDamage, 9);
  });

  it('a Critical Shred bonus attack chained off the charge-boosted first shot does not itself inherit the boost (regression)', () => {
    // Not auto-hit here (unlike the other tests in this block) - an auto-hit attack can never crit
    // (see attack-model.ts), so Critical Shred could never trigger at all without a real attack
    // roll. MAT 8 vs DEF 7 still hits almost every time, but the crit (doubles) chance stays real.
    const target = { def: 7, arm: 5, boxes: 500 };

    function avgDamage(r: ReturnType<typeof computeSequenceOdds>): number {
      const survivalMass = r.survivalDistribution.reduce((sum, p) => sum + (target.boxes - p.boxes) * p.probability, 0);
      return survivalMass + r.finalDestroyChance * target.boxes;
    }

    const chargedShredRow: SequencedAttack = {
      id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 8, pow: 10,
      criticalShred: true, chargeDamageBoost: true,
    };
    // The bug this guards against: an earlier version baked the charge boost into the row's own
    // `damageModifiers`/`boostedDamage`, applying it uniformly to EVERY instance of the weapon,
    // shred-chained ones included - reproduced here directly (not via `chargeDamageBoost`) as the
    // "what the old bug would have produced" upper bound.
    const bugEquivalentRow: SequencedAttack = {
      id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 8, pow: 10,
      criticalShred: true, boostedDamage: true, damageModifiers: { boostDice: 1 },
    };
    // Never boosted at all - the lower bound (shot 1 itself should still be ABOVE this).
    const neverBoostedRow: SequencedAttack = {
      id: 'a', attackerName: 'A', label: 'Weapon', type: 'melee', stat: 8, pow: 10,
      criticalShred: true,
    };

    const charged = computeSequenceOdds([chargedShredRow], target);
    const bugEquivalent = computeSequenceOdds([bugEquivalentRow], target);
    const neverBoosted = computeSequenceOdds([neverBoostedRow], target);

    // `shots[0].averageDamage` already folds in every Shred-chained continuation's own damage too
    // (a Shred chain is "additional depth within resolving this ONE shot", never a separate shot -
    // see `SequenceShotResult`'s own doc comment), so it's NOT expected to match between these two -
    // it should sit strictly between "nothing ever boosted" and "everything boosted, including every
    // shred-chained bonus attack" (the bug this guards against), confirming shot 1 itself is boosted
    // but the shred continuations riding on it are not.
    expect(avgDamage(charged)).toBeLessThan(avgDamage(bugEquivalent));
    expect(avgDamage(charged)).toBeGreaterThan(avgDamage(neverBoosted));
  });
});

describe('sequence engine - interactive Focus decision tree (queryFocusTreeNode / queryFocusTree)', () => {
  const initialDebuffs = {
    knockedDown: false, stationary: false, iceCageStacks: 0, shadowbind: false, blind: false,
    paralyzed: false, flare: false, weaken: false, armPenalty: 0, dispelled: false, grievouslyWounded: false,
  };

  function rootState(overrides: Partial<RowQueryState> = {}): RowQueryState {
    return {
      row: 0, shotsRemainingThisRow: 0, isFirstShot: true, debuffState: initialDebuffs, boxes: 15,
      focusLeft: 0, furyLeft: 0, shieldGuardsLeft: 0, scapegoatsLeft: 0, pmMask: 0, kotdOffLeft: 0, kotdDefLeft: 0,
      attackerFocusLeft: [], sustained: false,
      ...overrides,
    };
  }

  function attack(overrides: Partial<SequencedAttack> = {}): SequencedAttack {
    return { id: 'a', attackerName: 'Attacker', label: 'Weapon 1', type: 'melee', stat: 6, pow: 12, ...overrides };
  }

  // The session's own hand-verified scenario: DEF13/ARM15/15 boxes/MAT6/3 Focus/POW12 - already
  // confirmed by hand this session to boost the initial damage roll (not the attack roll), and to
  // recommend buying (unboosted) follow-up attacks once Focus remains after a miss.
  it('root roll node matches the known-correct policy for the hand-verified DEF13/ARM15/15box/MAT6/3Focus/POW12 scenario', () => {
    const target: SequenceTarget = { def: 13, arm: 15, boxes: 15 };
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 3 })];
    const engine = buildSequenceEngine(attacks, target);

    const root = queryFocusTreeNode(engine, attacks, rootState({ attackerFocusLeft: [3] }));
    expect(root.kind).toBe('roll');
    if (root.kind !== 'roll') return;

    expect(root.hasFocus).toBe(true);
    expect(root.boostAttackRoll).toBe(false);
    expect(root.missChance).toBeCloseTo(1 - 21 / 36, 6); // MAT6 vs DEF13 needs 7+ on 2d6

    const hit = root.hitBranches.find((b) => b.flavor === 'hit');
    expect(hit?.boostDamageRoll).toBe(true);

    // Buckets partition the full hit-flavor probability mass exactly (survivors + destroyed).
    const bucketTotal = (hit?.buckets ?? []).reduce((sum, b) => sum + b.probability, 0);
    expect(bucketTotal).toBeCloseTo(hit?.probability ?? 0, 9);
  });

  it('omits a separate Crit branch for a plain weapon (no crit-specific effect), folding its mass into Hit', () => {
    const target: SequenceTarget = { def: 13, arm: 15, boxes: 15 };
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 3 })];
    const engine = buildSequenceEngine(attacks, target);

    const root = queryFocusTreeNode(engine, attacks, rootState({ attackerFocusLeft: [3] }));
    expect(root.kind).toBe('roll');
    if (root.kind !== 'roll') return;

    expect(root.hitBranches.map((b) => b.flavor)).toEqual(['hit']);
    const hit = root.hitBranches[0];
    // Combined hit+crit probability (50.0% + 8.3%), same as the natural hitChance for MAT6 vs DEF13.
    expect(hit.probability).toBeCloseTo(21 / 36, 6);
  });

  it('keeps a separate Crit branch when the weapon has a genuine crit-specific effect (Critical Shred)', () => {
    const target: SequenceTarget = { def: 13, arm: 15, boxes: 15 };
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 3, criticalShred: true })];
    const engine = buildSequenceEngine(attacks, target);

    const root = queryFocusTreeNode(engine, attacks, rootState({ attackerFocusLeft: [3] }));
    expect(root.kind).toBe('roll');
    if (root.kind !== 'roll') return;

    expect(root.hitBranches.map((b) => b.flavor).sort()).toEqual(['crit', 'hit']);
  });

  it('recommends buying (unboosted) follow-up attacks after the initial attack misses, decrementing Focus each time', () => {
    const target: SequenceTarget = { def: 13, arm: 15, boxes: 15 };
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 3 })];
    const engine = buildSequenceEngine(attacks, target);
    const cache = new Map();

    const root = queryFocusTreeNode(engine, attacks, rootState({ attackerFocusLeft: [3] }), cache);
    expect(root.kind).toBe('roll');
    if (root.kind !== 'roll') return;

    const afterMiss = queryFocusTreeNode(engine, attacks, root.missNext, cache);
    expect(afterMiss.kind).toBe('buyDecision');
    if (afterMiss.kind !== 'buyDecision') return;
    expect(afterMiss.focusLeft).toBe(3);
    expect(afterMiss.recommendation).not.toBe('stop');
    if (afterMiss.recommendation === 'stop') return;
    expect(afterMiss.recommendation.weaponLabel).toBe('Weapon 1');

    const bought = queryFocusTreeNode(engine, attacks, afterMiss.next, cache);
    expect(bought.kind).toBe('roll');
    if (bought.kind !== 'roll') return;
    // The FIRST bought attack (2 Focus still left afterward, more buying still worth preserving for)
    // is not damage-boosted - only the initial swing was, matching the hand-verified policy shape.
    const boughtHit = bought.hitBranches.find((b) => b.flavor === 'hit');
    expect(boughtHit?.boostDamageRoll).toBe(false);

    const afterBoughtMiss = queryFocusTreeNode(engine, attacks, bought.missNext, cache);
    expect(afterBoughtMiss.kind).toBe('buyDecision');
    if (afterBoughtMiss.kind !== 'buyDecision') return;
    expect(afterBoughtMiss.focusLeft).toBe(2); // decremented from 3 by the first buy
  });

  it('branches a Rate of Fire row into one node per distinct total shot count before any dice roll', () => {
    const target: SequenceTarget = { def: 13, arm: 15, boxes: 30 };
    const attacks = [attack({ type: 'ranged', attackerIndex: 0, attackerFocus: 2, rof: 'd3' })];
    const engine = buildSequenceEngine(attacks, target);

    const root = queryFocusTreeNode(engine, attacks, rootState({ attackerFocusLeft: [2] }));
    expect(root.kind).toBe('rofRoll');
    if (root.kind !== 'rofRoll') return;

    // attackCount defaults to 1, d3 adds 1-3 extra shots -> total shots range 2-4, each 1/3.
    expect(root.branches.map((b) => b.count).sort()).toEqual([2, 3, 4]);
    const total = root.branches.reduce((sum, b) => sum + b.probability, 0);
    expect(total).toBeCloseTo(1, 9);
    for (const branch of root.branches) {
      expect(branch.next.shotsRemainingThisRow).toBe(branch.count);
      expect(branch.next.isFirstShot).toBe(true);
    }
  });

  it('redirects a destroyed target mid-volley to the next target, carrying leftover Focus and the exact resume position', () => {
    const targets: SequenceTarget[] = [
      { def: 13, arm: 15, boxes: 3 }, // dies easily
      { def: 13, arm: 15, boxes: 15 },
    ];
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 2, attackCount: 2 })];
    const engines = new Map<number, ReturnType<typeof buildSequenceEngine>>();
    const getEngine = (targetIndex: number) => {
      let e = engines.get(targetIndex);
      if (!e) {
        e = buildSequenceEngine(attacks, targets[targetIndex]);
        engines.set(targetIndex, e);
      }
      return e;
    };
    const cache = new Map();

    const root = queryFocusTree(getEngine, attacks, targets, { ...rootState({ attackerFocusLeft: [2], boxes: 3 }), targetIndex: 0 }, cache);
    expect(root.kind).toBe('roll');
    if (root.kind !== 'roll') return;

    const hit = root.hitBranches.find((b) => b.flavor === 'hit');
    const destroyedBucket = hit?.buckets.find((b) => b.boxesRange === 'destroyed');
    expect(destroyedBucket?.next).not.toBeNull();
    expect(destroyedBucket?.next?.targetIndex).toBe(1);
    expect(destroyedBucket?.next?.row).toBe(0);
    // attackCount=2, killed on shot 1 -> 1 shot still owed, resumed (not a fresh Rate of Fire roll).
    expect(destroyedBucket?.next?.shotsRemainingThisRow).toBe(1);
    expect(destroyedBucket?.next?.isFirstShot).toBe(false);
    expect(destroyedBucket?.next?.boxes).toBe(15); // target 2's own fresh boxes, not target 1's

    if (destroyedBucket?.next) {
      const target2Node = queryFocusTree(getEngine, attacks, targets, destroyedBucket.next, cache);
      expect(target2Node.kind).toBe('roll');
      if (target2Node.kind === 'roll') expect(target2Node.targetIndex).toBe(1);
    }
  });

  it('never redirects a target that merely survived its own configured rows - only a genuine destroy hands off', () => {
    const targets: SequenceTarget[] = [
      { def: 13, arm: 15, boxes: 500 }, // effectively unkillable this attack
      { def: 13, arm: 15, boxes: 15 },
    ];
    // No Focus at all - root itself auto-resolves transparently (see the non-focus-prefix tests
    // below), landing directly on 'terminal' since one attack can never dent 500 boxes.
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 0 })];
    const getEngine = (targetIndex: number) => buildSequenceEngine(attacks, targets[targetIndex]);
    const cache = new Map();

    const root = queryFocusTree(getEngine, attacks, targets, { ...rootState({ attackerFocusLeft: [], boxes: 500 }), targetIndex: 0 }, cache);
    expect(root.kind).toBe('terminal');
    if (root.kind === 'terminal') expect(root.destroyed).toBe(false);
  });

  it('silently skips a non-Focus attacker\'s own rows, going straight to the next Focus-enabled attacker\'s own decision', () => {
    const target: SequenceTarget = { def: 13, arm: 15, boxes: 15 };
    const attacks = [
      // Attacker 0: no Focus - should never surface as its own 'roll' node.
      attack({ id: 'a', attackerIndex: 0, attackerFocus: 0 }),
      // Attacker 1: has Focus - this is the FIRST node the tree should ever show.
      attack({ id: 'b', attackerIndex: 1, attackerFocus: 2, label: 'Weapon 2' }),
    ];
    const engine = buildSequenceEngine(attacks, target);

    const root = queryFocusTreeNode(engine, attacks, rootState({ attackerFocusLeft: [2] }));
    // Either a clean pass-through 'roll' node for attacker 1 (the common case - attacker 0's own
    // single small hit essentially never changes attacker 1's own recommendation), or, if it
    // genuinely does, a 'priorOutcomeSplit' bucketed the same way any other damage outcome is -
    // never attacker 0's own raw hit/miss/crit.
    expect(['roll', 'priorOutcomeSplit']).toContain(root.kind);
    if (root.kind === 'roll') {
      expect(root.attackerIndex).toBe(1);
      expect(root.weaponLabel).toBe('Weapon 2');
    } else if (root.kind === 'priorOutcomeSplit') {
      for (const bucket of root.buckets) {
        if (bucket.next) {
          const inner = queryFocusTreeNode(engine, attacks, bucket.next);
          expect(inner.kind).toBe('roll');
          if (inner.kind === 'roll') expect(inner.attackerIndex).toBe(1);
        }
      }
    }
  });

  it('redirects to the next target when a non-Focus attacker\'s own row certainly destroys the current one', () => {
    const targets: SequenceTarget[] = [
      { def: 13, arm: 15, boxes: 1 }, // one box - the non-Focus attacker's own hit always kills it
      { def: 13, arm: 15, boxes: 15 },
    ];
    const attacks = [attack({ attackerIndex: 0, attackerFocus: 0, pow: 100 })]; // guaranteed lethal on any hit
    const getEngine = (targetIndex: number) => buildSequenceEngine(attacks, targets[targetIndex]);
    const cache = new Map();

    const root = queryFocusTree(getEngine, attacks, targets, { ...rootState({ attackerFocusLeft: [], boxes: 1 }), targetIndex: 0 }, cache);
    // A miss still leaves target 1 alive (terminal); this attacker has no way to reliably hit, so
    // root itself is a split between "missed, target 1 survives" and "hit, target 1 dies, target 2
    // takes over" - or, if MAT is high enough that a miss is impossible, straight to the transition.
    if (root.kind === 'priorOutcomeSplit') {
      const destroyedBucket = root.buckets.find((b) => b.boxesRange === 'destroyed');
      expect(destroyedBucket?.next?.targetIndex).toBe(1);
    } else {
      expect(root.kind).toBe('targetTransition');
      if (root.kind === 'targetTransition') expect(root.toTargetIndex).toBe(1);
    }
  });
});

