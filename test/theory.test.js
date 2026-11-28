import { describe, expect, it } from "vitest";
import { ALL_ITEMS, SCORE_CATEGORIES, evaluateHorse } from "../src/scoring.js";
import { buildFormationTicket, estimateTrioOdds } from "../src/ticket.js";

const fullScores = Object.fromEntries(ALL_ITEMS.map(({ key, baseMax }) => [key, baseMax]));

function makeRace() {
  return {
    isFinalized: true,
    horses: Array.from({ length: 8 }, (_, index) => ({
      no: index + 1,
      popularity: index + 1,
      winOdds: 10 + index,
      scores: { ...fullScores },
    })),
  };
}

describe("独立100点評価", () => {
  it("19項目の基本89点を比例配分して100点にする", () => {
    expect(ALL_ITEMS).toHaveLength(19);
    expect(SCORE_CATEGORIES.map(category => category.baseTotal)).toEqual([30, 15, 20, 15, 9]);
    expect(ALL_ITEMS.reduce((sum, item) => sum + item.scaledMax, 0)).toBeCloseTo(100);
    expect(evaluateHorse({ scores: fullScores }).totalScore).toBe(100);
  });

  it("確認できない項目は0点として集計し、採点対象外の情報を除く", () => {
    const horse = {
      popularity: 1,
      winOdds: 1.2,
      bodyWeight: 500,
      jockeyStats: { wins: 50 },
      trainerStats: { wins: 50 },
      scores: { ...fullScores, a1: null, training: 10 },
    };
    expect(evaluateHorse(horse)).toMatchObject({
      totalScore: 86.5, baseEarned: 77, unconfirmedCount: 1, unconfirmedScaledMax: 13.5,
    });
    expect(horse.scores.a1).toBeNull();
  });
});

describe("三連複1-3-7", () => {
  it("採点中は買い目を生成しない", () => {
    expect(buildFormationTicket({ ...makeRace(), isFinalized: false })).toEqual({
      locked: true, needsOdds: false, error: null,
    });
  });

  it.each(["popularity", "winOdds"])("%s が4頭未満なら入力を促す", field => {
    const race = makeRace();
    race.horses.slice(3).forEach(horse => { horse[field] = null; });
    expect(buildFormationTicket(race)).toMatchObject({ needsOdds: true });
  });

  it("4番人気以下の評価最上位を軸にして重複のない15点を作る", () => {
    const race = makeRace();
    race.horses[3].scores.a1 = 0;
    const ticket = buildFormationTicket(race);
    expect(ticket.axisEntry.horse.no).toBe(5);
    expect(ticket.col2Entries.map(entry => entry.horse.no)).toEqual([1, 2, 6]);
    expect(ticket.col3AllEntries).toHaveLength(7);
    expect(ticket.combos).toHaveLength(15);
    expect(new Set(ticket.combos.map(combo => combo.label)).size).toBe(15);
    expect(ticket.combos.every(combo => combo.horses.some(horse => horse.no === 5))).toBe(true);
  });

  it("軸の手動変更を4番人気以下に限定する", () => {
    const race = makeRace();
    race.customTicket = { axisNo: 8 };
    expect(buildFormationTicket(race).axisEntry.horse.no).toBe(8);
    race.customTicket.axisNo = 1;
    expect(buildFormationTicket(race).axisEntry.horse.no).toBe(4);
  });

  it("実オッズが推定を上書きし、最低15倍以下で見送る", () => {
    const race = makeRace();
    const initial = buildFormationTicket(race);
    const [first] = initial.combos;
    expect(first.estOdds).toBe(estimateTrioOdds(...first.horses));
    expect(initial.isSkip).toBe(false);
    race.trioOdds = { [first.label]: 15 };
    expect(buildFormationTicket(race)).toMatchObject({ actualCount: 1, minOdds: 15, isSkip: true });
    race.trioOdds[first.label] = 15.1;
    expect(buildFormationTicket(race)).toMatchObject({ minOdds: 15.1, isSkip: false });
  });

  it("推定配当を既存の式で計算する", () => {
    expect(estimateTrioOdds(...[2, 5, 20].map(winOdds => ({ winOdds })))).toBe(
      Number((0.72 * 200 ** 0.78).toFixed(1)),
    );
    expect(estimateTrioOdds(...Array(3).fill({ winOdds: 1.2 }))).toBe(3.5);
  });
});
