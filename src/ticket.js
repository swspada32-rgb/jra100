import { getRankedEvaluations } from "./scoring.js";

function estimateTrioOdds(h1, h2, h3) {
  const o1 = Math.max(1.2, Number(h1.winOdds) || 10);
  const o2 = Math.max(1.2, Number(h2.winOdds) || 10);
  const o3 = Math.max(1.2, Number(h3.winOdds) || 10);
  const raw = Math.pow(o1 * o2 * o3, 0.78) * 0.72;
  return Math.max(3.5, Number(raw.toFixed(1)));
}

function buildFormationTicket(race) {
  if (!race.isFinalized) {
    return { locked: true, needsOdds: false, error: null };
  }

  const ranked = getRankedEvaluations(race);
  if (ranked.length < 8) {
    return { locked: false, needsOdds: false, error: "出走頭数が8頭未満のため三連複1-3-7フォーメーションを組めません。" };
  }

  // 人気・オッズが未確認の馬が多い場合は入力を促す
  const hasPopCount = ranked.filter(e => e.horse.popularity !== null && e.horse.popularity !== undefined).length;
  const hasOddsCount = ranked.filter(e => e.horse.winOdds !== null && e.horse.winOdds !== undefined).length;
  if (hasPopCount < 4 || hasOddsCount < 4) {
    return {
      locked: false,
      needsOdds: true,
      error: "人気・単勝オッズが確認できないため、4番人気以下の軸選定および15倍以下の見送り判定を確定できません。"
    };
  }

  const byNo = new Map(ranked.map(e => [e.horse.no, e]));

  // 1) 軸（◎）：100点評価上位かつ4番人気以下
  const axisCandidates = ranked.filter(e => e.horse.popularity !== null && e.horse.popularity >= 4);
  if (axisCandidates.length === 0) {
    return { locked: false, needsOdds: true, error: "4番人気以下の馬が確認できません。人気順位を入力してください。" };
  }
  let axisEntry = axisCandidates[0];
  if (race.customTicket && race.customTicket.axisNo) {
    const customAxis = byNo.get(race.customTicket.axisNo);
    if (customAxis && customAxis.horse.popularity !== null && customAxis.horse.popularity >= 4) {
      axisEntry = customAxis;
    }
  }

  // 2) 2列目（3頭）：1〜3番人気から2頭 ＋ もう1頭（4番人気以下の評価上位）
  const top3PopPool = ranked.filter(e => e.horse.no !== axisEntry.horse.no && e.horse.popularity !== null && e.horse.popularity <= 3);
  const nonTop3PopPool = ranked.filter(e => e.horse.no !== axisEntry.horse.no && (e.horse.popularity === null || e.horse.popularity >= 4));
  const remainingPool = ranked.filter(e => e.horse.no !== axisEntry.horse.no);

  let col2Entries = [];
  if (race.customTicket && Array.isArray(race.customTicket.col2Nos) && race.customTicket.col2Nos.length === 3) {
    const picked = race.customTicket.col2Nos.map(n => byNo.get(n)).filter(Boolean);
    if (new Set(picked.map(e => e.horse.no)).size === 3 && !picked.some(e => e.horse.no === axisEntry.horse.no)) {
      col2Entries = picked;
    }
  }
  if (col2Entries.length !== 3) {
    const popTwo = top3PopPool.slice(0, 2);
    const popTwoSet = new Set(popTwo.map(e => e.horse.no));
    const extraNeeded = 3 - popTwo.length;
    // 1〜3番人気が3頭とも入らないよう、「もう1頭」は4番人気以下の評価上位から選出
    const nonTop3Extras = nonTop3PopPool.filter(e => !popTwoSet.has(e.horse.no)).slice(0, extraNeeded);
    col2Entries = [...popTwo, ...nonTop3Extras];
    if (col2Entries.length < 3) {
      const pickedSet = new Set(col2Entries.map(e => e.horse.no));
      const fallback = remainingPool.filter(e => !pickedSet.has(e.horse.no)).slice(0, 3 - col2Entries.length);
      col2Entries = [...col2Entries, ...fallback];
    }
  }

  const col2Set = new Set(col2Entries.map(e => e.horse.no));

  // 3) 3列目追加4頭（計7頭＝2列目3頭＋追加4頭）
  let col3ExtraEntries = [];
  if (race.customTicket && Array.isArray(race.customTicket.col3ExtraNos) && race.customTicket.col3ExtraNos.length === 4) {
    const picked = race.customTicket.col3ExtraNos.map(n => byNo.get(n)).filter(Boolean);
    if (new Set(picked.map(e => e.horse.no)).size === 4 && !picked.some(e => e.horse.no === axisEntry.horse.no || col2Set.has(e.horse.no))) {
      col3ExtraEntries = picked;
    }
  }
  if (col3ExtraEntries.length !== 4) {
    col3ExtraEntries = remainingPool.filter(e => !col2Set.has(e.horse.no)).slice(0, 4);
  }

  // 4) 三連複15点の全組み合わせ展開
  const col3AllEntries = [...col2Entries, ...col3ExtraEntries];
  const comboMap = new Map();
  col2Entries.forEach(c2 => {
    col3AllEntries.forEach(c3 => {
      if (c2.horse.no === c3.horse.no) return;
      const trio = [axisEntry, c2, c3].sort((a, b) => a.horse.no - b.horse.no);
      const key = trio.map(x => x.horse.no).join("-");
      if (!comboMap.has(key)) {
        // 実際の三連複オッズが入力済みならそちらを優先（推定式は目安）
        const actual = race.trioOdds && Number(race.trioOdds[key]) >= 1 ? Number(race.trioOdds[key]) : null;
        comboMap.set(key, {
          label: key,
          horses: trio.map(x => x.horse),
          estOdds: actual != null ? actual : estimateTrioOdds(trio[0].horse, trio[1].horse, trio[2].horse),
          isActual: actual != null
        });
      }
    });
  });

  const combos = Array.from(comboMap.values()).sort((a, b) => a.estOdds - b.estOdds);
  const actualCount = combos.filter(c => c.isActual).length;
  const minOdds = combos.length > 0 ? combos[0].estOdds : 0;
  const maxOdds = combos.length > 0 ? combos[combos.length - 1].estOdds : 0;
  const medianOdds = combos.length > 0 ? combos[Math.floor(combos.length / 2)].estOdds : 0;

  // 想定配当15倍以下で決着しそうなら「見送り」
  const isSkip = minOdds <= 15.0;
  const skipReason = isSkip
    ? `本線組み合わせ（${combos[0].label}）の${combos[0].isActual ? "実オッズ" : "推定配当"}が ${minOdds.toFixed(1)}倍（15倍以下）のため、15点買いでは的中しても取りガミ懸念あり。理論ルールに従い見送り。`
    : `最低${combos[0].isActual ? "実オッズ" : "推定配当"} ${minOdds.toFixed(1)}倍（中央値 ${medianOdds.toFixed(1)}倍）で15点買いの取りガミライン（15.0倍）をクリア。`;
  const oddsBasisNote = actualCount === combos.length
    ? "全15点 実オッズで判定"
    : actualCount > 0 ? `実オッズ${actualCount}点＋推定${combos.length - actualCount}点で判定` : "推定配当で判定（実オッズ入力で精度UP）";

  return {
    locked: false,
    needsOdds: false,
    error: null,
    ranked,
    axisEntry,
    col2Entries,
    col3ExtraEntries,
    col3AllEntries,
    combos,
    minOdds,
    medianOdds,
    maxOdds,
    isSkip,
    skipReason,
    actualCount,
    oddsBasisNote
  };
}

export { buildFormationTicket, estimateTrioOdds };
