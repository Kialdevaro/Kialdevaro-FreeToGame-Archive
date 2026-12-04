const fs = require("fs");
const path = require("path");

const ROOT_DIR = path.join(__dirname, "..");
const INDEX_PATH = path.join(ROOT_DIR, "index.json");
const LEGACY_DATA_PATH = path.join(ROOT_DIR, "games.json");
const STATE_PATH = path.join(__dirname, "ftg-state.json");

const SHARD_SIZE = 1000;
const DETAIL_BATCH_SIZE = 25;
const MAX_SCAN_PER_RUN = 150;
const MAX_RUN_MS = 120000; // 2 menit batas aman eksekusi

function cleanText(text = "") {
  if (!text) return "";
  return String(text).replace(/\s+/g, " ").trim();
}

function readJsonSafe(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return fallback;
  }
}

function loadExistingGames() {
  const collected = [];
  const loadedFiles = new Set();

  const indexData = readJsonSafe(INDEX_PATH, null);
  if (indexData && Array.isArray(indexData.shards)) {
    for (const shardFile of indexData.shards) {
      const fullPath = path.join(ROOT_DIR, shardFile);
      if (loadedFiles.has(fullPath)) continue;
      loadedFiles.add(fullPath);
      const list = readJsonSafe(fullPath, []);
      if (Array.isArray(list)) collected.push(...list);
    }
  }

  for (const fname of fs.readdirSync(ROOT_DIR)) {
    if (/^games-\d+\.json$/.test(fname)) {
      const fullPath = path.join(ROOT_DIR, fname);
      if (loadedFiles.has(fullPath)) continue;
      loadedFiles.add(fullPath);
      const list = readJsonSafe(fullPath, []);
      if (Array.isArray(list)) collected.push(...list);
    }
  }

  const legacyList = readJsonSafe(LEGACY_DATA_PATH, []);
  if (Array.isArray(legacyList)) collected.push(...legacyList);

  return collected;
}

function sortGamesNewestFirst(games) {
  return [...games].sort((a, b) => {
    const timeA = Date.parse((a && (a.updated_at || a.added_at)) || 0) || 0;
    const timeB = Date.parse((b && (b.updated_at || b.added_at)) || 0) || 0;
    if (timeB !== timeA) return timeB - timeA;
    return Number(b && b.id ? b.id : 0) - Number(a && a.id ? a.id : 0);
  });
}

function writeShards(allGames, dataChanged) {
  const shardNames = [];
  const totalShards = Math.max(1, Math.ceil(allGames.length / SHARD_SIZE));
  const prevIndex = readJsonSafe(INDEX_PATH, null);

  for (let i = 0; i < totalShards; i++) {
    const start = i * SHARD_SIZE;
    const chunk = allGames.slice(start, start + SHARD_SIZE);
    const shardName = `games-${i + 1}.json`;
    fs.writeFileSync(
      path.join(ROOT_DIR, shardName),
      JSON.stringify(chunk, null, 2) + "\n",
      "utf8"
    );
    shardNames.push(shardName);
  }

  for (const fname of fs.readdirSync(ROOT_DIR)) {
    if (/^games-\d+\.json$/.test(fname) && !shardNames.includes(fname)) {
      fs.unlinkSync(path.join(ROOT_DIR, fname));
    }
  }

  const updatedAt = dataChanged || !(prevIndex && prevIndex.updated_at)
    ? new Date().toISOString()
    : prevIndex.updated_at;

  const indexPayload = {
    total_games: allGames.length,
    shard_size: SHARD_SIZE,
    shards: shardNames,
    updated_at: updatedAt
  };

  fs.writeFileSync(INDEX_PATH, JSON.stringify(indexPayload, null, 2) + "\n", "utf8");
  return shardNames;
}

async function fetchAllBaseGames() {
  const res = await fetch("https://www.freetogame.com/api/games", {
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} saat mengambil daftar game`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function fetchGameDetail(id) {
  const res = await fetch(`https://www.freetogame.com/api/game?id=${encodeURIComponent(id)}`, {
    signal: AbortSignal.timeout(15000)
  });
  if (!res.ok) return null;
  return await res.json();
}

