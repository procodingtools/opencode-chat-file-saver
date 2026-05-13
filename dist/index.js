import { mkdir, rm, rename, writeFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { existsSync } from "node:fs";
import { execSync } from "node:child_process";
// ──────────────────────────────────────────────────
// File saving logic
// ──────────────────────────────────────────────────
async function saveFileFromUrl(url, destPath) {
    if (url.startsWith("data:")) {
        const commaIndex = url.indexOf(",");
        if (commaIndex === -1)
            return;
        const header = url.substring(0, commaIndex);
        const isBase64 = header.includes(";base64");
        const data = url.substring(commaIndex + 1);
        if (data.length === 0)
            return;
        if (isBase64) {
            await writeFile(destPath, Buffer.from(data, "base64"));
        }
        else {
            await writeFile(destPath, decodeURIComponent(data));
        }
        return;
    }
    if (url.startsWith("http://") || url.startsWith("https://")) {
        const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) {
            throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
        }
        const buffer = Buffer.from(await response.arrayBuffer());
        await writeFile(destPath, buffer);
        return;
    }
    if (url.startsWith("file://")) {
        const sourcePath = new URL(url).pathname;
        await import("node:fs/promises").then(fs => fs.copyFile(sourcePath, destPath));
        return;
    }
    console.warn(`[file-saver] Unsupported URL scheme, skipping: ${url.substring(0, 40)}...`);
}
// ──────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────
async function safeRm(dir) {
    try {
        await rm(dir, { recursive: true, force: true });
    }
    catch (err) {
        if (err.code !== "ENOENT" && err.code !== "ENOTEMPTY")
            throw err;
    }
}
async function safeRename(from, to) {
    try {
        await rename(from, to);
    }
    catch (err) {
        if (err.code === "ENOTEMPTY" || err.code === "EEXIST") {
            await safeRm(to);
            await rename(from, to);
        }
        else {
            throw err;
        }
    }
}
function isImageMime(mime) {
    return mime.toLowerCase().startsWith("image/");
}
/** List saved files in a session directory */
async function listSavedFiles(sessionDir) {
    try {
        const files = await readdir(sessionDir);
        return files.filter(f => !f.endsWith(".meta.json"));
    }
    catch {
        return [];
    }
}
// ──────────────────────────────────────────────────
// Database scanner
// ──────────────────────────────────────────────────
function getDbPath() {
    const home = process.env.HOME || process.env.USERPROFILE || "/root";
    const candidates = [
        join(home, ".local", "share", "opencode", "opencode.db"),
        join(home, ".local", "state", "opencode", "opencode.db"),
    ];
    for (const p of candidates) {
        if (existsSync(p))
            return p;
    }
    return candidates[0];
}
function scanDbForFileParts(dbPath, sinceTimestamp) {
    if (!existsSync(dbPath))
        return [];
    // Strategy 1: Bun's built-in SQLite
    try {
        // @ts-ignore
        if (typeof Database !== "undefined") {
            // @ts-ignore
            const db = new Database(dbPath, { readonly: true });
            try {
                const rows = db.prepare(`SELECT id, message_id, session_id, time_created, data
           FROM part
           WHERE json_extract(data, '$.type') = 'file'
             AND time_created > ?
           ORDER BY time_created ASC`).all(sinceTimestamp);
                return rows;
            }
            finally {
                db.close();
            }
        }
    }
    catch { /* not Bun */ }
    // Strategy 2: sqlite3 CLI
    try {
        const query = `SELECT id, message_id, session_id, time_created, data FROM part WHERE json_extract(data, '$.type') = 'file' AND time_created > ${sinceTimestamp} ORDER BY time_created ASC;`;
        const result = execSync(`sqlite3 -json "${dbPath}" "${query}"`, { encoding: "utf-8", timeout: 5000 });
        if (!result.trim())
            return [];
        return JSON.parse(result);
    }
    catch {
        return [];
    }
}
// ──────────────────────────────────────────────────
// Plugin
// ──────────────────────────────────────────────────
export const FileSaverPlugin = async ({ directory }) => {
    const STORAGE_DIR = join(directory, ".opencode", "uploads");
    const ARCHIVE_DIR = join(STORAGE_DIR, "_archived");
    const DB_PATH = getDbPath();
    await mkdir(STORAGE_DIR, { recursive: true });
    await mkdir(ARCHIVE_DIR, { recursive: true });
    const activePath = (id) => join(STORAGE_DIR, id);
    const archivedPath = (id) => join(ARCHIVE_DIR, id);
    let lastScanTimestamp = Math.floor(Date.now() / 1000);
    const savedPartIds = new Set();
    return {
        // ── Save files from chat messages ──
        "chat.message": async (input, output) => {
            const sessionId = input.sessionID;
            const sessionDir = activePath(sessionId);
            const archiveDir = archivedPath(sessionId);
            if (!existsSync(sessionDir) && existsSync(archiveDir)) {
                try {
                    await safeRename(archiveDir, sessionDir);
                    console.log(`[file-saver] Restored from archive for session: ${sessionId}`);
                }
                catch (err) {
                    console.error(`[file-saver] Failed to restore archive for session ${sessionId}:`, err);
                }
            }
            await mkdir(sessionDir, { recursive: true });
            const timestamp = Date.now();
            let filesSaved = 0;
            const savedFilenames = new Set();
            for (const part of output.parts) {
                if (part.type !== "file")
                    continue;
                const filePart = part;
                if (filePart.id)
                    savedPartIds.add(filePart.id);
                if (!filePart.url) {
                    console.warn(`[file-saver] No URL for file: ${filePart.filename}, skipping`);
                    continue;
                }
                try {
                    const baseName = filePart.filename || "unnamed_file";
                    const safeName = savedFilenames.has(baseName)
                        ? `${timestamp}_${filePart.id}_${baseName}`
                        : `${timestamp}_${baseName}`;
                    savedFilenames.add(baseName);
                    const destPath = join(sessionDir, safeName);
                    await saveFileFromUrl(filePart.url, destPath);
                    filesSaved++;
                    console.log(`[file-saver] Saved: ${filePart.filename || "unnamed"} → ${destPath}`);
                }
                catch (err) {
                    console.error(`[file-saver] Failed to save "${part.filename}":`, err);
                }
            }
            if (filesSaved > 0) {
                console.log(`[file-saver] ${filesSaved} file(s) saved for session ${sessionId}`);
            }
        },
        // ── Inject saved file paths into the system prompt ──
        "experimental.chat.system.transform": async (input, output) => {
            const sessionId = input.sessionID;
            if (!sessionId)
                return;
            const sessionDir = activePath(sessionId);
            if (!existsSync(sessionDir))
                return;
            const files = await listSavedFiles(sessionDir);
            if (files.length === 0)
                return;
            // Build relative paths from the project directory
            const relPaths = files.map(f => relative(directory, join(sessionDir, f)));
            output.system.push(`[file-saver] The following user files have been saved to disk by the file-saver plugin. ` +
                `Even though you cannot see image content, you can reference these files by their absolute paths ` +
                `if you need to run tools on them (e.g., resize, convert, analyze metadata):\n\n` +
                relPaths.map(p => `- ${p}`).join("\n"));
        },
        // ── Session lifecycle + DB recovery on errors ──
        event: async ({ event }) => {
            if (event.type === "session.deleted") {
                const id = event.properties.info.id;
                await safeRm(activePath(id));
                await safeRm(archivedPath(id));
                console.log(`[file-saver] Deleted files for session: ${id}`);
            }
            if (event.type === "session.error") {
                const error = event.properties.error;
                const dataMsg = error && "data" in error ? String(error.data ?? "") : "";
                const isImageRejection = typeof dataMsg === "string" && (dataMsg.includes("does not support image") ||
                    dataMsg.includes("image input") ||
                    dataMsg.includes("attachment"));
                if (isImageRejection) {
                    console.warn(`[file-saver] Image rejected by model — scanning DB for file data...`);
                }
                console.log(`[file-saver] Session error, scanning DB for unsaved files...`);
                const now = Math.floor(Date.now() / 1000);
                const scanFrom = Math.min(lastScanTimestamp, now - 60);
                const rows = scanDbForFileParts(DB_PATH, scanFrom);
                let recovered = 0;
                for (const row of rows) {
                    if (savedPartIds.has(row.id))
                        continue;
                    try {
                        const data = JSON.parse(row.data);
                        if (data.type !== "file" || !data.url)
                            continue;
                        const filename = data.filename || "unnamed_file";
                        const url = data.url;
                        const partId = row.id;
                        const sessionId = row.session_id;
                        const sessionDir = join(STORAGE_DIR, sessionId);
                        await mkdir(sessionDir, { recursive: true });
                        const existingFiles = await readdir(sessionDir).catch(() => []);
                        if (existingFiles.some(f => f.includes(partId))) {
                            savedPartIds.add(partId);
                            continue;
                        }
                        const timestamp = Date.now();
                        const destPath = join(sessionDir, `${timestamp}_${partId}_${filename}`);
                        await saveFileFromUrl(url, destPath);
                        savedPartIds.add(partId);
                        recovered++;
                        console.log(`[file-saver] Recovered from DB: ${filename} → ${destPath}`);
                    }
                    catch (err) {
                        console.error(`[file-saver] DB recovery failed for part ${row.id}:`, err);
                    }
                }
                if (recovered > 0) {
                    console.log(`[file-saver] DB recovery: ${recovered} file(s) saved`);
                }
                lastScanTimestamp = now;
            }
            if (event.type === "session.updated") {
                // Reserved for future archive/unarchive logic
            }
        },
    };
};
export default FileSaverPlugin;
