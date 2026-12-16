#!/usr/bin/env python3
"""Live Sleeper Consolation Bracket Tracker server with projections & win probabilities."""

from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
import time
import urllib.error
import urllib.request
from urllib.parse import parse_qs, urlparse

LEAGUE_ID = "1312144442206982144"
WEEKS = (15, 16, 17)
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PLAYERS_CACHE_PATH = os.path.join(BASE_DIR, "players_cache.json")

LIVE_CACHE_TTL = 15  # seconds
PROJ_CACHE_TTL = 600  # 10 minutes
ESPN_CACHE_TTL = 30  # seconds
PLAYERS_CACHE_TTL = 24 * 3600  # 24 hours

# Normalize ESPN team abbreviations -> Sleeper team abbreviations
ESPN_TO_SLEEPER_TEAM = {
    "WSH": "WAS",
    "JAC": "JAX",
    "LA": "LAR",
}

_live_cache = {"ts": 0.0, "data": None}
_proj_cache = {"ts": 0.0, "season": None, "data": {}}  # week_str -> {player_id: stats_dict}
_espn_cache = {"ts": 0.0, "week": None, "data": {}}  # team_abbr -> {state, rem_frac, detail}


def fetch_json(url: str, timeout: int = 15):
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "SleeperConsolationTracker/1.0"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def get_players_map() -> dict:
    raw = ensure_players_cache()
    return json.loads(raw.decode("utf-8"))


def get_projections(season: str, force: bool = False) -> dict:
    now = time.time()
    if (
        not force
        and _proj_cache["data"]
        and _proj_cache["season"] == season
        and (now - _proj_cache["ts"]) < PROJ_CACHE_TTL
    ):
        return _proj_cache["data"]

    pos_q = "&".join(f"position[]={p}" for p in ("QB", "RB", "WR", "TE", "K", "DEF"))
    urls = {
        str(w): f"https://api.sleeper.com/projections/nfl/{season}/{w}?season_type=regular&{pos_q}"
        for w in WEEKS
    }

    out = {}
    with ThreadPoolExecutor(max_workers=len(urls)) as pool:
        futs = {pool.submit(fetch_json, u, 20): w for w, u in urls.items()}
        for fut, w in futs.items():
            try:
                rows = fut.result()
                wmap = {}
                for row in rows:
                    pid = row.get("player_id")
                    if pid:
                        wmap[pid] = row.get("stats") or {}
                out[w] = wmap
            except Exception:
                out[w] = _proj_cache["data"].get(w, {})

    _proj_cache["ts"] = now
    _proj_cache["season"] = season
    _proj_cache["data"] = out
    return out


def parse_clock_seconds(clock_str: str) -> int:
    try:
        parts = (clock_str or "0:00").split(":")
        return int(parts[0]) * 60 + int(parts[1])
    except Exception:
        return 0


def get_espn_game_states(week: int, force: bool = False) -> dict:
    now = time.time()
    if (
        not force
        and _espn_cache["data"]
        and _espn_cache["week"] == week
        and (now - _espn_cache["ts"]) < ESPN_CACHE_TTL
    ):
        return _espn_cache["data"]

    states = {}
    try:
        url = f"https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week={week}&seasontype=2"
        data = fetch_json(url, timeout=10)
        for ev in data.get("events") or []:
            comps = ev.get("competitions") or []
            if not comps:
                continue
            comp = comps[0]
            st = comp.get("status") or {}
            st_type = st.get("type") or {}
            state_code = st_type.get("state") or "pre"  # pre | in | post
            detail = st_type.get("shortDetail") or ""
            period = int(st.get("period") or 0)
            clock_sec = parse_clock_seconds(st.get("displayClock"))

            if state_code == "pre":
                rem_frac = 1.0
            elif state_code == "post":
                rem_frac = 0.0
            else:
                if period >= 5:
                    rem_frac = 0.04
                else:
                    rem_sec = max(0, (4 - period) * 900 + clock_sec)
                    rem_frac = max(0.03, min(1.0, rem_sec / 3600.0))

            for team_entry in comp.get("competitors") or []:
                abbr = (team_entry.get("team") or {}).get("abbreviation") or ""
                abbr = ESPN_TO_SLEEPER_TEAM.get(abbr, abbr)
                if abbr:
                    states[abbr] = {
                        "state": state_code,
                        "rem_frac": round(rem_frac, 4),
                        "detail": detail,
                    }
    except Exception:
        return _espn_cache["data"] or {}

    _espn_cache["ts"] = now
    _espn_cache["week"] = week
    _espn_cache["data"] = states
    return states


