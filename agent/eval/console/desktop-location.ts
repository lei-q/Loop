import { homedir } from "node:os";
import { join, resolve } from "node:path";
export function location() {
  if (process.env.LOOP_DB) return resolve(process.env.LOOP_DB);
  if (process.platform === "win32" && process.env.APPDATA)
    return join(process.env.APPDATA, "com.loop.desktop", "loop.db");
  const root =
    process.platform === "darwin"
      ? join(homedir(), "Library/Application Support")
      : process.env.XDG_DATA_HOME || join(homedir(), ".local/share");
  return join(root, "com.loop.desktop", "loop.db");
}
