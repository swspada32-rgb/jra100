const BASE_TOTAL = 89; // A(30) + B(15) + C(20) + D(15) + E(9) = 89
const SCALE_FACTOR = 100 / BASE_TOTAL; // 全19項目へ比例配分

const SCORE_CATEGORIES = [
  {
    id: "A",
    name: "A 近走能力",
    baseTotal: 30,
    items: [
      { key: "a1", label: "直近3〜5走の補正パフォーマンス", baseMax: 12 },
      { key: "a2", label: "対戦相手とクラス水準", baseMax: 7 },
      { key: "a3", label: "時計と着差の補正評価", baseMax: 5 },
      { key: "a4", label: "出遅れ、不利、進路ロスの補正", baseMax: 4 },
      { key: "a5", label: "再現性と安定性", baseMax: 2 }
    ]
  },
  {
    id: "B",
    name: "B コース距離",
    baseTotal: 15,
    items: [
      { key: "b1", label: "同じ競馬場とコースへの適性", baseMax: 5 },
      { key: "b2", label: "距離適性と距離の延長短縮", baseMax: 5 },
      { key: "b3", label: "左右回り、坂、コーナーへの適性", baseMax: 3 },
      { key: "b4", label: "芝とダートへの適性", baseMax: 2 }
    ]
  },
  {
    id: "C",
    name: "C 馬場と当日傾向",
    baseTotal: 20,
    items: [
      { key: "c1", label: "馬場状態別の適性", baseMax: 8 },
      { key: "c2", label: "当日の内外、前後の偏りへの適合", baseMax: 6 },
      { key: "c3", label: "天候や含水率への適合", baseMax: 2 },
      { key: "c4", label: "季節や開催の進み具合による馬場特性", baseMax: 4 }
    ]
  },
  {
    id: "D",
    name: "D 展開と脚質",
    baseTotal: 15,
    items: [
      { key: "d1", label: "想定ペースへの適合", baseMax: 7 },
      { key: "d2", label: "予想ポジションの確保能力", baseMax: 4 },
      { key: "d3", label: "他馬との脚質の競合とペース耐性", baseMax: 4 }
    ]
  },
  {
    id: "E",
    name: "E 状態と枠と斤量",
    baseTotal: 9, // 20点枠から除外3要素11点を抜いた実効9点（11点分は全19項目へ比例配分）
    items: [
      { key: "e1", label: "休養間隔とローテーション", baseMax: 3 },
      { key: "e2", label: "枠順と馬番の適性", baseMax: 3 },
      { key: "e3", label: "斤量と増減", baseMax: 3 }
    ]
  }
];

const ALL_ITEMS = SCORE_CATEGORIES.flatMap(cat =>
  cat.items.map(item => ({
    ...item,
    catId: cat.id,
    scaledMax: item.baseMax * SCALE_FACTOR
  }))
);

function evaluateHorse(horse) {
  let baseEarned = 0;
  let unconfirmedCount = 0;
  let unconfirmedScaledMax = 0;
  const catTotals = { A: 0, B: 0, C: 0, D: 0, E: 0 };

  ALL_ITEMS.forEach(item => {
    const val = horse.scores ? horse.scores[item.key] : null;
    if (val === null || val === undefined || Number.isNaN(Number(val))) {
      unconfirmedCount++;
      unconfirmedScaledMax += item.scaledMax;
    } else {
      const clamped = Math.max(0, Math.min(item.baseMax, Number(val)));
      baseEarned += clamped;
      catTotals[item.catId] += clamped * SCALE_FACTOR;
    }
  });

  const totalScore = Number((baseEarned * SCALE_FACTOR).toFixed(1));
  return {
    horse,
    totalScore,
    baseEarned: Number(baseEarned.toFixed(1)),
    unconfirmedCount,
    unconfirmedScaledMax: Number(unconfirmedScaledMax.toFixed(1)),
    catTotals
  };
}

function getRankedEvaluations(race) {
  return race.horses
    .map(h => evaluateHorse(h))
    .sort((a, b) => {
      if (b.totalScore !== a.totalScore) return b.totalScore - a.totalScore;
      return a.horse.no - b.horse.no;
    })
    .map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

export { ALL_ITEMS, BASE_TOTAL, SCORE_CATEGORIES, SCALE_FACTOR, evaluateHorse, getRankedEvaluations };