def score_player_projection(stats: dict, scoring: dict) -> float:
    if not stats:
        return 0.0
    total = 0.0
    for k, weight in scoring.items():
        if k in stats and stats[k] is not None:
            try:
                total += float(stats[k]) * float(weight)
            except (TypeError, ValueError):
                pass
    return round(total, 2)


def build_week_projections(
    matchups_by_week: dict,
    proj_by_week: dict,
    scoring: dict,
    players_map: dict,
    nfl_week: int,
    last_scored_leg: int,
    season_type: str,
    espn_states: dict,
) -> dict:
    """Compute pre-game & live-adjusted projections and variance per week/roster."""
    out = {}
    for w in WEEKS:
        w_str = str(w)
        w_matchups = matchups_by_week.get(w_str) or []
        w_proj = proj_by_week.get(w_str) or {}
        is_final_week = season_type == "post" or nfl_week > w or w <= last_scored_leg
        is_current_week = (not is_final_week) and (w == nfl_week)

        roster_proj = {}
        for m in w_matchups:
            rid = str(m.get("roster_id"))
            starters = m.get("starters") or []
            starters_pts = m.get("starters_points") or []

            pre_list = []
            live_list = []
            state_list = []
            rem_var = 0.0

            for idx, pid in enumerate(starters):
                actual = float(starters_pts[idx]) if idx < len(starters_pts) and starters_pts[idx] is not None else 0.0
                pre = 0.0 if (not pid or pid == "0") else score_player_projection(w_proj.get(pid), scoring)

                # Determine remaining game fraction
                p_info = players_map.get(pid) or {}
                nfl_team = pid if p_info.get("pos") == "DEF" else (p_info.get("team") or "")

                if is_final_week:
                    g_state = "post"
                    rem_frac = 0.0
                    g_detail = "Final"
                elif is_current_week and nfl_team in espn_states:
                    gs = espn_states[nfl_team]
                    g_state = gs["state"]
                    rem_frac = gs["rem_frac"]
                    g_detail = gs["detail"]
                else:
                    g_state = "pre"
                    rem_frac = 1.0
                    g_detail = ""

                # If player is marked OUT / IR / Doubtful pre-game with 0 actual, project 0 if Sleeper didn't already
                live_p = round(actual + pre * rem_frac, 2)
                sigma_full = 0.55 * max(pre, 5.0) if (pid and pid != "0" and pre > 0) else 0.0
                rem_var += (sigma_full ** 2) * rem_frac

                pre_list.append(pre)
                live_list.append(live_p)
                state_list.append({"state": g_state, "rem_frac": rem_frac, "detail": g_detail})

            # Handle custom_points override if commissioner set one
            base_actual = float(m.get("custom_points") if m.get("custom_points") is not None else (m.get("points") or 0.0))
            if is_final_week:
                live_total = round(base_actual, 2)
            else:
                live_total = round(sum(live_list), 2)

            roster_proj[rid] = {
                "pre_total": round(sum(pre_list), 2),
                "live_total": live_total,
                "pre_starters": pre_list,
                "live_starters": live_list,
                "game_states": state_list,
                "rem_var": round(rem_var, 2),
            }

        out[w_str] = roster_proj
    return out


