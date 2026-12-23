import type { HarnessTool } from "../../planner/harness";
import type { Level } from "../../mcp/policy";

/** A tool of this computer: a `HarnessTool` and how risky it is (what the guard asks about). */
export type LocalTool = HarnessTool & { level: Level };

/** What the permission model calls the "server" of the tools built in here. */
export const LOCAL_SERVER = "loop";
