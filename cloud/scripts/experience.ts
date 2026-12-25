import {mkdirSync} from "node:fs";
import {resolve,dirname} from "node:path";
import {fileURLToPath} from "node:url";
import { experienceServer } from "../src/experience.ts";
const token=process.env.LOOP_EXPERIENCE_READ_TOKEN??"";
const port=Number(process.env.LOOP_EXPERIENCE_PORT||17322);
const file=process.env.LOOP_EXPERIENCE_DB||resolve(dirname(fileURLToPath(import.meta.url)),"../../output/experience/counts.sqlite");
mkdirSync(dirname(file),{recursive:true});
experienceServer(file,token).listen(port,"127.0.0.1",()=>console.log("LOOP 体验汇总 · 127.0.0.1:"+port));
