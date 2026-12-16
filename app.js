(() => {
  const LEAGUE_ID = "1312144442206982144";
  const WEEKS = [14, 15, 16, 17];
  const PROJ_WEEKS = [15, 16, 17];

  const PLAYOFF_SEEDS = [
    { seed: 1, rosterId: 4, fallbackName: "Team Dock Cigs" },
    { seed: 2, rosterId: 7, fallbackName: "White Bowers" },
    { seed: 3, rosterId: 8, fallbackName: "Bills Big Natties" },
    { seed: 4, rosterId: 10, fallbackName: "Club Tackle Connoisseurs" },
  ];

  const CONSOLATION_SEEDS = [
    { seed: 1, rosterId: 6, fallbackName: "spiritsfromomart" },
    { seed: 2, rosterId: 2, fallbackName: "Berkosblow" },
    { seed: 3, rosterId: 3, fallbackName: "FC Bofa" },
    { seed: 4, rosterId: 1, fallbackName: "Epsteins Excursions" },
    { seed: 5, rosterId: 5, fallbackName: "Master Beatty" },
    { seed: 6, rosterId: 9, fallbackName: "KroKroPuffs" },
  ];

  const ALL_SEEDS = [...PLAYOFF_SEEDS, ...CONSOLATION_SEEDS];

  const ESPN_TO_SLEEPER_TEAM = {
    WSH: "WAS",
    JAC: "JAX",
    LA: "LAR",
  };

  const STARTER_SLOTS_DEFAULT = ["QB", "RB", "RB", "WR", "WR", "TE", "FLEX", "FLEX", "SUPER_FLEX", "DEF"];
  const AUTO_REFRESH_MS = 30000;
  const PROJ_CACHE_MS = 10 * 60 * 1000;

  const state = {
    liveData: null,
    players: {},
    projCache: { ts: 0, season: null, data: {} },
    teamsByRoster: {},
    mode: "live", // "live" | "sim"
    view: "all", // "all" | "consolation" | "playoffs"
    simWinners: {
      r1m1: null,
      r1m2: null,
      r2m1: null,
      r2m2: null,
      r3m1: null,
      po_r1m1: null,
      po_r1m2: null,
      po_r2m1: null,
      po_r2m2: null,
    },
    refreshTimer: null,
  };

  // --- Math & Utilities ---
  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtPts(val) {
    if (val === null || val === undefined || Number.isNaN(Number(val))) return "0.00";
    return Number(val).toFixed(2);
  }

  function erf(x) {
    const sign = x >= 0 ? 1 : -1;
    const ax = Math.abs(x);
    const t = 1 / (1 + 0.3275911 * ax);
    const y =
      1 -
      (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
        t) *
        Math.exp(-ax * ax);
    return sign * y;
  }

  function normalCdf(z) {
    return 0.5 * (1 + erf(z / Math.SQRT2));
  }

  function initials(name) {
    return (name || "?")
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => w[0]?.toUpperCase() || "")
      .join("");
  }

  function avatarUrl(avatar) {
    if (!avatar) return null;
    if (avatar.startsWith("http://") || avatar.startsWith("https://")) return avatar;
    return `https://sleepercdn.com/avatars/thumbs/${avatar}`;
  }

  function avatarHtml(team) {
    if (!team) return `<div class="avatar">?</div>`;
    const url = avatarUrl(team.avatar);
    if (url) {
      return `<div class="avatar"><img src="${esc(url)}" alt="" onerror="this.remove(); this.parentElement.textContent='${esc(initials(team.name))}'" /></div>`;
    }
    return `<div class="avatar">${esc(initials(team.name))}</div>`;
  }

  async function fetchJson(url) {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);
    return resp.json();
  }

  // --- Client-Side Sleeper & ESPN Data Fetching ---
  async function loadProjections(season, force = false) {
    const now = Date.now();
    if (
      !force &&
      state.projCache.season === season &&
      Object.keys(state.projCache.data).length > 0 &&
      now - state.projCache.ts < PROJ_CACHE_MS
    ) {
      return state.projCache.data;
    }

    const posQ = ["QB", "RB", "WR", "TE", "K", "DEF"].map((p) => `position[]=${p}`).join("&");
    const out = {};
    await Promise.all(
      PROJ_WEEKS.map(async (w) => {
        try {
          const rows = await fetchJson(
            `https://api.sleeper.com/projections/nfl/${season}/${w}?season_type=regular&${posQ}`
          );
          const wmap = {};
          for (const row of rows || []) {
            if (row && row.player_id) {
              wmap[row.player_id] = row.stats || {};
            }
          }
          out[String(w)] = wmap;
        } catch (_) {
          out[String(w)] = state.projCache.data[String(w)] || {};
        }
      })
    );

    state.projCache = { ts: now, season, data: out };
    return out;
  }

  function parseClockSeconds(clockStr) {
    try {
      const parts = String(clockStr || "0:00").split(":");
      return Number(parts[0] || 0) * 60 + Number(parts[1] || 0);
    } catch (_) {
      return 0;
    }
  }

  async function loadEspnGameStates(week) {
    const states = {};
    try {
      const data = await fetchJson(
        `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${week}&seasontype=2`
      );
      for (const ev of data.events || []) {
        const comp = (ev.competitions || [])[0];
        if (!comp) continue;
        const st = comp.status || {};
        const stType = st.type || {};
        const stateCode = stType.state || "pre";
        const detail = stType.shortDetail || "";
        const period = Number(st.period || 0);
        const clockSec = parseClockSeconds(st.displayClock);

        let remFrac = 1.0;
        if (stateCode === "pre") {
          remFrac = 1.0;
        } else if (stateCode === "post") {
          remFrac = 0.0;
        } else if (period >= 5) {
          remFrac = 0.04;
        } else {
          const remSec = Math.max(0, (4 - period) * 900 + clockSec);
          remFrac = Math.max(0.03, Math.min(1.0, remSec / 3600));
        }

        for (const c of comp.competitors || []) {
          const rawAbbr = (c.team || {}).abbreviation || "";
          const abbr = ESPN_TO_SLEEPER_TEAM[rawAbbr] || rawAbbr;
          if (abbr) {
            states[abbr] = { state: stateCode, rem_frac: remFrac, detail };
          }
        }
      }
    } catch (_) {
      // Non-fatal
    }
    return states;
  }

  function scorePlayerProjection(stats, scoring) {
    if (!stats || !scoring) return 0;
    let total = 0;
    for (const [k, weight] of Object.entries(scoring)) {
      if (stats[k] !== undefined && stats[k] !== null) {
        const v = Number(stats[k]) * Number(weight);
        if (!Number.isNaN(v)) total += v;
      }
    }
    return Math.round(total * 100) / 100;
  }

  function buildWeekProjections(matchupsByWeek, projByWeek, scoring, nflWeek, lastScoredLeg, seasonType, espnStates) {
    const out = {};
    for (const w of PROJ_WEEKS) {
      const wStr = String(w);
      const wMatchups = matchupsByWeek[wStr] || [];
      const wProj = projByWeek[wStr] || {};
      const isFinalWeek = seasonType === "post" || nflWeek > w || w <= lastScoredLeg;
      const isCurrentWeek = !isFinalWeek && w === nflWeek;

      const rosterProj = {};
      for (const m of wMatchups) {
        const rid = String(m.roster_id);
        const starters = m.starters || [];
        const startersPts = m.starters_points || [];

        const preList = [];
        const liveList = [];
        const stateList = [];
        let remVar = 0;

        for (let idx = 0; idx < starters.length; idx++) {
          const pid = starters[idx];
          const actual = Number(startersPts[idx] ?? 0);
          const pre = !pid || pid === "0" ? 0 : scorePlayerProjection(wProj[pid], scoring);

          const pInfo = state.players[pid] || {};
          const nflTeam = pInfo.pos === "DEF" ? pid : pInfo.team || "";

          let gState = "pre";
          let remFrac = 1.0;
          let gDetail = "";

          if (isFinalWeek) {
            gState = "post";
            remFrac = 0.0;
            gDetail = "Final";
          } else if (isCurrentWeek && nflTeam && espnStates[nflTeam]) {
            const gs = espnStates[nflTeam];
            gState = gs.state;
            remFrac = gs.rem_frac;
            gDetail = gs.detail;
          }

          const liveP = Math.round((actual + pre * remFrac) * 100) / 100;
          const sigmaFull = pid && pid !== "0" && pre > 0 ? 0.55 * Math.max(pre, 5.0) : 0;
          remVar += sigmaFull * sigmaFull * remFrac;

          preList.push(pre);
          liveList.push(liveP);
          stateList.push({ state: gState, rem_frac: remFrac, detail: gDetail });
        }

        const baseActual = Number(m.custom_points ?? m.points ?? 0);
        const liveTotal = isFinalWeek
          ? Math.round(baseActual * 100) / 100
          : Math.round(liveList.reduce((a, b) => a + b, 0) * 100) / 100;

        rosterProj[rid] = {
          pre_total: Math.round(preList.reduce((a, b) => a + b, 0) * 100) / 100,
          live_total: liveTotal,
          pre_starters: preList,
          live_starters: liveList,
          game_states: stateList,
          rem_var: Math.round(remVar * 100) / 100,
        };
      }
      out[wStr] = rosterProj;
    }
    return out;
  }

  // --- Data Normalization ---
  function buildTeamsMap(data) {
    const usersById = {};
    for (const u of data.users || []) usersById[u.user_id] = u;

    const rostersById = {};
    for (const r of data.rosters || []) rostersById[r.roster_id] = r;

    const map = {};
    for (const cfg of ALL_SEEDS) {
      const r = rostersById[cfg.rosterId] || {};
      const u = usersById[r.owner_id] || {};
      const s = r.settings || {};
      const rawName = (u.metadata && u.metadata.team_name) || u.display_name || cfg.fallbackName;
      const pf = Number(s.fpts || 0) + Number(s.fpts_decimal || 0) / 100;
      map[cfg.rosterId] = {
        seed: cfg.seed,
        rosterId: cfg.rosterId,
        name: rawName.trim(),
        owner: u.display_name || "",
        avatar: (u.metadata && u.metadata.avatar) || u.avatar || null,
        wins: s.wins ?? 0,
        losses: s.losses ?? 0,
        ties: s.ties ?? 0,
        pf,
      };
    }
    return map;
  }

  function getMatchupEntry(week, rosterId) {
    if (!state.liveData || !rosterId) return null;
    const list = (state.liveData.matchups || {})[String(week)] || [];
    return list.find((m) => m.roster_id === rosterId) || null;
  }

  function getScore(week, rosterId) {
    const entry = getMatchupEntry(week, rosterId);
    if (!entry) return 0;
    return Number(entry.custom_points ?? entry.points ?? 0);
  }

  function getProjInfo(week, rosterId) {
    if (!state.liveData || !rosterId) return null;
    const wk = (state.liveData.projections || {})[String(week)] || {};
    return wk[String(rosterId)] || null;
  }

  function getWeekStatus(week) {
    if (!state.liveData) return "upcoming";
    const nfl = state.liveData.nfl_state || {};
    const leagueSettings = (state.liveData.league || {}).settings || {};
    const currentWeek = Number(nfl.week || 15);
    const lastScored = Number(leagueSettings.last_scored_leg || 0);
    const seasonType = nfl.season_type || "regular";

    const scores = ALL_SEEDS.map((c) => getScore(week, c.rosterId));
    const hasAnyScore = scores.some((v) => v > 0);

    if (seasonType === "post" || currentWeek > week || (week <= lastScored && hasAnyScore)) {
      return "final";
    }
    if (hasAnyScore) {
      return "live";
    }
    return "upcoming";
  }

  function probFromTotals(liveProjA, liveProjB, remVar, isFinal, scoreA, scoreB) {
    if (isFinal || remVar <= 0.01) {
      const a = isFinal ? scoreA : liveProjA;
      const b = isFinal ? scoreB : liveProjB;
      if (a > b) return { probA: 100, probB: 0, liveProjA, liveProjB };
      if (b > a) return { probA: 0, probB: 100, liveProjA, liveProjB };
      return { probA: 50, probB: 50, liveProjA, liveProjB };
    }
    const z = (liveProjA - liveProjB) / Math.sqrt(remVar);
    let pA = Math.round(normalCdf(z) * 100);
    pA = Math.max(1, Math.min(99, pA));
    return { probA: pA, probB: 100 - pA, liveProjA, liveProjB };
  }

  // --- Single-Week Matchup Evaluation (Consolation) ---
  function evaluateMatchup(matchKey, week, teamA, teamB) {
    const weekStatus = getWeekStatus(week);
    const scoreA = teamA ? getScore(week, teamA.rosterId) : null;
    const scoreB = teamB ? getScore(week, teamB.rosterId) : null;
    const projA = teamA ? getProjInfo(week, teamA.rosterId) : null;
    const projB = teamB ? getProjInfo(week, teamB.rosterId) : null;

    let winProb = null;
    if (teamA && teamB) {
      const liveProjA = projA ? Number(projA.live_total) : scoreA;
      const liveProjB = projB ? Number(projB.live_total) : scoreB;
      const remVar = (projA ? Number(projA.rem_var) : 0) + (projB ? Number(projB.rem_var) : 0);
      winProb = probFromTotals(liveProjA, liveProjB, remVar, weekStatus === "final", scoreA, scoreB);
    }

    let winner = null;
    let loser = null;
    let status = weekStatus;
    let isProjected = false;

    if (!teamA || !teamB) {
      return {
        matchKey, week, teamA, teamB, scoreA, scoreB,
        projA, projB, winProb,
        winner: null, loser: null, status: "upcoming", isProjected: false,
      };
    }

    const simPick = state.mode === "sim" ? state.simWinners[matchKey] : null;
    if (simPick && (simPick === teamA.rosterId || simPick === teamB.rosterId)) {
      winner = simPick === teamA.rosterId ? teamA : teamB;
      loser = simPick === teamA.rosterId ? teamB : teamA;
      return {
        matchKey, week, teamA, teamB, scoreA, scoreB,
        projA, projB, winProb,
        winner, loser, status: "sim", isProjected: true,
      };
    }

    if (weekStatus === "final") {
      if (scoreA > scoreB) {
        winner = teamA;
        loser = teamB;
      } else if (scoreB > scoreA) {
        winner = teamB;
        loser = teamA;
      } else {
        winner = teamA.seed < teamB.seed ? teamA : teamB;
        loser = teamA.seed < teamB.seed ? teamB : teamA;
      }
    } else if (weekStatus === "live" && winProb && winProb.liveProjA !== winProb.liveProjB) {
      winner = winProb.liveProjA > winProb.liveProjB ? teamA : teamB;
      loser = winProb.liveProjA > winProb.liveProjB ? teamB : teamA;
      isProjected = true;
    }

    return {
      matchKey, week, teamA, teamB, scoreA, scoreB,
      projA, projB, winProb,
      winner, loser, status, isProjected,
    };
  }

  // --- Two-Week Aggregate Matchup Evaluation (Playoffs) ---
  function evaluateTwoWeekMatchup(matchKey, week1, week2, teamA, teamB) {
    const st1 = getWeekStatus(week1);
    const st2 = getWeekStatus(week2);
    const isFinal = st1 === "final" && st2 === "final";
    const isLive = !isFinal && (st1 === "final" || st1 === "live" || st2 === "live");
    const status = isFinal ? "final" : isLive ? "live" : "upcoming";

    function teamAgg(team) {
      if (!team) return null;
      const s1 = getScore(week1, team.rosterId);
      const s2 = getScore(week2, team.rosterId);
      const p1 = getProjInfo(week1, team.rosterId);
      const p2 = getProjInfo(week2, team.rosterId);
      const live1 = st1 === "final" ? s1 : (p1 ? Number(p1.live_total) : s1);
      const live2 = st2 === "final" ? s2 : (p2 ? Number(p2.live_total) : s2);
      const var1 = st1 === "final" ? 0 : (p1 ? Number(p1.rem_var) : 0);
      const var2 = st2 === "final" ? 0 : (p2 ? Number(p2.rem_var) : 0);
      return {
        s1,
        s2,
        total: Math.round((s1 + s2) * 100) / 100,
        live_total: Math.round((live1 + live2) * 100) / 100,
        rem_var: Math.round((var1 + var2) * 100) / 100,
      };
    }

    const aggA = teamAgg(teamA);
    const aggB = teamAgg(teamB);
    const winProb =
      teamA && teamB
        ? probFromTotals(
            aggA.live_total,
            aggB.live_total,
            aggA.rem_var + aggB.rem_var,
            isFinal,
            aggA.total,
            aggB.total
          )
        : null;

    let winner = null;
    let loser = null;
    let isProjected = false;

    if (!teamA || !teamB) {
      return {
        matchKey, week1, week2, activeWeek: st1 === "final" ? week2 : week1,
        teamA, teamB, aggA, aggB, winProb,
        winner: null, loser: null, status: "upcoming", isProjected: false,
      };
    }

    const simPick = state.mode === "sim" ? state.simWinners[matchKey] : null;
    if (simPick && (simPick === teamA.rosterId || simPick === teamB.rosterId)) {
      winner = simPick === teamA.rosterId ? teamA : teamB;
      loser = simPick === teamA.rosterId ? teamB : teamA;
      return {
        matchKey, week1, week2, activeWeek: st1 === "final" ? week2 : week1,
        teamA, teamB, aggA, aggB, winProb,
        winner, loser, status: "sim", isProjected: true,
      };
    }

    if (isFinal) {
      if (aggA.total > aggB.total) {
        winner = teamA;
        loser = teamB;
      } else if (aggB.total > aggA.total) {
        winner = teamB;
        loser = teamA;
      } else {
        winner = teamA.seed < teamB.seed ? teamA : teamB;
        loser = teamA.seed < teamB.seed ? teamB : teamA;
      }
    } else if (isLive && winProb && winProb.liveProjA !== winProb.liveProjB) {
      // Only project into Round 2 once Week 15 has started OR in sim mode; before W15 starts, keep Round 2 as TBD
      if (st2 === "live") {
        winner = winProb.liveProjA > winProb.liveProjB ? teamA : teamB;
        loser = winProb.liveProjA > winProb.liveProjB ? teamB : teamA;
        isProjected = true;
      }
    }

    return {
      matchKey, week1, week2, activeWeek: st1 === "final" ? week2 : week1,
      teamA, teamB, aggA, aggB, winProb,
      winner, loser, status, isProjected,
    };
  }

  function computePlayoffs() {
    const T = state.teamsByRoster;
    const p1 = T[4];  // Team Dock Cigs
    const p2 = T[7];  // White Bowers
    const p3 = T[8];  // Bills Big Natties
    const p4 = T[10]; // Club Tackle Connoisseurs

    const r1m1 = evaluateTwoWeekMatchup("po_r1m1", 14, 15, p1, p4);
    const r1m2 = evaluateTwoWeekMatchup("po_r1m2", 14, 15, p2, p3);

    const r2m1 = evaluateTwoWeekMatchup("po_r2m1", 16, 17, r1m1.winner, r1m2.winner);
    r2m1.placeholderA = "Winner of SF 1 (#1 vs #4)";
    r2m1.placeholderB = "Winner of SF 2 (#2 vs #3)";
    r2m1.isProjectedPairing = Boolean((r1m1.isProjected || r1m2.isProjected) && (r1m1.winner || r1m2.winner));

    const r2m2 = evaluateTwoWeekMatchup("po_r2m2", 16, 17, r1m1.loser, r1m2.loser);
    r2m2.placeholderA = "Loser of SF 1 (#1 vs #4)";
    r2m2.placeholderB = "Loser of SF 2 (#2 vs #3)";
    r2m2.isProjectedPairing = Boolean((r1m1.isProjected || r1m2.isProjected) && (r1m1.loser || r1m2.loser));

    return { r1m1, r1m2, r2m1, r2m2 };
  }

  function computeBracket() {
    const T = state.teamsByRoster;
    const s1 = T[6];
    const s2 = T[2];
    const s3 = T[3];
    const s4 = T[1];
    const s5 = T[5];
    const s6 = T[9];

    const r1m1 = evaluateMatchup("r1m1", 15, s1, s4);
    const r1m2 = evaluateMatchup("r1m2", 15, s2, s3);

    let r2m1TeamA = null;
    let r2m2TeamA = null;
    let r2m1Placeholder = "Highest Remaining Seed (W15 Loser)";
    let r2m2Placeholder = "2nd-Highest Remaining Seed (W15 Loser)";

    if (r1m1.loser && r1m2.loser) {
      const remaining = [r1m1.loser, r1m2.loser, s5, s6].sort((a, b) => a.seed - b.seed);
      r2m1TeamA = remaining[0];
      r2m2TeamA = remaining[1];
    } else if (r1m1.loser && !r1m2.loser) {
      if (r1m1.loser.seed === 1) {
        r2m1TeamA = r1m1.loser;
        r2m2Placeholder = "Loser of #2 Berkosblow vs #3 FC Bofa";
      } else if (r1m1.loser.seed === 4) {
        r2m2TeamA = r1m1.loser;
        r2m1Placeholder = "Loser of #2 Berkosblow vs #3 FC Bofa";
      }
    }

    const r2m1 = evaluateMatchup("r2m1", 16, r2m1TeamA, s6);
    const r2m2 = evaluateMatchup("r2m2", 16, r2m2TeamA, s5);
    r2m1.placeholderA = r2m1Placeholder;
    r2m2.placeholderA = r2m2Placeholder;
    r2m1.isProjectedPairing = Boolean((r1m1.isProjected || r1m2.isProjected) && r2m1TeamA);
    r2m2.isProjectedPairing = Boolean((r1m1.isProjected || r1m2.isProjected) && r2m2TeamA);

    const r3m1 = evaluateMatchup("r3m1", 17, r2m1.loser, r2m2.loser);
    r3m1.placeholderA = "Loser of Semifinal 1 (Wk 16)";
    r3m1.placeholderB = "Loser of Semifinal 2 (Wk 16)";
    r3m1.isProjectedPairing = Boolean((r2m1.isProjected || r2m2.isProjected) && (r2m1.loser || r2m2.loser));

    const safeTeams = [];
    if (r1m1.winner) safeTeams.push({ team: r1m1.winner, how: "Won Wk 15 Play-In", projected: r1m1.isProjected });
    if (r1m2.winner) safeTeams.push({ team: r1m2.winner, how: "Won Wk 15 Play-In", projected: r1m2.isProjected });
    if (r2m1.winner) safeTeams.push({ team: r2m1.winner, how: "Won Wk 16 Semifinal", projected: r2m1.isProjected });
    if (r2m2.winner) safeTeams.push({ team: r2m2.winner, how: "Won Wk 16 Semifinal", projected: r2m2.isProjected });
    if (r3m1.winner) safeTeams.push({ team: r3m1.winner, how: "Won Wk 17 Final (9th)", projected: r3m1.isProjected });

    return { r1m1, r1m2, r2m1, r2m2, r3m1, byes: [s5, s6], safeTeams };
  }

  // --- Rendering ---
  function renderWeekBadge(elId, week, hasSim) {
    const el = document.getElementById(elId);
    const st = getWeekStatus(week);
    el.className = "week-badge";
    if (hasSim) {
      el.classList.add("sim");
      el.textContent = "SIMULATED";
    } else if (st === "live") {
      el.classList.add("live");
      el.textContent = "LIVE";
    } else if (st === "final") {
      el.classList.add("final");
      el.textContent = "FINAL";
    } else {
      el.textContent = "UPCOMING";
    }
  }

  function renderPlayoffBadge(elId, week1, week2, hasSim) {
    const el = document.getElementById(elId);
    const st1 = getWeekStatus(week1);
    const st2 = getWeekStatus(week2);
    el.className = "week-badge";
    if (hasSim) {
      el.classList.add("sim");
      el.textContent = "SIMULATED";
    } else if (st1 === "final" && st2 === "final") {
      el.classList.add("final");
      el.textContent = "FINAL";
    } else if (st1 === "live" || st2 === "live") {
      el.classList.add("live");
      el.textContent = "LIVE";
    } else if (st1 === "final") {
      el.classList.add("sim");
      el.textContent = `LEG 1 FINAL · WK ${week2} NEXT`;
    } else {
      el.textContent = "UPCOMING";
    }
  }

  function renderWinProbStrip(teamA, teamB, winProb, centerLabel) {
    if (!teamA || !teamB || !winProb) return "";
    const { probA, probB } = winProb;
    const favA = probA >= probB;
    return `
      <div class="winprob-strip">
        <div class="winprob-labels">
          <span class="winprob-side ${favA ? "fav" : "dog"}">#${teamA.seed} ${probA}%</span>
          <span class="winprob-center">${esc(centerLabel)}</span>
          <span class="winprob-side ${!favA ? "fav" : "dog"}">${probB}% #${teamB.seed}</span>
        </div>
        <div class="winprob-track">
          <div class="winprob-fill-a" style="width: ${probA}%"></div>
          <div class="winprob-fill-b" style="width: ${probB}%"></div>
        </div>
      </div>
    `;
  }

  function renderPlayoffTeamRow(match, team, agg, placeholder, opts = {}) {
    const isChamp = Boolean(opts.isChamp);
    const isThird = Boolean(opts.isThird);
    const isWinner = team && match.winner && match.winner.rosterId === team.rosterId;
    const isLoser = team && match.loser && match.loser.rosterId === team.rosterId;
    const canSim = state.mode === "sim" && team && match.teamA && match.teamB;

    const classes = ["team-row"];
    if (canSim) classes.push("sim-clickable");
    if (isWinner) classes.push("is-winner");
    if (isLoser) classes.push("is-loser");

    let tagHtml = "";
    if (isWinner) {
      if (isChamp) {
        tagHtml = `<span class="outcome-tag champ">${match.isProjected ? "SIM CHAMP" : "CHAMPION"}</span>`;
      } else if (isThird) {
        tagHtml = `<span class="outcome-tag safe">${match.isProjected ? "SIM 3RD" : "3RD PLACE"}</span>`;
      } else {
        tagHtml = `<span class="outcome-tag safe">${match.isProjected ? (match.status === "sim" ? "SIM FINAL" : "PROJ ADV") : "ADVANCES"}</span>`;
      }
    } else if (isLoser && !isChamp && !isThird) {
      tagHtml = `<span class="outcome-tag advance">${match.isProjected ? "3RD GAME" : "3RD GAME"}</span>`;
    }

    const dataAttrs = canSim
      ? `data-sim-match="${esc(match.matchKey)}" data-sim-winner="${team.rosterId}" title="Click to simulate ${esc(team.name)} winning"`
      : "";

    if (!team) {
      return `
        <div class="${classes.join(" ")}">
          <div class="seed-chip tbd">?</div>
          <div class="avatar">?</div>
          <div class="team-info">
            <div class="team-name-line"><span class="team-name tbd">${esc(placeholder || "TBD")}</span></div>
            <div class="team-sub">Awaiting Semifinals (Wks 14–15)</div>
          </div>
          <div class="score-cell"><span class="score-val muted">—</span></div>
        </div>
      `;
    }

    const scoreClass = agg.total === 0 && match.status === "upcoming"
      ? "score-val muted"
      : isWinner ? "score-val win" : isLoser ? "score-val lose" : "score-val";

    const projDisplay = match.status !== "final"
      ? `<span class="score-proj">Proj ${fmtPts(agg.live_total)}</span>`
      : "";

    return `
      <div class="${classes.join(" ")}" ${dataAttrs}>
        <div class="seed-chip">#${team.seed}</div>
        ${avatarHtml(team)}
        <div class="team-info">
          <div class="team-name-line">
            <span class="team-name" title="${esc(team.name)}">${esc(team.name)}</span>
            ${tagHtml}
          </div>
          <div class="team-sub">${team.wins}-${team.losses} · ${team.pf.toFixed(1)} PF</div>
          <div class="leg-breakdown">W${match.week1}: ${fmtPts(agg.s1)} · W${match.week2}: ${fmtPts(agg.s2)}</div>
        </div>
        <div class="score-cell">
          <span class="${scoreClass}">${fmtPts(agg.total)}</span>
          ${projDisplay}
        </div>
      </div>
    `;
  }

  function renderPlayoffCard(match, title, opts = {}) {
    const isChamp = Boolean(opts.isChamp);
    const canOpenBox = Boolean(match.teamA || match.teamB);
    const projBadge = match.isProjectedPairing
      ? `<span class="proj-pill">${state.mode === "sim" ? "SIMULATED" : "LIVE PROJ"}</span>`
      : "";
    const boxBtn = canOpenBox
      ? `<button class="boxscore-btn" type="button" data-open-box="${esc(match.matchKey)}">Wk ${match.activeWeek} Lineups →</button>`
      : "";

    const probLabel = isChamp ? "Win % (Title)" : opts.isThird ? "Win % (3rd)" : "Win % (Advance)";

    return `
      <div class="matchup-card ${isChamp ? "champ-bowl" : ""}">
        <div class="matchup-meta">
          <span>${esc(title)}</span>
          <div class="matchup-meta-right">
            ${projBadge}
            ${boxBtn}
          </div>
        </div>
        ${renderPlayoffTeamRow(match, match.teamA, match.aggA, match.placeholderA, opts)}
        ${renderPlayoffTeamRow(match, match.teamB, match.aggB, match.placeholderB, opts)}
        ${renderWinProbStrip(match.teamA, match.teamB, match.winProb, probLabel)}
      </div>
    `;
  }

  function renderTeamRow(match, team, score, projInfo, placeholder, isFinalBowl) {
    const isWinner = team && match.winner && match.winner.rosterId === team.rosterId;
    const isLoser = team && match.loser && match.loser.rosterId === team.rosterId;
    const canSim = state.mode === "sim" && team && match.teamA && match.teamB;

    const classes = ["team-row"];
    if (canSim) classes.push("sim-clickable");
    if (isWinner) classes.push("is-winner");
    if (isLoser) classes.push("is-loser");

    let tagHtml = "";
    if (isWinner) {
      const label = match.isProjected ? (match.status === "sim" ? "SIM SAFE" : "PROJ SAFE") : "SAFE";
      tagHtml = `<span class="outcome-tag safe">${label}</span>`;
    } else if (isLoser) {
      if (isFinalBowl) {
        const label = match.isProjected ? (match.status === "sim" ? "SIM LAST" : "PROJ LAST") : "LAST PLACE";
        tagHtml = `<span class="outcome-tag last">${label}</span>`;
      } else {
        const label = match.isProjected ? (match.status === "sim" ? "SIM ADV" : "PROJ ADV") : "ADVANCES";
        tagHtml = `<span class="outcome-tag advance">${label}</span>`;
      }
    }

    const scoreClass = score === null || (score === 0 && match.status === "upcoming")
      ? "score-val muted"
      : isWinner ? "score-val win" : isLoser ? "score-val lose" : "score-val";

    const scoreDisplay = !team ? "—" : fmtPts(score);
    const projDisplay = team && projInfo && match.status !== "final"
      ? `<span class="score-proj">Proj ${fmtPts(projInfo.live_total)}</span>`
      : "";

    const dataAttrs = canSim
      ? `data-sim-match="${esc(match.matchKey)}" data-sim-winner="${team.rosterId}" title="Click to simulate ${esc(team.name)} winning (escaping SAFE)"`
      : "";

    if (!team) {
      return `
        <div class="${classes.join(" ")}">
          <div class="seed-chip tbd">?</div>
          <div class="avatar">?</div>
          <div class="team-info">
            <div class="team-name-line">
              <span class="team-name tbd">${esc(placeholder || "TBD")}</span>
            </div>
            <div class="team-sub">Awaiting previous round</div>
          </div>
          <div class="score-cell"><span class="score-val muted">—</span></div>
        </div>
      `;
    }

    return `
      <div class="${classes.join(" ")}" ${dataAttrs}>
        <div class="seed-chip">#${team.seed}</div>
        ${avatarHtml(team)}
        <div class="team-info">
          <div class="team-name-line">
            <span class="team-name" title="${esc(team.name)}">${esc(team.name)}</span>
            ${tagHtml}
          </div>
          <div class="team-sub">${team.wins}-${team.losses}${team.ties ? `-${team.ties}` : ""} · ${team.pf.toFixed(1)} PF</div>
        </div>
        <div class="score-cell">
          <span class="${scoreClass}">${scoreDisplay}</span>
          ${projDisplay}
        </div>
      </div>
    `;
  }

  function renderMatchupCard(match, title, opts = {}) {
    const isFinalBowl = Boolean(opts.isFinalBowl);
    const canOpenBox = Boolean(match.teamA || match.teamB);
    const projBadge = match.isProjectedPairing
      ? `<span class="proj-pill">${state.mode === "sim" ? "SIMULATED" : "LIVE PROJ"}</span>`
      : "";

    const boxBtn = canOpenBox
      ? `<button class="boxscore-btn" type="button" data-open-box="${esc(match.matchKey)}">Lineups →</button>`
      : "";

    return `
      <div class="matchup-card ${isFinalBowl ? "final-bowl" : ""}">
        <div class="matchup-meta">
          <span>${esc(title)}</span>
          <div class="matchup-meta-right">
            ${projBadge}
            ${boxBtn}
          </div>
        </div>
        ${renderTeamRow(match, match.teamA, match.scoreA, match.projA, match.placeholderA, isFinalBowl)}
        ${renderTeamRow(match, match.teamB, match.scoreB, match.projB, match.placeholderB, isFinalBowl)}
        ${renderWinProbStrip(match.teamA, match.teamB, match.winProb, "Win % (Escape)")}
      </div>
    `;
  }

  function renderReseedScenarios(bracket) {
    const T = state.teamsByRoster;
    const scenarios = [
      { l1: 1, l2: 2, label: "#4 & #3 win Wk 15", m1: `#1 ${T[6].name} vs #6 ${T[9].name}`, m2: `#2 ${T[2].name} vs #5 ${T[5].name}` },
      { l1: 1, l2: 3, label: "#4 & #2 win Wk 15", m1: `#1 ${T[6].name} vs #6 ${T[9].name}`, m2: `#3 ${T[3].name} vs #5 ${T[5].name}` },
      { l1: 4, l2: 2, label: "#1 & #3 win Wk 15", m1: `#2 ${T[2].name} vs #6 ${T[9].name}`, m2: `#4 ${T[1].name} vs #5 ${T[5].name}` },
      { l1: 4, l2: 3, label: "#1 & #2 win Wk 15", m1: `#3 ${T[3].name} vs #6 ${T[9].name}`, m2: `#4 ${T[1].name} vs #5 ${T[5].name}` },
    ];

    const curL1 = bracket.r1m1.loser?.seed;
    const curL2 = bracket.r1m2.loser?.seed;

    const rows = scenarios.map((sc) => {
      const active = curL1 === sc.l1 && curL2 === sc.l2;
      return `
        <div class="scenario-item ${active ? "active" : ""}">
          <div><strong>${esc(sc.label)}:</strong> ${esc(sc.m1)} &amp; ${esc(sc.m2)}</div>
        </div>
      `;
    }).join("");

    return `
      <h4>Round 2 Reseeding Matrix (All 4 Possibilities)</h4>
      <div class="reseed-scenarios">${rows}</div>
    `;
  }

  function getTeamStatus(team, bracket) {
    const rid = team.rosterId;
    if (bracket.r3m1.loser?.rosterId === rid) {
      const pref = bracket.r3m1.isProjected ? "Projected " : "";
      return { text: `${pref}Last Place (10th)`, cls: "danger" };
    }
    const safeHit = bracket.safeTeams.find((s) => s.team.rosterId === rid);
    if (safeHit) {
      const pref = safeHit.projected ? "Projected " : "";
      return { text: `${pref}SAFE · ${safeHit.how}`, cls: "safe" };
    }
    if (bracket.r3m1.teamA?.rosterId === rid || bracket.r3m1.teamB?.rosterId === rid) {
      return { text: "In Toilet Bowl Final (Wk 17)", cls: "danger" };
    }
    if (bracket.r2m1.teamA?.rosterId === rid || bracket.r2m2.teamA?.rosterId === rid) {
      return { text: "In Semifinals (Wk 16)", cls: "warn" };
    }
    if (team.seed === 5 || team.seed === 6) {
      return { text: "Round 2 Bye (Wk 16 Semis)", cls: "accent" };
    }
    return { text: "In Round 1 Play-In (Wk 15)", cls: "warn" };
  }

  function fmtWeekCell(week, rosterId) {
    const pts = getScore(week, rosterId);
    const proj = getProjInfo(week, rosterId);
    const st = getWeekStatus(week);
    if (st === "final" || !proj) {
      return fmtPts(pts);
    }
    return `${fmtPts(pts)}<span class="table-proj">Proj ${fmtPts(proj.live_total)}</span>`;
  }

  function applyViewVisibility() {
    const showPo = state.view === "all" || state.view === "playoffs";
    const showCon = state.view === "all" || state.view === "consolation";
    document.getElementById("section-playoffs").classList.toggle("hidden", !showPo);
    document.getElementById("section-consolation").classList.toggle("hidden", !showCon);
    document.getElementById("section-standings").classList.toggle("hidden", !showCon);
    document.querySelectorAll(".view-tab").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-view") === state.view);
    });
  }

  function renderAll() {
    if (!state.liveData) return;

    const league = state.liveData.league || {};
    const nfl = state.liveData.nfl_state || {};

    document.getElementById("league-name").textContent = league.name || "Sleeper League";
    document.getElementById("season-pill").textContent = `${league.season || "2026"} Postseason Tracker`;

    const playoffs = computePlayoffs();
    const bracket = computeBracket();

    // Render Playoffs
    const poR1Sim = state.mode === "sim" && Boolean(state.simWinners.po_r1m1 || state.simWinners.po_r1m2);
    const poR2Sim = state.mode === "sim" && Boolean(state.simWinners.po_r2m1 || state.simWinners.po_r2m2);
    renderPlayoffBadge("badge-po-r1", 14, 15, poR1Sim);
    renderPlayoffBadge("badge-po-r2", 16, 17, poR2Sim);

    document.getElementById("po-r1-matchups").innerHTML = [
      renderPlayoffCard(playoffs.r1m1, "Semifinal 1 · #1 vs #4"),
      renderPlayoffCard(playoffs.r1m2, "Semifinal 2 · #2 vs #3"),
    ].join("");

    document.getElementById("po-r2-matchups").innerHTML = [
      renderPlayoffCard(playoffs.r2m1, "Championship Final · 1st Place", { isChamp: true }),
      renderPlayoffCard(playoffs.r2m2, "3rd Place Matchup", { isThird: true }),
    ].join("");

    // Render Consolation
    const w15Sim = state.mode === "sim" && Boolean(state.simWinners.r1m1 || state.simWinners.r1m2);
    const w16Sim = state.mode === "sim" && Boolean(state.simWinners.r2m1 || state.simWinners.r2m2);
    const w17Sim = state.mode === "sim" && Boolean(state.simWinners.r3m1);
    renderWeekBadge("badge-w15", 15, w15Sim);
    renderWeekBadge("badge-w16", 16, w16Sim);
    renderWeekBadge("badge-w17", 17, w17Sim);

    document.getElementById("r1-matchups").innerHTML = [
      renderMatchupCard(bracket.r1m1, "Play-In 1 · #1 vs #4"),
      renderMatchupCard(bracket.r1m2, "Play-In 2 · #2 vs #3"),
    ].join("");

    document.getElementById("r1-byes").innerHTML = bracket.byes.map((t) => {
      const pts = getScore(15, t.rosterId);
      const proj = getProjInfo(15, t.rosterId);
      const projTxt = proj ? `<span class="table-proj">Proj ${fmtPts(proj.live_total)}</span>` : "";
      return `
        <div class="bye-row">
          <div class="bye-left">
            <span class="seed-chip">#${t.seed}</span>
            ${avatarHtml(t)}
            <div>
              <div class="team-name">${esc(t.name)}</div>
              <div class="team-sub">${t.wins}-${t.losses} · Awaits Wk 15 Loser</div>
            </div>
          </div>
          <div class="bye-score" style="text-align:right">${fmtPts(pts)}${projTxt}</div>
        </div>
      `;
    }).join("");

    document.getElementById("r2-matchups").innerHTML = [
      renderMatchupCard(bracket.r2m1, "Semifinal 1 · Highest Remaining vs #6"),
      renderMatchupCard(bracket.r2m2, "Semifinal 2 · 2nd Remaining vs #5"),
    ].join("");

    document.getElementById("reseed-preview").innerHTML = renderReseedScenarios(bracket);

    document.getElementById("r3-matchups").innerHTML = renderMatchupCard(
      bracket.r3m1,
      "Toilet Bowl Championship · Last Place Game",
      { isFinalBowl: true }
    );

    document.getElementById("safe-count").textContent = `${bracket.safeTeams.length} / 5`;
    const safeEl = document.getElementById("safe-list");
    if (bracket.safeTeams.length === 0) {
      safeEl.innerHTML = `<div class="safe-empty">No teams have escaped yet. Win any consolation matchup to clinch safety.</div>`;
    } else {
      safeEl.innerHTML = bracket.safeTeams.map((s) => `
        <div class="safe-item">
          <div class="bye-left">
            <span class="seed-chip">#${s.team.seed}</span>
            <strong>${esc(s.team.name)}</strong>
          </div>
          <span class="outcome-tag safe">${s.projected ? "PROJ · " : ""}${esc(s.how)}</span>
        </div>
      `).join("");
    }

    const tbody = document.getElementById("seed-tbody");
    tbody.innerHTML = CONSOLATION_SEEDS.map((cfg) => {
      const t = state.teamsByRoster[cfg.rosterId];
      const st = getTeamStatus(t, bracket);
      return `
        <tr>
          <td><span class="seed-chip">#${t.seed}</span></td>
          <td>
            <div class="table-team">
              ${avatarHtml(t)}
              <div>
                <div class="team-name">${esc(t.name)}</div>
                <div class="team-sub">@${esc(t.owner)}</div>
              </div>
            </div>
          </td>
          <td>${t.wins}-${t.losses}${t.ties ? `-${t.ties}` : ""}</td>
          <td>${t.pf.toFixed(2)}</td>
          <td class="num">${fmtWeekCell(15, t.rosterId)}</td>
          <td class="num">${fmtWeekCell(16, t.rosterId)}</td>
          <td class="num">${fmtWeekCell(17, t.rosterId)}</td>
          <td><span class="status-pill ${st.cls}">${esc(st.text)}</span></td>
        </tr>
      `;
    }).join("");

    const anyLive = [15, 16, 17].some((w) => getWeekStatus(w) === "live");
    const dot = document.getElementById("status-dot");
    dot.className = "status-dot " + (anyLive ? "live" : "ok");
    document.getElementById("status-text").textContent =
      `NFL Week ${nfl.week || 15} · ${anyLive ? "LIVE SCORING" : "Auto-refresh 30s"}`;

    const fetched = state.liveData.fetched_at ? new Date(state.liveData.fetched_at) : new Date();
    document.getElementById("updated-meta").textContent =
      `Last synced with Sleeper: ${fetched.toLocaleTimeString()}`;

    applyViewVisibility();
    bindBracketEvents(bracket, playoffs);
  }

  function bindBracketEvents(bracket, playoffs) {
    document.querySelectorAll("[data-sim-match]").forEach((row) => {
      row.addEventListener("click", () => {
        const key = row.getAttribute("data-sim-match");
        const winnerId = Number(row.getAttribute("data-sim-winner"));
        state.simWinners[key] = state.simWinners[key] === winnerId ? null : winnerId;

        if (key === "r1m1" || key === "r1m2") {
          state.simWinners.r2m1 = null;
          state.simWinners.r2m2 = null;
          state.simWinners.r3m1 = null;
        } else if (key === "r2m1" || key === "r2m2") {
          state.simWinners.r3m1 = null;
        } else if (key === "po_r1m1" || key === "po_r1m2") {
          state.simWinners.po_r2m1 = null;
          state.simWinners.po_r2m2 = null;
        }
        renderAll();
      });
    });

    const matchMap = {
      r1m1: { match: bracket.r1m1, week: 15, label: "Week 15 · Consolation Play-In 1" },
      r1m2: { match: bracket.r1m2, week: 15, label: "Week 15 · Consolation Play-In 2" },
      r2m1: { match: bracket.r2m1, week: 16, label: "Week 16 · Consolation Semifinal 1 (Reseeded)" },
      r2m2: { match: bracket.r2m2, week: 16, label: "Week 16 · Consolation Semifinal 2 (Reseeded)" },
      r3m1: { match: bracket.r3m1, week: 17, label: "Week 17 · Toilet Bowl Championship" },
      po_r1m1: { match: playoffs.r1m1, week: playoffs.r1m1.activeWeek, label: `Week ${playoffs.r1m1.activeWeek} · Playoff Semifinal 1` },
      po_r1m2: { match: playoffs.r1m2, week: playoffs.r1m2.activeWeek, label: `Week ${playoffs.r1m2.activeWeek} · Playoff Semifinal 2` },
      po_r2m1: { match: playoffs.r2m1, week: playoffs.r2m1.activeWeek, label: `Week ${playoffs.r2m1.activeWeek} · Championship Final` },
      po_r2m2: { match: playoffs.r2m2, week: playoffs.r2m2.activeWeek, label: `Week ${playoffs.r2m2.activeWeek} · 3rd Place Matchup` },
    };

    document.querySelectorAll("[data-open-box]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const key = btn.getAttribute("data-open-box");
        const info = matchMap[key];
        if (info) openBoxScoreModal(info.match, info.week, info.label);
      });
    });
  }

  // --- Box Score Modal ---
  function renderLineupColumn(team, week, winPct) {
    if (!team) {
      return `
        <div class="lineup-card">
          <div class="lineup-head">
            <strong>TBD</strong>
            <span class="lineup-total">—</span>
          </div>
          <div style="padding: 16px; color: var(--text-dim); font-size: 13px;">
            Waiting on previous round result.
          </div>
        </div>
      `;
    }

    const entry = getMatchupEntry(week, team.rosterId);
    const total = getScore(week, team.rosterId);
    const projInfo = getProjInfo(week, team.rosterId);
    const starters = (entry && entry.starters) || [];
    const ptsArr = (entry && entry.starters_points) || [];
    const liveProjArr = (projInfo && projInfo.live_starters) || [];
    const gStates = (projInfo && projInfo.game_states) || [];
    const rosterPos = ((state.liveData.league || {}).roster_positions || STARTER_SLOTS_DEFAULT)
      .filter((p) => p !== "BN");

    const rowsHtml = starters.map((pid, idx) => {
      const slot = rosterPos[idx] || "FLX";
      const p = state.players[pid] || { name: pid === "0" ? "Empty Slot" : pid, pos: "", team: "" };
      const pts = ptsArr[idx] ?? 0;
      const pProj = liveProjArr[idx];
      const gs = gStates[idx];
      const inj = p.status ? `<span class="inj-badge">${esc(p.status)}</span>` : "";
      const posClass = ["QB", "RB", "WR", "TE", "DEF"].includes(p.pos) ? p.pos : "";
      const detailTxt = gs && gs.detail ? ` · ${gs.detail}` : "";
      const projSub = pProj !== undefined ? `<span class="table-proj">Proj ${fmtPts(pProj)}</span>` : "";
      return `
        <div class="starter-row">
          <span class="slot-pill ${posClass}">${esc(slot === "SUPER_FLEX" ? "SFLEX" : slot)}</span>
          <div class="player-meta">
            <div class="player-name">${esc(p.name)}${inj}</div>
            <div class="player-sub">${esc(([p.pos, p.team].filter(Boolean).join(" · ") || "—") + detailTxt)}</div>
          </div>
          <div class="starter-pts">${fmtPts(pts)}${projSub}</div>
        </div>
      `;
    }).join("");

    const projTotalSub = projInfo
      ? `<span class="table-proj">Wk ${week} Proj ${fmtPts(projInfo.live_total)}${winPct !== null ? ` · ${winPct}%` : ""}</span>`
      : "";

    return `
      <div class="lineup-card">
        <div class="lineup-head">
          <div class="bye-left">
            <span class="seed-chip">#${team.seed}</span>
            ${avatarHtml(team)}
            <div>
              <div class="team-name">${esc(team.name)}</div>
              <div class="team-sub">${team.wins}-${team.losses}</div>
            </div>
          </div>
          <div style="text-align:right">
            <span class="lineup-total">${fmtPts(total)}</span>
            ${projTotalSub}
          </div>
        </div>
        <div>${rowsHtml || '<div style="padding:14px;color:var(--text-dim);font-size:13px;">No starters set yet for Week ' + week + '.</div>'}</div>
      </div>
    `;
  }

  function openBoxScoreModal(match, week, label) {
    document.getElementById("modal-kicker").textContent = label.toUpperCase();
    const nameA = match.teamA ? `#${match.teamA.seed} ${match.teamA.name}` : "TBD";
    const nameB = match.teamB ? `#${match.teamB.seed} ${match.teamB.name}` : "TBD";
    document.getElementById("modal-title").textContent = `${nameA} vs ${nameB}`;

    const pctA = match.winProb ? match.winProb.probA : null;
    const pctB = match.winProb ? match.winProb.probB : null;

    document.getElementById("modal-body").innerHTML = `
      <div class="boxscore-grid">
        ${renderLineupColumn(match.teamA, week, pctA)}
        ${renderLineupColumn(match.teamB, week, pctB)}
      </div>
    `;
    document.getElementById("modal-backdrop").classList.remove("hidden");
  }

  function closeModal() {
    document.getElementById("modal-backdrop").classList.add("hidden");
  }

  // --- Data Loading ---
  async function loadPlayers() {
    try {
      state.players = await fetchJson("./players.json");
    } catch (_) {
      try {
        state.players = await fetchJson("/api/players");
      } catch (__) {
        // Non-fatal
      }
    }
  }

  async function fetchLive(force = false) {
    const icon = document.getElementById("refresh-icon");
    const errEl = document.getElementById("error-banner");
    icon.classList.add("spin");
    try {
      const [nflState, league, users, rosters, m14, m15, m16, m17] = await Promise.all([
        fetchJson("https://api.sleeper.app/v1/state/nfl"),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}`),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}/users`),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}/rosters`),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}/matchups/14`),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}/matchups/15`),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}/matchups/16`),
        fetchJson(`https://api.sleeper.app/v1/league/${LEAGUE_ID}/matchups/17`),
      ]);

      const season = String(league.season || nflState.season || "2026");
      const nflWeek = Number(nflState.week || 15);
      const lastScoredLeg = Number((league.settings || {}).last_scored_leg || 0);
      const seasonType = nflState.season_type || "regular";
      const matchups = { "14": m14, "15": m15, "16": m16, "17": m17 };

      const [projByWeek, espnStates] = await Promise.all([
        loadProjections(season, force),
        loadEspnGameStates(nflWeek),
      ]);

      const projections = buildWeekProjections(
        matchups,
        projByWeek,
        league.scoring_settings || {},
        nflWeek,
        lastScoredLeg,
        seasonType,
        espnStates
      );

      state.liveData = {
        league_id: LEAGUE_ID,
        fetched_at: Date.now(),
        nfl_state: nflState,
        league,
        users,
        rosters,
        matchups,
        projections,
      };
      state.teamsByRoster = buildTeamsMap(state.liveData);
      errEl.classList.add("hidden");
      renderAll();
    } catch (err) {
      document.getElementById("status-dot").className = "status-dot err";
      document.getElementById("status-text").textContent = "Sleeper sync failed";
      errEl.textContent = `Could not fetch live Sleeper data: ${err.message}. Click Refresh to retry.`;
      errEl.classList.remove("hidden");
    } finally {
      icon.classList.remove("spin");
    }
  }

  function setMode(mode) {
    state.mode = mode;
    document.getElementById("btn-mode-live").classList.toggle("active", mode === "live");
    document.getElementById("btn-mode-sim").classList.toggle("active", mode === "sim");
    document.getElementById("sim-banner").classList.toggle("hidden", mode !== "sim");
    renderAll();
  }

  function resetSim() {
    state.simWinners = {
      r1m1: null, r1m2: null, r2m1: null, r2m2: null, r3m1: null,
      po_r1m1: null, po_r1m2: null, po_r2m1: null, po_r2m2: null,
    };
    renderAll();
  }

  async function init() {
    document.getElementById("btn-refresh").addEventListener("click", () => fetchLive(true));
    document.getElementById("btn-mode-live").addEventListener("click", () => setMode("live"));
    document.getElementById("btn-mode-sim").addEventListener("click", () => setMode("sim"));
    document.getElementById("btn-sim-reset").addEventListener("click", resetSim);

    document.querySelectorAll(".view-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.view = btn.getAttribute("data-view") || "all";
        applyViewVisibility();
      });
    });

    document.getElementById("btn-sim-chalk").addEventListener("click", () => {
      state.simWinners = {
        r1m1: 6, r1m2: 2, r2m1: 3, r2m2: 1, r3m1: 5,
        po_r1m1: 4, po_r1m2: 7, po_r2m1: 4, po_r2m2: 8,
      };
      renderAll();
    });

    document.getElementById("btn-sim-upset").addEventListener("click", () => {
      state.simWinners = {
        r1m1: 1, r1m2: 3, r2m1: 9, r2m2: 5, r3m1: 2,
        po_r1m1: 10, po_r1m2: 8, po_r2m1: 10, po_r2m2: 7,
      };
      renderAll();
    });

    document.getElementById("modal-close").addEventListener("click", closeModal);
    document.getElementById("modal-backdrop").addEventListener("click", (e) => {
      if (e.target.id === "modal-backdrop") closeModal();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") closeModal();
    });

    await loadPlayers();
    await fetchLive(false);
    state.refreshTimer = setInterval(() => fetchLive(false), AUTO_REFRESH_MS);
  }

  init();
})();