async function run() {
  const startTimeMs = Date.now();
  const existing = loadExistingGames();
  const mapById = new Map();

  existing.forEach((item, index) => {
    if (!item || item.id === undefined || item.id === null) return;
    const key = String(item.id);
    if (!mapById.has(key)) {
      const fallbackMs = Date.now() - ((existing.length - index) * 1000);
      const fallbackIso = new Date(fallbackMs).toISOString();
      mapById.set(key, {
        added_at: fallbackIso,
        updated_at: fallbackIso,
        ...item
      });
    }
  });

  const baseList = await fetchAllBaseGames();
  let addedCount = 0;
  let updatedCount = 0;

  for (const item of baseList) {
    if (Date.now() - startTimeMs > MAX_RUN_MS) {
      console.log("Batas waktu aman sinkronisasi daftar tercapai.");
      break;
    }
    if (!item || item.id === undefined || item.id === null) continue;
    const key = String(item.id);
    const shortDesc = cleanText(item.short_description);
    const nowIso = new Date().toISOString();

    if (!mapById.has(key)) {
      mapById.set(key, {
        id: item.id,
        title: item.title || "Tanpa Judul",
        thumbnail: item.thumbnail || "",
        short_description: shortDesc,
        description: shortDesc,
        game_url: item.game_url || "",
        genre: item.genre || "Free-to-Play",
        platform: item.platform || "PC (Windows)",
        publisher: item.publisher || "Publisher Tercatat",
        developer: item.developer || "Developer Tercatat",
        release_date: item.release_date || "",
        freetogame_profile_url: item.freetogame_profile_url || "",
        screenshots: [],
        minimum_system_requirements: null,
        detail_enriched: false,
        added_at: nowIso,
        updated_at: nowIso
      });
      addedCount++;
    } else {
      const old = mapById.get(key);
      let changed = false;

      if (item.title && item.title !== old.title) { old.title = item.title; changed = true; }
      if (item.thumbnail && item.thumbnail !== old.thumbnail) { old.thumbnail = item.thumbnail; changed = true; }
      if (item.game_url && item.game_url !== old.game_url) { old.game_url = item.game_url; changed = true; }
      if (item.genre && item.genre !== old.genre) { old.genre = item.genre; changed = true; }
      if (item.platform && item.platform !== old.platform) { old.platform = item.platform; changed = true; }
      if (item.publisher && item.publisher !== old.publisher) { old.publisher = item.publisher; changed = true; }
      if (item.developer && item.developer !== old.developer) { old.developer = item.developer; changed = true; }
      if (item.release_date && item.release_date !== old.release_date) { old.release_date = item.release_date; changed = true; }

      if (shortDesc && shortDesc !== old.short_description) {
        old.short_description = shortDesc;
        if (!old.detail_enriched || !old.description) {
          old.description = shortDesc;
        }
        changed = true;
      }

      if (typeof old.detail_enriched !== "boolean") {
        old.detail_enriched = Array.isArray(old.screenshots) && old.screenshots.length > 0;
      }

      if (changed) {
        old.added_at = old.added_at || nowIso;
        old.updated_at = nowIso;
        updatedCount++;
      }
    }
  }

  let allGames = sortGamesNewestFirst(Array.from(mapById.values()));
  const state = readJsonSafe(STATE_PATH, { cursor: 0 });
  const startCursor = typeof state.cursor === "number" ? state.cursor : 0;

  let enrichedCount = 0;
  let scanned = 0;
  let idx = allGames.length > 0 ? startCursor % allGames.length : 0;

  while (
    allGames.length > 0 &&
    scanned < Math.min(allGames.length, MAX_SCAN_PER_RUN) &&
    enrichedCount < DETAIL_BATCH_SIZE &&
    Date.now() - startTimeMs <= MAX_RUN_MS
  ) {
    const game = allGames[idx];
    if (game && !game.detail_enriched) {
      try {
        const detail = await fetchGameDetail(game.id);
        if (detail) {
          const cleanDetailDesc = cleanText(detail.description);
          if (cleanDetailDesc && cleanDetailDesc.length >= (game.description || "").length) {
            game.description = cleanDetailDesc;
          }
          if (Array.isArray(detail.screenshots) && detail.screenshots.length > 0) {
            game.screenshots = detail.screenshots
              .map((s) => (typeof s === "string" ? s : s && s.image))
              .filter(Boolean);
          }
          if (detail.minimum_system_requirements && typeof detail.minimum_system_requirements === "object") {
            game.minimum_system_requirements = detail.minimum_system_requirements;
          }
          game.detail_enriched = true;
          game.updated_at = new Date().toISOString();
          enrichedCount++;
        }
        await new Promise((r) => setTimeout(r, 250));
      } catch (err) {
        console.error(`Gagal ambil detail ID ${game.id}:`, err.message);
      }
    }
    idx = (idx + 1) % allGames.length;
    scanned++;
  }

  allGames = sortGamesNewestFirst(allGames);
  const nextCursor = allGames.length > 0 ? ((idx + addedCount) % allGames.length) : 0;
  const dataChanged = addedCount > 0 || updatedCount > 0 || enrichedCount > 0;

  fs.writeFileSync(
    STATE_PATH,
    JSON.stringify({ cursor: nextCursor, last_run: new Date().toISOString() }, null, 2) + "\n",
    "utf8"
  );
  const shardNames = writeShards(allGames, dataChanged);

  console.log(
    `Selesai. Total: ${allGames.length} game, Baru: ${addedCount}, Diperbarui: ${updatedCount}, Detail dilengkapi: ${enrichedCount}, Shards: ${shardNames.join(", ")}, Cursor: ${nextCursor}`
  );
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
