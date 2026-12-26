import { mkdirSync } from "node:fs";
import { SkillLibrary, workspace } from "./skill-library";
mkdirSync(workspace, { recursive: true });
const library = new SkillLibrary(workspace);
try {
  await library.due();
  console.log(JSON.stringify(library.notices()));
} finally {
  library.db.close();
}
