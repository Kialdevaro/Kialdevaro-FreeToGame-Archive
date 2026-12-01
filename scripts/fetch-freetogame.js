const fs = require("fs");
const path = require("path");

const ROOT_DIR = path.join(__dirname, "..");
const INDEX_PATH = path.join(ROOT_DIR, "index.json");
const LEGACY_DATA_PATH = path.join(ROOT_DIR, "games.json");
const STATE_PATH = path.join(__dirname, "ftg-state.json");

const SHARD_SIZE = 1000;
const DETAIL_BATCH_SIZE = 25;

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

  const indexData = readJsonSafe(INDEX_PATH, null);
  if (indexData && Array.isArray(indexData.shards)) {
    for (const shardFile of indexData.shards) {
      const list = readJsonSafe(path.join(ROOT_DIR, shardFile), []);
      if (Array.isArray(list)) collected.push(...list);
    }
  }

  for (const fname of fs.readdirSync(ROOT_DIR)) {
    if (/^games-\d+\.json$/.test(fname)) {
      const list = readJsonSafe(path.join(ROOT_DIR, fname), []);
      if (Array.isArray(list)) collected.push(...list);
    }
  }

  const legacyList = readJsonSafe(LEGACY_DATA_PATH, []);
  if (Array.isArray(legacyList)) collected.push(...legacyList);

  return collected;
}

function writeShards(allGames) {
  const shardNames = [];
  const totalShards = Math.max(1, Math.ceil(allGames.length / SHARD_SIZE));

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

  const indexPayload = {
    total_games: allGames.length,
    shard_size: SHARD_SIZE,
    shards: shardNames,
    updated_at: new Date().toISOString()
  };

  fs.writeFileSync(INDEX_PATH, JSON.stringify(indexPayload, null, 2) + "\n", "utf8");
  return shardNames;
}

async function fetchAllBaseGames() {
  const res = await fetch("https://www.freetogame.com/api/games");
  if (!res.ok) throw new Error(`HTTP ${res.status} saat mengambil daftar game`);
  const data = await res.json();
  return Array.isArray(data) ? data : [];
}

async function fetchGameDetail(id) {
  const res = await fetch(`https://www.freetogame.com/api/game?id=${encodeURIComponent(id)}`);
  if (!res.ok) return null;
  return await res.json();
}

async function run() {
  const existing = loadExistingGames();
  const mapById = new Map();

  for (const item of existing) {
    if (!item || item.id === undefined || item.id === null) continue;
    const key = String(item.id);
    if (!mapById.has(key)) {
      mapById.set(key, item);
    }
  }

  const baseList = await fetchAllBaseGames();
  let addedCount = 0;

  for (const item of baseList) {
    if (!item || item.id === undefined || item.id === null) continue;
    const key = String(item.id);

    if (!mapById.has(key)) {
      mapById.set(key, {
        id: item.id,
        title: item.title || "Tanpa Judul",
        thumbnail: item.thumbnail || "",
        short_description: cleanText(item.short_description),
        description: cleanText(item.short_description),
        game_url: item.game_url || "",
        genre: item.genre || "Free-to-Play",
        platform: item.platform || "PC (Windows)",
        publisher: item.publisher || "Publisher Resmi",
        developer: item.developer || "Developer Resmi",
        release_date: item.release_date || "",
        freetogame_profile_url: item.freetogame_profile_url || "",
        screenshots: [],
        minimum_system_requirements: null,
        detail_enriched: false
      });
      addedCount++;
    } else {
      const old = mapById.get(key);
      old.title = item.title || old.title;
      old.thumbnail = item.thumbnail || old.thumbnail;
      old.game_url = item.game_url || old.game_url;
      old.genre = item.genre || old.genre;
      old.platform = item.platform || old.platform;
      old.publisher = item.publisher || old.publisher;
      old.developer = item.developer || old.developer;
      if (!old.short_description && item.short_description) {
        old.short_description = cleanText(item.short_description);
      }
      if (!old.description && item.short_description) {
        old.description = cleanText(item.short_description);
      }
    }
  }

  const allGames = Array.from(mapById.values());
  const state = readJsonSafe(STATE_PATH, { cursor: 0 });
  const startCursor = typeof state.cursor === "number" ? state.cursor : 0;

  let enrichedCount = 0;
  let checked = 0;
  let idx = startCursor % Math.max(1, allGames.length);

  while (checked < allGames.length && enrichedCount < DETAIL_BATCH_SIZE) {
    const game = allGames[idx];
    if (game && !game.detail_enriched) {
      try {
        const detail = await fetchGameDetail(game.id);
        if (detail) {
          if (detail.description) {
            game.description = cleanText(detail.description);
          }
          if (Array.isArray(detail.screenshots)) {
            game.screenshots = detail.screenshots
              .map((s) => (typeof s === "string" ? s : s && s.image))
              .filter(Boolean);
          }
          if (detail.minimum_system_requirements && typeof detail.minimum_system_requirements === "object") {
            game.minimum_system_requirements = detail.minimum_system_requirements;
          }
          game.detail_enriched = true;
          enrichedCount++;
        }
        await new Promise((r) => setTimeout(r, 250));
      } catch (err) {
        console.error(`Gagal ambil detail ID ${game.id}:`, err.message);
      }
    }
    idx = (idx + 1) % Math.max(1, allGames.length);
    checked++;
  }

  fs.writeFileSync(STATE_PATH, JSON.stringify({ cursor: idx }, null, 2) + "\n", "utf8");
  const shardNames = writeShards(allGames);

  console.log(
    `Selesai. Total: ${allGames.length} game, Baru: ${addedCount}, Detail dilengkapi: ${enrichedCount}, Shards: ${shardNames.join(", ")}`
  );
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
