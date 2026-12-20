import { dbPathFromEnv, extenderFiles } from "./config.ts";
import { restoreEditorPlaylist } from "./editor-playlist.ts";
import { importExport } from "./importer.ts";
import { Store } from "./store.ts";

const usage = `usage: pnpm cable import <export-dir>
       pnpm cable editor-list
       pnpm cable editor-restore <conversion-id>

Imports json_agg exports (cable_deployments.json, cable_channels.json,
cable_blocks.json, cable_program_entries.json) into CABLE_DB_PATH, keeping ids.`;

const [command, dir] = process.argv.slice(2);
if (command !== "editor-list" && (!(command === "import" || command === "editor-restore") || !dir)) {
  console.error(usage);
  process.exit(2);
}
const dbPath = dbPathFromEnv();
const store = new Store(dbPath);
try {
  if (command === "editor-list") {
    console.log(JSON.stringify(store.db.prepare(`SELECT e.id,channel_id,actor,e.created_at,playlist_id,state,
      CASE WHEN state='applied' AND template IS NOT NULL THEN
        CASE WHEN c.rotation IS NULL THEN 'active' ELSE 'suspended' END END AS extender
      FROM editor_conversions e LEFT JOIN channels c ON c.id=e.channel_id ORDER BY e.created_at`).all()));
  } else if (command === "editor-restore") {
    restoreEditorPlaylist(store, dir!, extenderFiles());
    console.log(`Restored schedule for conversion ${dir}`);
  } else {
    const counts = importExport(store, dir!);
    console.log(`imported into ${dbPath}: ${counts.deployments} deployments, ${counts.channels} channels, ${counts.blocks} blocks, ${counts.programs} program entries`);
  }
} finally {
  store.close();
}