def get_live_data(force: bool = False) -> dict:
    now = time.time()
    if not force and _live_cache["data"] is not None and (now - _live_cache["ts"]) < LIVE_CACHE_TTL:
        return _live_cache["data"]

    urls = {
        "nfl_state": "https://api.sleeper.app/v1/state/nfl",
        "league": f"https://api.sleeper.app/v1/league/{LEAGUE_ID}",
        "users": f"https://api.sleeper.app/v1/league/{LEAGUE_ID}/users",
        "rosters": f"https://api.sleeper.app/v1/league/{LEAGUE_ID}/rosters",
    }
    for w in WEEKS:
        urls[f"matchups_{w}"] = f"https://api.sleeper.app/v1/league/{LEAGUE_ID}/matchups/{w}"

    results = {}
    with ThreadPoolExecutor(max_workers=len(urls)) as pool:
        future_map = {pool.submit(fetch_json, u): k for k, u in urls.items()}
        for fut, key in future_map.items():
            results[key] = fut.result()

    nfl_state = results["nfl_state"]
    league = results["league"]
    season = str(league.get("season") or nfl_state.get("season") or "2026")
    nfl_week = int(nfl_state.get("week") or 15)
    last_scored_leg = int((league.get("settings") or {}).get("last_scored_leg") or 0)
    season_type = nfl_state.get("season_type") or "regular"
    scoring = league.get("scoring_settings") or {}
    matchups = {str(w): results[f"matchups_{w}"] for w in WEEKS}

    # Fetch projections & ESPN live game states in parallel
    with ThreadPoolExecutor(max_workers=2) as pool:
        proj_fut = pool.submit(get_projections, season, force)
        espn_fut = pool.submit(get_espn_game_states, nfl_week, force)
        proj_by_week = proj_fut.result()
        espn_states = espn_fut.result()

    players_map = get_players_map()
    projections = build_week_projections(
        matchups_by_week=matchups,
        proj_by_week=proj_by_week,
        scoring=scoring,
        players_map=players_map,
        nfl_week=nfl_week,
        last_scored_leg=last_scored_leg,
        season_type=season_type,
        espn_states=espn_states,
    )

    payload = {
        "league_id": LEAGUE_ID,
        "fetched_at": int(now * 1000),
        "nfl_state": nfl_state,
        "league": {
            "name": league.get("name"),
            "season": league.get("season"),
            "status": league.get("status"),
            "total_rosters": league.get("total_rosters"),
            "roster_positions": league.get("roster_positions", []),
            "settings": {
                "last_scored_leg": last_scored_leg,
                "leg": (league.get("settings") or {}).get("leg"),
            },
        },
        "users": results["users"],
        "rosters": results["rosters"],
        "matchups": matchups,
        "projections": projections,
    }
    _live_cache["ts"] = now
    _live_cache["data"] = payload
    return payload


def ensure_players_cache() -> bytes:
    if os.path.exists(PLAYERS_CACHE_PATH):
        age = time.time() - os.path.getmtime(PLAYERS_CACHE_PATH)
        if age < PLAYERS_CACHE_TTL:
            with open(PLAYERS_CACHE_PATH, "rb") as f:
                return f.read()

    raw = fetch_json("https://api.sleeper.app/v1/players/nfl", timeout=30)
    rosters = fetch_json(f"https://api.sleeper.app/v1/league/{LEAGUE_ID}/rosters", timeout=15)
    rostered = set()
    for ro in rosters:
        for key in ("players", "starters", "reserve", "taxi"):
            for pid in ro.get(key) or []:
                rostered.add(pid)

    slim = {}
    for pid, p in raw.items():
        if pid in rostered or p.get("position") == "DEF" or (
            p.get("active") and p.get("position") in ("QB", "RB", "WR", "TE", "K")
        ):
            name = p.get("full_name") or f"{p.get('first_name', '')} {p.get('last_name', '')}".strip() or pid
            slim[pid] = {
                "name": name,
                "pos": p.get("position") or "",
                "team": p.get("team") or "FA",
                "status": p.get("injury_status") or "",
            }

    encoded = json.dumps(slim, separators=(",", ":")).encode("utf-8")
    with open(PLAYERS_CACHE_PATH, "wb") as f:
        f.write(encoded)
    return encoded


class TrackerHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=BASE_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/live":
            qs = parse_qs(parsed.query)
            force = qs.get("force", ["0"])[0] in ("1", "true")
            try:
                data = get_live_data(force=force)
                body = json.dumps(data).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:
                err = json.dumps({"error": str(exc)}).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err)))
                self.end_headers()
                self.wfile.write(err)
            return

        if parsed.path == "/api/players":
            try:
                body = ensure_players_cache()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except Exception as exc:
                err = json.dumps({"error": str(exc)}).encode("utf-8")
                self.send_response(502)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(err)))
                self.end_headers()
                self.wfile.write(err)
            return

        if parsed.path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def log_message(self, format, *args):
        pass


def main():
    port = int(os.environ.get("PORT", "8080"))
    server = ThreadingHTTPServer(("0.0.0.0", port), TrackerHandler)
    print(f"Sleeper Consolation Bracket Tracker running on http://0.0.0.0:{port}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
